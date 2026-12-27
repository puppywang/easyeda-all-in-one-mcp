"""Geometry and review tests. All examples are synthetic and offline."""
import hashlib
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pcb-flow"))
if os.environ.get("FREE_ROUTER_HOME"):
    sys.path.insert(0, os.environ["FREE_ROUTER_HOME"])

from free_router.dsn import read_dsn
from free_router.model import Board, Comp, Pad, Seg, Via
from free_router.optimize import load_fixture, write_candidate
from layout_quality import (Planner, layer_use, missing_signal_copper, pair_copper, pair_regressions,
                            projected, quality_decision, repeated_returns, return_by_net, review_reasons, summarize_seeds,
                            trace_geometry, verify_poses, worst_pair_copper)
from placement_clusters import finish_clearance, load_cost, pack, repack, settle_signals, switch_target
from placement_interfaces import align_interfaces, clear_series, path_offset, protected_pairs
from placement_pairs import changed_nets, choose_pairs, covered, keep_on_prepare, protected_dsn, read_pairs
from placement_returns import adjust_returns
from placement_sites import aligned, covers, distance, fits, pad, site_axis, sites
from placement_runner import VerifiedGeometry, check_pads, gate_decision, guarded_decider, replace_places, route_status
from placement_spacing import body_spacing, clock_channels, push_row, spread


DSN = """(pcb "two (shared) parts"
  (parser (string_quote "))
  (resolution mil 1000)
  (structure (layer TopLayer (type signal)) (layer BottomLayer (type signal))
   (boundary (path pcb 0 0 0 600 0 600 400 0 400 0 0)))
  (placement (place_control (flip_style mirror_first))
    (component "same footprint"
      (place "C1" 100 100 front 0 (property "untouched"))
      (place C2 200 200 front 270)))
  (library
    (image "same footprint" (pin smd 1 -10 0) (pin smd 2 10 0))
    (padstack smd (shape (circle TopLayer 12))))
  (network (net VCC (pins C1-1 C2-1)) (net GND (pins C1-2 C2-2))))"""
OFFSET = (-85, -80)


def moved(ref="C1", x=75, y=80, delta=90):
    # Component origin differs from the DSN anchor by (+5, 0).
    before = SimpleNamespace(x=20, y=20)
    after = SimpleNamespace(x=x, y=y)
    return {ref: (delta, before, after)}


def raw_board():
    def part(ref, x, y, a, b, rot):
        return dict(des=ref, x=x, y=y, fp="C0603", layer=1, rot=rot,
                    bbox=dict(minX=x-20, minY=y-20, maxX=x+20, maxY=y+20),
                    pins=[dict(n="1", net="VCC", x=a[0], y=a[1]), dict(n="2", net="GND", x=b[0], y=b[1])])
    return {"comps": [part("C1", 20, 20, (5, 20), (25, 20), 0),
                      part("C2", 115, 120, (115, 130), (115, 110), 270)]}


class RetainedPairTests(unittest.TestCase):
    @staticmethod
    def sample(seed, length=30, delta=1):
        copper = [{"p": p, "n": n, "padsP": 4, "padsN": 4, "deltaMm": delta, "budgetMm": 2}
                  for p, n in [("VCC", "GND"), ("B+", "B-")]]
        traces = {n: {"lengthMm": length, "segments": [[15.001, 10, 15.006, 10, 5, "Top"]], "vias": []}
                  for n in ("VCC", "GND", "B+", "B-")}
        return dict(seed=seed, ok=True, pairCopper=copper, pairTraces=traces,
                    artifactHashes={"route.dsn": hashlib.sha256(DSN.encode()).hexdigest()})

    def test_pair_choice_uses_a_single_seed_for_all_nets_and_both_legs(self):
        a, b, c = self.sample(1, 5), self.sample(2, 30, 2), self.sample(3, 30, 1)
        a["pairCopper"][1]["deltaMm"] = 4
        row = dict(mean={"score": 3}, seeds=[a, b, c])
        self.assertEqual(choose_pairs(row, ["VCC"])["seed"], 1)
        result = choose_pairs(row, ["VCC", "B+"])
        self.assertEqual(result["seed"], 3)
        self.assertEqual(set(result["segments"]), {"VCC", "GND", "B+", "B-"})
        c["pairTraces"]["B-"]["vias"] = [[0, 0, 24, 12]]
        self.assertEqual(choose_pairs(row, ["VCC", "B+"])["seed"], 2)
        b["pairTraces"]["VCC"]["segments"][0][-1] = "Bottom"
        with self.assertRaisesRegex(ValueError, "No single verified seed"):
            choose_pairs(row, ["VCC", "B+"])

    def test_pair_choice_rejects_unverified_ambiguous_or_unsupported_routes(self):
        row = dict(mean={"score": 5}, seeds=[self.sample(1), self.sample(2)])
        for names in (["missing"], ["VCC", "VCC"], ["GND"]):
            with self.assertRaises(ValueError):
                choose_pairs(row, names)
        for bad in ({**row, "mean": None}, {**row, "seeds": [self.sample(1)]}):
            with self.assertRaises(ValueError):
                choose_pairs(bad, ["VCC"])
        row["seeds"][0]["pairCopper"][0]["padsP"] = 3
        row["seeds"][1]["pairTraces"]["VCC"]["segments"][0][-1] = "Inner1"
        with self.assertRaises(ValueError):
            choose_pairs(row, ["VCC"])
        with self.assertRaisesRegex(ValueError, "verification ID"):
            read_pairs(Path("."), {"run": "other"})

    def test_dsn_reuse_is_bound_to_prepared_bytes_and_preserves_the_grid(self):
        keep = choose_pairs(dict(mean={"score": 1}, seeds=[self.sample(1), self.sample(2)]), ["VCC"])
        spec = dict(dsn_offset_x=1500, dsn_offset_y=20)
        text = protected_dsn(DSN.encode(), spec, keep)
        self.assertIn("(path TopLayer 5 1515.001 30 1515.006 30)", text)
        self.assertEqual(text.count("(type protect)"), 2)
        self.assertNotIn("prewires", spec)
        with self.assertRaisesRegex(ValueError, "differs"):
            protected_dsn((DSN+" ").encode(), spec, keep)
        with self.assertRaisesRegex(ValueError, "clean DSN"):
            protected_dsn(DSN.encode(), {**spec, "prewires": {"type": "protect"}}, keep)
        with TemporaryDirectory() as temp:
            base = Path(temp) / "base"
            base.mkdir()
            (base / "floorplan.json").write_text(json.dumps(spec), encoding="utf-8")
            dst = Path(temp) / "test.dsn"

            def prepare(cfg, fixture, path, planes):
                path.write_bytes(DSN.encode())
                return {"log": "ok"}

            result = keep_on_prepare(prepare, {"base": keep})({}, base, dst)
            self.assertEqual(result, {"log": "ok"})
            self.assertEqual(dst.read_text(encoding="utf-8"), text)

    def test_trace_comparison_accepts_splits_but_detects_gaps_width_layer_and_new_copper(self):
        a = [0, 0, 10, 0, 5, "Top"]
        b = [0, 0, 6, 0, 5, "Top"]
        c = [10, 0, 6, 0, 5, "Top"]
        self.assertTrue(covered(a, [b, c]))
        self.assertFalse(covered(a, [b, [10, 0, 6.01, 0, 5, "Top"]]))
        self.assertFalse(covered(a, [[0, 0, 10, 0, 4, "Top"]]))
        self.assertFalse(covered(a, [[0, 0, 10, 0, 5, "Bottom"]]))
        keep = {"segments": {"N": [a]}, "lengthsMm": {"N": 0.254}}
        trace = {"segments": [c, b], "vias": [], "lengthMm": 0.254}
        self.assertEqual(changed_nets(keep, {"N": trace}), [])
        for update in ({"segments": [b]}, {"lengthMm": 0.2}, {"vias": [[0, 0, 24, 12]]},
                       {"segments": [a, [0, 0, 0, 5, 5, "Top"]]}):
            self.assertEqual(changed_nets(keep, {"N": {**trace, **update}}), ["N"])
        self.assertEqual(changed_nets(keep, {}), ["N"])


class PlacementTests(unittest.TestCase):
    def test_rewrite_instance_and_round_trip_every_pad(self):
        with TemporaryDirectory() as temp:
            source = Path(temp)
            dst = source / "copy"
            (source / "board.json").write_text(json.dumps(raw_board()), encoding="utf-8")
            (source / "route_raw.dsn").write_text(DSN, encoding="utf-8")
            (source / "floorplan.json").write_text('{"dsn_offset_x":85,"dsn_offset_y":80}', encoding="utf-8")
            board = load_fixture(temp)
            writer = VerifiedGeometry(temp)
            write_candidate(writer, board, [dict(ref="C1", x=75, y=80, rot=90)], str(dst))
            text = (dst / "route_raw.dsn").read_text(encoding="utf-8")
            self.assertEqual(text, DSN.replace('100 100 front 0', '160 155 front 90'))
            self.assertEqual((source / "route_raw.dsn").read_text(encoding="utf-8"), DSN)
            self.assertEqual(json.loads((dst / "placement-check.json").read_text())["checkedPads"], 2)
            raw = json.loads((dst / "board.json").read_text())
            self.assertEqual(check_pads(raw, text, {"C1", "C2"}, OFFSET, True), 4)
            with self.assertRaisesRegex(ValueError, "DSN pad mismatch"):
                check_pads(raw, DSN, {"C1"}, OFFSET, True)
            with self.assertRaisesRegex(ValueError, "DSN pad mismatch"):
                check_pads(raw, text.replace("C1-1", "C1-9"), {"C1"}, OFFSET, True)
            board.comps["C2"].fixed = True
            with self.assertRaisesRegex(ValueError, "Fixed"):
                write_candidate(writer, board, [dict(ref="C2", x=100, y=80)], str(dst))

    def test_mirrored_back_placement_both_flip_styles(self):
        for style, angle in (("mirror_first", 90), ("rotate_first", 270)):
            text = DSN.replace("mirror_first", style).replace("front 0", "back 0")
            placed = replace_places(text, moved(), OFFSET)
            self.assertIn(f"160 155 back {angle}", placed)
            pads = [p for p in read_dsn(placed)["pins"] if p["ref"] == "C1"]
            self.assertEqual([(p["x"], p["y"]) for p in pads], [(160, 165), (160, 145)])

    def test_fail_closed_for_ambiguous_missing_locked_or_invalid_placements(self):
        for edited, match in (
            (DSN.replace("C2 200", "C1 200"), "Ambiguous"),
            (DSN.replace("(property", "(lock_type position) (property"), "Locked"),
            (DSN.replace("front 0", "front"), "Incomplete"),
            (DSN.replace("mil 1000", "mm 1000"), "mil DSN"),
        ):
            with self.assertRaisesRegex(ValueError, match):
                replace_places(edited, moved(), OFFSET)
        with self.assertRaisesRegex(ValueError, "Missing"):
            replace_places(DSN, {**moved(), **moved("C3")}, OFFSET)
        with self.assertRaisesRegex(ValueError, "Non-finite"):
            replace_places(DSN, moved(x=float("nan")), OFFSET)
        self.assertIsNone(replace_places(DSN, moved("X1"), OFFSET))

    def test_checks_repeated_pin_numbers_one_to_one_and_legacy_names(self):
        raw = raw_board()
        self.assertEqual(check_pads(raw, DSN.replace("C1", "old"), {"C1"}, OFFSET, False), 2)
        raw["comps"][0]["pins"].append(raw["comps"][0]["pins"][0].copy())
        with self.assertRaisesRegex(ValueError, "mismatch"):
            check_pads(raw, DSN, {"C1"}, OFFSET, True)

def component(ref, x, y, nets):
    pads = [Pad(ref, str(i + 1), net, x + (i * 2 - 1) * 10, y) for i, net in enumerate(nets)]
    return Comp(ref, "SMD", x, y, 0, (x-15, y-10, x+15, y+10), pads)


def example():
    comps = [component("U1", 0, 0, ["XIN", "XOUT"]), component("Y1", 0, -380, ["XIN", "XOUT"]),
             component("C1", -60, -380, ["XIN", "GND"]), component("C2", 60, -380, ["XOUT", "GND"])]
    comps[0].bbox = (-25, -10, 25, 55)
    comps[0].pads.extend(Pad("U1", str(i + 3), n, (i-1)*20, 40)
                         for i, n in enumerate(["GND", "VCC", "GPIO"]))
    return Board((-500, -600, 500, 600), ["Top", "Bottom"], {c.ref: c for c in comps},
                 source={"spec": {}, "keepouts": []}, routed=True, segs=[Seg("XIN", "Top", -10, 0, -10, -380, 5)])


def interface_board():
    parts = [component("J9", -600, 0, ["OUT_P", "OUT_N"]),
             component("D7", 0, 260, ["OUT_P", "OUT_N"]),
             component("R33", -260, 220, ["OUT_P", "IN_P"]),
             component("R34", -200, 220, ["OUT_N", "IN_N"]),
             component("U2", 300, 0, ["IN_P", "IN_N"])]
    parts[1].pads.append(Pad("D7", "3", "GND", 0, 250))
    parts[1].value = "ESD array"
    parts[-1].pads.extend(Pad("U2", str(n+3), net, 300, -5) for n, net in enumerate(["VCC", "GND", "GPIO"]))
    return Board((-700, -500, 700, 500), ["Top", "Bottom"], {c.ref: c for c in parts},
                 source={"spec": {"clearance": 18}, "keepouts": []},
                 diff_pairs=[dict(p="OUT_P", n="OUT_N"), dict(p="IN_P", n="IN_N")])


def seed(n):
    values = dict.fromkeys(("score_route", "score", "total_mm", "totalVias", "clockLengthMm",
                            "clockVias", "splitCritical", "noRefCriticalMm", "slotCritical",
                            "diffLayerMm", "diffUnpairedVias"), 0)
    return dict(seed=n, ok=True, returns={"checked": 5, "missing": n}, **values)


class QualityTests(unittest.TestCase):
    def test_return_feedback_holds_supply_bounds_and_existing_coverage(self):
        b = example()
        b.source["spec"]["clearance"] = 18
        b.comps["C5"] = component("C5", 10, 95, ["VCC", "GND"])
        b.comps["R8"] = component("R8", 10, 133, ["GPIO", "GND"])
        cap = dict(cap="C5", net="VCC", ic_pin="U1.4", limit=120, dist=55)

        def point(y, **fields):
            return {**dict(cap="C5", need="cap", at=[0, y], plane_nets=["VCC", "GND"],
                           missing=True, limit_mil=150), **fields}

        def attempt(samples, locked=(), guarded=(), limit=120, repack=True, budget=2, safe=None):
            seeds = [dict(seed=i+1, paths=paths) for i, paths in enumerate(samples)]
            if safe is None:
                def safe(trial, refs):
                    return all(fits(trial, trial.comps[r]) for r in refs)
            return adjust_returns(b, [{**cap, "limit": limit}], seeds, ["C5"], locked, guarded, safe, budget, repack)

        points = [[point(255)], [point(256)]]
        trial, result = attempt(points)
        self.assertEqual(result, [dict(cap="C5", axis="y", deltaMil=16, neighbors=["R8"],
                                       seeds=[1, 2], projectedCovered=2)])
        self.assertEqual(trial.comps["C5"].y, 111)
        self.assertEqual(trial.comps["R8"].y, 149)
        self.assertEqual(b.comps["R8"].y, 133)
        self.assertEqual(trial.comps["C5"].rot, b.comps["C5"].rot)
        self.assertEqual(body_spacing(trial), body_spacing(b))
        for opts in [dict(locked=["C5"]), dict(locked=["R8"]), dict(guarded=["R8"]), dict(repack=False),
                     dict(budget=1), dict(limit=60), dict(safe=lambda *_: False)]:
            self.assertIs(attempt(points, **opts)[0], b)
        for data in ([[point(255), point(256)]], [[point(255)], [point(256, need="via")]],
                     [[point(255)], [point(256, plane_nets=["VCC", "OTHER"])]],
                     [*points, [point(-55, missing=False)]],
                     [*points, [point(-43.03, missing=False)]]):
            self.assertIs(attempt(data)[0], b)

    def test_per_net_crossings_follow_moving_vias_and_skip_failed_seeds(self):
        def data(n, *points, ok=True):
            return dict(seed=n, ok=ok, paths=[dict(net=net, missing=bad) for net, bad in points])
        samples = [data(1, ("CLK", True), ("CLK", True), ("B", False)),
                   data(2, ("B", False), ("CLK", False), ("CLK", True)),
                   data(3, ("B", True), ok=False)]
        self.assertEqual(return_by_net(samples), [
            dict(net="CLK", checked=4, missing=3, affectedSeeds=[1, 2], worst=2),
            dict(net="B", checked=2, missing=0, affectedSeeds=[], worst=0)])
        self.assertEqual(return_by_net([]), [])

    def test_missing_signal_copper_cannot_be_counted_as_a_shorter_path(self):
        wire = dict(segments=[[1, 2, 1, 4, 5, "Top"]])
        data = dict(clockCopper={"CLK": wire}, pairCopper=[dict(p="D+", n="D-", padsP=2, padsN=3)],
                    pairTraces={"D+": wire, "D-": wire})
        self.assertEqual(missing_signal_copper(data), [])
        data["clockCopper"]["CLK"] = dict(vias=[[1, 2, 24, 12]], segments=[])
        data["pairTraces"]["D-"] = dict(segments=[[1, 2, 1, 2, 5, "Top"]])
        self.assertEqual(missing_signal_copper(data), ["CLK", "D-"])
        data["pairCopper"][0]["padsN"] = 1
        self.assertEqual(missing_signal_copper(data), ["CLK"])
        del data["pairTraces"]["D+"]
        self.assertEqual(missing_signal_copper(data), ["CLK", "D+"])

    def test_final_clearance_respects_lock_budget_pin_limit_and_existing_guards(self):
        b = example()
        b.source["spec"]["clearance"] = 18
        c = b.comps["C5"] = component("C5", 0, 73, ["VCC", "GND"])
        pin = b.pad("U1.4")
        dist = distance(pad(c, "VCC"), pin)
        caps = [dict(cap=c.ref, ic_pin=pin.key, dist=dist, limit=120)]

        def safe(board, refs):
            return all(fits(board, board.comps[r]) for r in refs)

        self.assertIs(finish_clearance(b, caps, [], set(), safe, 0), b)
        self.assertIs(finish_clearance(b, caps, [], {"C5"}, safe, 1), b)
        self.assertIs(finish_clearance(b, caps, [], set(), lambda *_: False, 1), b)
        tight = [{**caps[0], "limit": 12}]
        self.assertIs(finish_clearance(b, tight, [], set(), safe, 1), b)
        trial = finish_clearance(b, caps, [], set(), safe, 1)
        self.assertIsNot(trial, b)
        self.assertLess(body_spacing(trial)["shortPairs"], body_spacing(b)["shortPairs"])
        self.assertLessEqual(distance(pad(trial.comps["C5"], "VCC"), pin), dist + 20)
        self.assertEqual(b.comps["C5"].y, 73)
        self.assertIs(b.comps["U1"], trial.comps["U1"])

    def test_displaced_switch_pull_requires_a_unique_control_and_die(self):
        b = example()
        pull = b.comps["R5"] = component("R5", 300, 200, ["GPIO", "GND"])
        rails = {"GND", "VCC"}
        self.assertIsNone(switch_target(b, pull, rails, b.nets()))
        switch = b.comps["SW4"] = component("SW4", 200, 100, ["GPIO", "GPIO"])
        self.assertEqual(switch_target(b, pull, rails, b.nets()), switch.pads[0])
        b.comps["SW6"] = component("SW6", 300, 100, ["GPIO", "VCC"])
        self.assertIsNone(switch_target(b, pull, rails, b.nets()))
        del b.comps["SW6"]
        b.comps["TP6"] = component("TP6", 250, 300, ["GPIO", "GND"])
        self.assertIsNone(switch_target(b, pull, rails, b.nets()))

    def test_repeat_summary_keeps_distinct_sites_planes_and_seed_counts(self):
        def point(x, **kw):
            return {**dict(net="DATA", need="cap", refs=["A/GND", "B/VCC"], layers=["Top", "Bottom"],
                           at=[x, 4], nearest_mil=190, cap="C1", limit_mil=150, missing=True), **kw}

        seeds = [
            dict(seed=2, ok=True, paths=[point(65, cap="C3"), point(65), point(580, missing=False)]),
            dict(seed=1, ok=True, paths=[point(0), point(580)]),
            dict(seed=3, ok=True, paths=[point(130), point(581, refs=["A/GND", "B/AUX"])]),
            dict(seed=4, ok=False, paths=[point(582)]),
        ]
        repeat = repeated_returns(seeds)
        self.assertEqual(len(repeat), 1)
        self.assertEqual(repeat[0]["seeds"], [1, 2])
        self.assertEqual(repeat[0]["observations"], 3)
        self.assertEqual(repeat[0]["nearestCapacitors"], ["C1", "C3"])
        self.assertEqual(repeat, repeated_returns(seeds[::-1]))
        self.assertEqual(repeated_returns(seeds[:1]), [])

    def test_repeat_summary_handles_missing_return_vias_and_unknown_distance(self):
        path = dict(net="CLK", need="via", refs=["A/GND", "B/GND"], layers=["Top", "Bottom"],
                    at=[-50, -30], nearest_mil=None, limit_mil=100, missing=True)
        item, = repeated_returns([dict(seed=n, ok=True, paths=[path]) for n in (1, 2)])
        self.assertEqual(item["missingNeighborCount"], 2)
        self.assertIsNone(item["nearestMaxMil"])
        self.assertEqual(item["nearestCapacitors"], [])
        self.assertEqual(item["centerMil"], [-50, -30])

    def test_clock_channel_propagates_clearance_and_stops_at_locked_neighbors(self):
        b = example()
        osc = b.comps["Y1"]
        b.comps["C2"] = component("C2", 40, -380, ["XOUT", "GND"])
        b.comps["R5"] = component("R5", 88, -380, ["XOUT", "VCC"])
        self.assertIs(push_row(b, osc, 0, 1, 18, {"C2"}, 18), b)
        trial = push_row(b, osc, 0, 1, 18, {"C2", "R5"}, 18)
        self.assertEqual((trial.comps["C2"].x, trial.comps["R5"].x), (48, 96))
        self.assertEqual(b.comps["C2"].x, 40)
        self.assertIs(push_row(b, osc, 0, 1, 50, {"C2", "R5"}, 18), b)
        b.comps["R6"] = component("R6", 0, -410, ["GPIO", "GND"])
        self.assertEqual(push_row(b, osc, 1, -1, 18, {"R6"}, 18).comps["R6"].y, -418)

    def test_far_pad_channel_uses_trace_rules_and_honors_guards_and_pin_limits(self):
        b = example()
        b.source["spec"].update(clearance=18, net_rules={"default": {"clearance": 7}, "XIN": {"width": 7}})
        b.comps["Y1"].pads.append(Pad("Y1", "3", "GND", -10, -373))
        rows = [dict(xtal="Y1", net=n, ic_pin="U1."+str(i+1), dist=380, load_caps=[])
                for i, n in enumerate(("XIN", "XOUT"))]
        trial = clock_channels(b, ["C1", "C2"], [], rows, lambda *_: True)
        self.assertEqual(trial.comps["C1"].x, -65)
        self.assertEqual(trial.comps["C2"].x, 60)
        self.assertIs(clock_channels(b, ["C1"], [], rows, lambda *_: False), b)
        self.assertIs(clock_channels(b, ["C2"], [], rows, lambda *_: True), b)
        rows[0]["load_caps"] = [["C1", 60]]
        self.assertIs(clock_channels(b, ["C1"], [], rows, lambda *_: True), b)
        rows[0]["load_caps"] = []
        caps = [dict(cap="C1", net="XIN", ic_pin="Y1.1", dist=60, limit=62)]
        self.assertIs(clock_channels(b, ["C1"], caps, rows, lambda *_: True), b)

    def test_shunt_pair_returns_to_the_ic_edge_with_the_capacitor_first(self):
        b = example()
        b.source["spec"]["clearance"] = 18
        b.comps["C5"] = component("C5", -350, 200, ["GND", "GPIO"])
        b.comps["R5"] = component("R5", 350, 200, ["GPIO", "VCC"])
        clocks = [dict(ic_pin="U1.1", xtal="Y1")]
        result = settle_signals(b, clocks, ["R5", "C5"], set())
        self.assertIsNotNone(result)
        cap, bias = result.comps["C5"], result.comps["R5"]
        pin = b.pad("U1.5")
        self.assertEqual(cap.x, bias.x)
        self.assertEqual(pin.x, cap.x)
        self.assertGreaterEqual(cap.bbox[1] - b.comps["U1"].bbox[3], 18)
        self.assertGreaterEqual(bias.bbox[1] - cap.bbox[3], 18)
        for part in (cap, bias):
            self.assertTrue(fits(result, part))
            self.assertLess(distance(pad(part, "GPIO"), pin), distance(pad(b.comps[part.ref], "GPIO"), pin))
        self.assertIsNone(settle_signals(b, clocks, ["C5", "R5"], {"R5"}))
        self.assertIsNone(settle_signals(b, clocks, ["C5"], set()))
        b.comps["C5"].side = "Bottom"
        self.assertIsNone(settle_signals(b, clocks, ["C5", "R5"], set()))

    def test_interface_alignment_uses_topology_and_preserves_differential_order(self):
        b = interface_board()
        self.assertEqual(len(list(protected_pairs(b))), 1)
        trial = align_interfaces(b, {"U2", "J9"}, {})
        self.assertIsNotNone(trial)
        self.assertLess(distance(trial.comps["J9"], trial.comps["D7"]), 150)
        self.assertIs(trial.comps["J9"], b.comps["J9"])
        self.assertIs(trial.comps["U2"], b.comps["U2"])
        a, c = trial.comps["R33"], trial.comps["R34"]
        self.assertLess(a.x, c.x)
        self.assertEqual(a.y, c.y)
        self.assertLess(distance(a, trial.comps["U2"]), 150)
        self.assertTrue(all(fits(trial, trial.comps[r]) for r in ("R33", "R34", "D7")))
        self.assertEqual(b.comps["D7"].x, 0)

    def test_series_escape_keeps_pin_limits_and_uses_only_the_same_ics_capacitors(self):
        b = interface_board()
        part = b.comps["C5"] = component("C5", 300, 50, ["VCC", "GND"])
        pin = b.pad("U2.3")
        start = distance(pad(part, "VCC"), pin)
        caps = [dict(cap=part.ref, ic_pin=pin.key, dist=start, limit=120, net="VCC", bulk=False)]
        series = {"R33", "R34"}

        def safe(board, refs):
            return all(fits(board, board.comps[r]) for r in refs)

        trial = clear_series(b, caps, series, set(), safe, 3)
        self.assertIsNot(trial, b)
        self.assertIsNot(trial.comps["C5"], part)
        self.assertLessEqual(distance(pad(trial.comps["C5"], "VCC"), pin), start + 20)
        for ref, n in [("R33", "IN_P"), ("R34", "IN_N")]:
            target = pad(b.comps["U2"], n)
            self.assertLess(distance(pad(trial.comps[ref], n), target), distance(pad(b.comps[ref], n), target))
        self.assertLess(trial.comps["R33"].x, trial.comps["R34"].x)
        self.assertEqual(trial.comps["R33"].y, trial.comps["R34"].y)
        self.assertEqual(body_spacing(trial)["shortPairs"], 0)
        self.assertEqual(part.y, 50)
        self.assertIs(trial.comps["D7"], b.comps["D7"])
        for locked in ({"R33"}, {"C5"}):
            self.assertIs(clear_series(b, caps, series, locked, safe, 3), b)
        for change in (dict(bulk=True), dict(limit=1), dict(ic_pin="D7.1")):
            self.assertIs(clear_series(b, [{**caps[0], **change}], series, set(), safe, 3), b)
        self.assertIs(clear_series(b, caps, {"R34"}, set(), safe, 3), b)
        self.assertIs(clear_series(b, caps, series, set(), lambda *_: False, 3), b)
        self.assertIs(clear_series(b, caps, series, set(), safe, 1), b)

    def test_ambiguous_unknown_or_locked_interfaces_are_left_alone(self):
        b = interface_board()
        for part in ("R34", "D7"):
            self.assertIsNone(align_interfaces(b, {part}, {}))
        b.comps["D7"].value = "unclassified IC"
        self.assertIsNone(align_interfaces(b, set(), {}))
        b = interface_board()
        b.comps["J10"] = component("J10", 550, 0, ["OUT_P", "OUT_N"])
        self.assertIsNone(align_interfaces(b, set(), {}))
        b = interface_board()
        b.comps["TP1"] = component("TP1", 560, 0, ["IN_P", "GND"])
        self.assertIsNone(align_interfaces(b, set(), {}))

    def test_inline_protection_uses_the_segment_and_honors_the_move_budget(self):
        left = SimpleNamespace(x=-10, y=1)
        right = SimpleNamespace(x=10, y=1)
        self.assertEqual(path_offset(SimpleNamespace(x=0, y=-4), left, right), 5)
        self.assertEqual(path_offset(SimpleNamespace(x=13, y=-3), left, right), 5)
        self.assertEqual(path_offset(left, right, right), 20)
        b = interface_board()
        trial = align_interfaces(b, {"J9", "U2"}, {}, inline=True)
        self.assertIsNotNone(trial)
        self.assertTrue(fits(trial, trial.comps["D7"]))
        self.assertLess(distance(trial.comps["D7"], b.comps["J9"]), 150)
        self.assertIsNone(align_interfaces(b, {"R34"}, {}, inline=True))
        b.routed = True
        b.segs = [Seg("IN_P", "Top", -250, 220, 290, 0, 5)]
        planner = Planner(b, ["U2", "J9"])
        result, reason = planner.interface_candidate({"moves": []}, 2, inline=True)
        self.assertIsNone(result)
        self.assertIn("maxMoves", reason)
        self.assertFalse(planner.plan(2, interfaces=True)["candidates"])
        full = planner.plan(3, interfaces=True)
        self.assertIn("interfaces", full["candidates"])
        self.assertTrue(all(len(c["moves"]) <= 3 for c in full["candidates"].values()))
        # Coincident pair centroids at a reversible connector have no unique ordering.
        b.comps["J9"].pads.extend([Pad("J9", "3", "OUT_P", -590, 0), Pad("J9", "4", "OUT_N", -610, 0)])
        self.assertIsNone(align_interfaces(b, {"U2", "J9"}, {}, inline=True))

    def test_joint_assignment_prunes_dead_ends_and_respects_budget(self):
        a = component("C3", 0, 0, ["VCC", "GND"])
        b = component("C4", 0, 5, ["VCC", "GND"])
        alt = component("C3", 45, 5, ["VCC", "GND"])
        domains = {"C3": [a, alt], "C4": [b]}
        self.assertIs(pack(domains)["C3"], alt)
        self.assertIsNone(pack(domains, node_limit=1))
        self.assertIsNone(pack({"C3": [a], "C4": [b]}))
        self.assertIsNone(pack({"C4": []}))
        b.side = "Bottom"
        self.assertIs(pack(domains)["C3"], a)

    def test_joint_assignment_prefers_clearance_but_allows_narrow_corridors(self):
        a = component("C3", 0, 0, ["VCC", "GND"])
        narrow = component("C4", 38, 0, ["VCC", "GND"])
        wide = component("C4", 48, 0, ["VCC", "GND"])
        domain = {"C3": [a], "C4": [narrow, wide]}
        self.assertIs(pack(domain, clearance=18)["C4"], wide)
        self.assertIs(pack({**domain, "C4": [narrow]}, clearance=18)["C4"], narrow)
        self.assertIsNone(pack({**domain, "C4": [narrow]}, minimum=18))
        self.assertIs(pack(domain, minimum=18)["C4"], wide)

    def test_cluster_search_keeps_pins_locked_and_places_both_capacitors(self):
        b = example()
        caps = []
        for name, x in (("C3", -350), ("C4", 350)):
            b.comps[name] = component(name, x, 260, ["VCC", "GND"])
            caps.append(dict(cap=name, net="VCC", bulk=False, excess=220, limit=120, ic_pin="U1.4"))
        result, _ = repack(b, caps, [], {"U1"}, {"C3", "C4"})
        self.assertIsNotNone(result)
        self.assertIs(result.comps["U1"], b.comps["U1"])
        self.assertEqual(b.comps["C3"].x, -350)
        for name in ("C3", "C4"):
            self.assertTrue(fits(result, result.comps[name]))
            self.assertLessEqual(distance(pad(result.comps[name], "VCC"), b.pad("U1.4")), 120)
        self.assertIsNone(repack(b, caps, [], {"C3", "C4"}, {})[0])

    def test_site_limits_use_pad_distance_instead_of_the_soft_cost(self):
        b = example()
        target = b.pad("U1.4")
        c = component("C3", -300, 250, ["VCC", "GND"])
        b.comps[c.ref] = c
        options = sites(b, c, target, "VCC", count=12, clearance=45, within=90, radius=120)
        self.assertTrue(options)
        self.assertTrue(all(distance(pad(candidate, "VCC"), target) <= 90 for candidate in options))
        self.assertTrue(any(q.x < target.x for q in options) and any(q.x > target.x for q in options))
        a, z = b.comps["U1"].pads[:2]
        self.assertLess(load_cost(SimpleNamespace(x=target.x, y=target.y+20), target, a, z),
                        load_cost(SimpleNamespace(x=target.x+20, y=target.y), target, a, z))

    def test_recommendation_must_match_exact_routed_poses(self):
        b = example()
        m = dict(ref="Y1", x=0, y=-380, rot=360)
        self.assertEqual(verify_poses(b, [m]), {"Y1"})
        for changes in ({"x": 1}, {"y": -379}, {"rot": 90}, {"x": float("nan")}):
            with self.assertRaisesRegex(ValueError, "disagrees"):
                verify_poses(b, [{**m, **changes}])
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            verify_poses(b, [m, m])

    def test_missing_candidate_record_never_wins(self):
        data = {"candidates": [dict(id="a", moves=[{}])],
                "decision": {"winner": "a", "rows": [dict(id="a", verdict="better", rank=1)]}}
        result = quality_decision(data, [dict(id="base", mean={"score": 90})])
        self.assertIsNone(result["winner"])
        self.assertEqual(result["rows"][0]["verdict"], "error")

    def test_kernel_timeout_rejects_even_a_zero_unrouted_session(self):
        with TemporaryDirectory() as temp:
            folder = Path(temp)
            for f in ("route.dsn", "route.ses"):
                (folder / f).write_text("data")
            row = dict(gate=True, timed_out=False, unrouted=0)
            log = folder / "router.log"
            counts = "final score: 1000.0 (0 unrouted and 0 violations)\n"
            log.write_text(counts + "Job 'A' finished with state: TIMED_OUT")
            self.assertTrue(route_status(row, folder)["reasons"])
            log.write_text(counts + "Job 'A' finished with state: COMPLETED")
            proof = route_status(row, folder)
            self.assertEqual(proof["reasons"], [])
            (folder / "route.ses").write_text("a different session")
            self.assertIn("routing artifacts changed after verification",
                          route_status({**row, **proof}, folder)["reasons"])
            self.assertTrue(route_status({**row, "timed_out": True}, folder)["reasons"])
            log.write_text(counts.replace("0 violations", "2 violations") + "Job 'A' finished with state: COMPLETED")
            self.assertTrue(route_status(row, folder)["reasons"])

    def test_no_failed_winner_or_history_record_and_reselect_valid_alternative(self):
        def fake(*args):
            return {"winner": "a", "winner_small": "a", "max_moves": 1,
                    "rows": [dict(id=n, verdict="better", rank=i) for i, n in enumerate("ab")]}
        layouts = [dict(id="a", moves=[{}], routes=[]), dict(id="b", moves=[{}, {}], routes=[])]
        result = gate_decision(fake(), {"a"}, layouts)
        self.assertEqual(result["winner"], "b")
        self.assertIsNone(result["winner_small"])
        self.assertEqual(result["rows"][0]["verdict"], "error")
        empty = guarded_decider(fake, Path("."), 2)(dict(id="base", routes=[]), layouts)
        self.assertIsNone(empty["winner"])
        self.assertTrue(all(row["verdict"] == "error" for row in empty["rows"]))

    def test_recommendations_require_both_checks(self):
        data = {"candidates": [dict(id="a", moves=[{}]), dict(id="b", moves=[{}, {}])],
                "decision": {"winner": "a", "winner_small": "a", "max_moves": 1,
                             "rows": [dict(id=n, verdict="better", rank=i) for i, n in enumerate("ab")]}}
        rows = [dict(id="base", mean={"score": 90}), dict(id="a", mean={"score": 30}, reasons=["clockVias increased"]),
                dict(id="b", mean={"score": 40}, reasons=[])]
        decision = quality_decision(data, rows)
        self.assertEqual(decision["routingWinner"], "a")
        self.assertEqual(decision["winner"], "b")
        self.assertIsNone(decision["winner_small"])
        self.assertEqual(decision["rows"][0]["verdict"], "rejected")

    def test_crystal_and_load_group_are_indivisible(self):
        board = example()
        p = Planner(board, [])
        self.assertFalse(p.plan(2)["candidates"])
        plan = p.plan(3)
        group = plan["candidates"]["clock"]
        self.assertEqual({m["ref"] for m in group["moves"]}, {"C1", "C2", "Y1"})
        self.assertLess(group["frozenPins"]["clockMaxMm"], plan["baseline"]["clockMaxMm"])
        self.assertFalse(Planner(board, ["C1"]).plan(3)["candidates"])
        self.assertEqual(board.comps["Y1"].y, -380)
        pins = board.comps["U1"].pads[:2]
        self.assertFalse(aligned(*pins, *pins[::-1]))

    def test_seed_layout_respects_anchors_budget_and_keepouts(self):
        b = example()
        start = [dict(ref="C1", x=-70, y=-380, rot=0)]
        with self.assertRaisesRegex(ValueError, "distinct"):
            Planner(b, [], start * 2)
        with self.assertRaisesRegex(ValueError, "lock"):
            Planner(b, ["C1"], start)
        with self.assertRaisesRegex(ValueError, "maxMoves"):
            Planner(b, [], start).plan(0)
        b.source["keepouts"] = [dict(layer="Top", points=[(-80,-400), (-40,-360)])]
        self.assertFalse(fits(b, b.comps["C1"]))
        b.source["keepouts"][0]["layer"] = "Bottom"
        self.assertTrue(fits(b, b.comps["C1"]))

    def test_narrow_slot_does_not_relax_body_clearance(self):
        boxes = [(-100,-150,100,-49.7), (-100,32.5,100,150)]
        ys = site_axis(0, -33, 33, 1, boxes, 5)
        self.assertTrue(any(y - 33 >= -49.7 + 8 and y + 33 <= 32.5 - 8 for y in ys))

    def test_spread_only_translates_selected_parts_and_preserves_pad_limits(self):
        left = component("U1", 0, 0, ["VCC", "GND"])
        right = component("C1", 38, 0, ["VCC", "GND"])
        board = Board((-200, -200, 200, 200), ["Top", "Bottom"], {"U1": left, "C1": right},
                      source={"spec": {"clearance": 18}})
        cap = dict(net="VCC", cap="C1", ic_pin="U1.1", dist=38, limit=46)
        safe = lambda b, refs: all(fits(b, b.comps[r]) for r in refs)
        result = spread(board, ["C1"], [cap], [], safe)
        self.assertIs(result.comps["U1"], left)
        self.assertEqual(result.comps["C1"].rot, right.rot)
        self.assertEqual(result.comps["C1"].x, 46)
        self.assertEqual(board.comps["C1"].x, 38)
        self.assertEqual(body_spacing(result)["shortfallMil"], 2)
        self.assertIs(spread(board, ["C1"], [cap], [], lambda *_: False), board)

    def test_opposite_side_through_hole_blocks_a_move(self):
        b = example()
        part = b.comps["C1"]
        other = component("U2", part.x, part.y, ["VCC", "GND"])
        other.side = "Bottom"
        b.comps["U2"] = other
        self.assertTrue(fits(b, part))
        other.pads[0].layers = frozenset({"*"})
        self.assertTrue(other.pads[0].through)
        self.assertFalse(fits(b, part))

    def test_different_planes_need_the_right_capacitor(self):
        b = example()
        cap = component("C3", 10, 0, ["GND", "+3V3"])
        b.comps[cap.ref] = cap
        path = dict(need="cap", plane_nets=["+3V3", "GND"], at=[0,0], limit_mil=150, missing=True)
        self.assertTrue(covers(cap, path))
        self.assertFalse(covers(cap, {**path, "plane_nets": ["GND", "+5V"]}))
        self.assertFalse(covers(cap, {**path, "at": [181,0]}))
        self.assertEqual(projected(b, [path, {**path, "need": "via"}]), 1)

    def test_compare_actual_ses_layers(self):
        b = example()
        b.source["spec"]["net_rules"] = {"XIN": {"layers": ["TopLayer"]}}
        self.assertEqual(layer_use(b)["XIN"]["outside"], [])
        b.segs.append(Seg("XIN", "Bottom", -10, 0, -20, 0, 5))
        b.vias.append(Via("XIN", -10, 0))
        self.assertEqual(layer_use(b)["XIN"]["outside"], ["Bottom"])
        self.assertEqual(layer_use(b)["XIN"]["vias"], 1)
        copper = trace_geometry(b, {"XIN", "UNUSED"})
        self.assertEqual(copper["UNUSED"], {"lengthMm": 0, "segments": [], "vias": []})
        self.assertEqual(copper["XIN"]["segments"][-1], [-10, 0, -20, 0, 5, "Bottom"])
        self.assertEqual(copper["XIN"]["vias"], [[-10, 0, 24, 12]])
        self.assertEqual(copper["XIN"]["lengthMm"], round(390 * 0.0254, 3))

    def test_branched_copper_includes_all_segments_and_worst_seed(self):
        b = example()
        b.diff_pairs = [dict(p="XIN", n="XOUT", max_skew_mm=2)]
        b.segs.append(Seg("XOUT", "Top", 10, 0, 10, -380, 5))
        pair = pair_copper(b)[0]
        self.assertTrue(pair["branched"])
        both = trace_geometry(b, {pair["p"], pair["n"]})
        self.assertEqual(both[pair["p"]]["lengthMm"], pair["positiveMm"])
        self.assertEqual(both[pair["n"]]["lengthMm"], pair["negativeMm"])
        self.assertEqual(set(trace_geometry(b, {"XIN"})), {"XIN"})
        self.assertEqual(pair["padsP"], 3)
        self.assertEqual(pair["deltaMm"], 0)
        b.segs.append(Seg("XOUT", "Top", 10, -380, 110, -380, 5))
        detour = pair_copper(b)[0]
        self.assertEqual(detour["deltaMm"], 2.54)
        def row(*pairs):
            seeds = [dict(seed=i+1, pairCopper=[p]) for i, p in enumerate(pairs)]
            return {"worstPairCopper": worst_pair_copper(seeds)}
        self.assertIn("seed 2", pair_regressions(row(pair, pair), row(pair, detour))[0])
        self.assertFalse(pair_regressions(row(detour), row(pair)))
        self.assertFalse(pair_regressions(row(pair), row({**detour, "deltaMm": 2})))
        self.assertTrue(pair_regressions(row(pair), row()))
        self.assertTrue(pair_regressions(row(pair), row({**detour, "padsP": 4})))

    def test_incomplete_seed_sets_and_clock_vias_block_recommendations(self):
        for bad in [[seed(1)], [seed(1),seed(1)], [seed(1),{**seed(2), "ok": False}]]:
            self.assertIsNone(summarize_seeds(bad, 2))
        mean = summarize_seeds([seed(1), seed(2)], 2)
        self.assertEqual(mean["returnMissing"], 1.5)
        ref = dict.fromkeys(("clockMaxMm","clockExcessMm","clockLoadMaxMm","decapsFar","decapMaxMm","decapExcessMm"), 1)
        base = dict(mean=mean, frozenPins=ref, constraintMil=0, illegal={}, preExisting=0)
        better = {**base, "mean": {**mean, "returnMissing": 1}}
        self.assertEqual(review_reasons(base, better, 5), [])
        outlier = {**better, "mean": {**better["mean"], "clockWorstMm": 1}}
        self.assertIn("clockWorstMm increased", review_reasons(base, outlier, 5))
        better["mean"]["clockVias"] += 1
        self.assertIn("clockVias increased", review_reasons(base, better, 5))
        self.assertTrue(review_reasons(base, {**better, "mean": None}, 5))


if __name__ == "__main__":
    unittest.main()
