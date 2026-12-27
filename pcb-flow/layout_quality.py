"""Read-only placement candidates and routed checks for pcb_flow tools.

Coordinates and search limits are mil. A plan projects coverage at the original
vias only. A review re-reads the *new* SES copper for every completed seed.
"""
import argparse
import json
import math
import os
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

if os.environ.get("FREE_ROUTER_HOME"):
    sys.path.insert(0, os.environ["FREE_ROUTER_HOME"])
sys.path.insert(0, str(Path(__file__).resolve().parent))

from free_router import constraints
from free_router.analyze import DEFAULTS
from free_router.io_easyeda import load_board
from free_router.optimize import guard_index, guard_violations, guards, locked_parts
from free_router.placement import legal, with_moves
from free_router.semantic import crystal_analysis, decap_analysis, diffpair_analysis
from free_router.si import run_si
from placement_clusters import finish_clearance, repack, settle_signals
from placement_interfaces import align_interfaces, clear_series
from placement_pairs import changed_nets
from placement_returns import adjust_returns
from placement_sites import covers, distance, fits, pad, pose, sites
from placement_spacing import body_spacing, clock_channels, spread


def mm(mil):
    return round(mil * 0.0254, 3)


def layout(board, owners=None):
    cfg = {**DEFAULTS, **(board.source.get("spec", {}).get("analysis") or {})}
    caps = decap_analysis(board, max_dist=cfg["decap_max"], owners=owners or cfg.get("decap_owner"),
                          ignore=set(cfg.get("decap_ignore", ())))
    clocks = crystal_analysis(board, cfg["xtal_max"])
    return caps, clocks


def stats(caps, clocks):
    return {
        "decaps": len(caps), "decapsFar": sum(r["excess"] > 0 for r in caps),
        "decapMaxMm": mm(max((r["dist"] for r in caps), default=0)),
        "decapExcessMm": mm(sum(r["excess"] for r in caps)),
        "clockMaxMm": mm(max((r["dist"] for r in clocks), default=0)),
        "clockExcessMm": mm(sum(r["excess"] for r in clocks)),
        "clockLoadMaxMm": mm(max((d for r in clocks for _, d in r["load_caps"]), default=0)),
    }


def return_summary(paths):
    missing = [r for r in paths if r["missing"]]
    return {"checked": len(paths), "missing": len(missing),
            "needs": dict(Counter(r["need"] for r in missing)),
            "byNet": dict(Counter(r["net"] for r in missing))}


def return_by_net(seeds):
    """Count crossings and affected seeds even when the via moves between trials."""
    counts = {}
    for seed in seeds:
        if not seed["ok"]:
            continue
        missing = Counter()
        for point in seed["paths"]:
            net = point["net"]
            row = counts.setdefault(net, dict(net=net, checked=0, missing=0, worst=0, affectedSeeds=[]))
            row["checked"] += 1
            if point["missing"]:
                missing[net] += 1
        for net, hits in missing.items():
            row = counts[net]
            row["missing"] += hits
            row["worst"] = max(row["worst"], hits)
            row["affectedSeeds"].append(seed["seed"])
    return sorted(counts.values(), key=lambda v: (-v["missing"], -len(v["affectedSeeds"]), v["net"]))


def repeated_returns(seeds):
    """Group nearby missing return paths from distinct successful seeds.

    Require all members of a group to be close, so a chain of nearby vias
    cannot turn two separate crossings of one net into a single location.
    """
    groups = defaultdict(list)
    for seed in sorted(seeds, key=lambda s: s["seed"]):
        if not seed["ok"]:
            continue
        for path in sorted(seed["paths"], key=lambda p: tuple(p["at"])):
            if not path["missing"]:
                continue
            key = (path["net"], path["need"], tuple(path["layers"]), tuple(path["refs"]), path["limit_mil"])
            radius = path["limit_mil"] / 2
            candidates = [(max(math.dist(path["at"], q["at"]) for _, q in cluster), index)
                          for index, cluster in enumerate(groups[key])]
            if not candidates or min(candidates)[0] > radius:
                groups[key].append([])
                index = len(groups[key]) - 1
            else:
                _, index = min(candidates)
            groups[key][index].append((seed["seed"], path))
    result = []
    for (net, need, layers, refs, limit), clusters in groups.items():
        for cluster in clusters:
            ids = sorted({i for i, _ in cluster})
            if len(ids) < 2:
                continue
            points = [p for _, p in cluster]
            gaps = [p["nearest_mil"] for p in points if p["nearest_mil"] is not None]
            center = [round(sum(p["at"][axis] for p in points) / len(points), 2) for axis in (0, 1)]
            result.append({"net": net, "need": need, "layers": layers, "refs": refs, "seeds": ids,
                           "centerMil": center, "observations": len(points), "limitMil": limit,
                           "nearestCapacitors": sorted({p["cap"] for p in points if p.get("cap")}),
                           "missingNeighborCount": len(points) - len(gaps),
                           "nearestMinMil": min(gaps, default=None), "nearestMaxMil": max(gaps, default=None)})
    return sorted(result, key=lambda v: (-len(v["seeds"]), -v["missingNeighborCount"],
                                        -(v["nearestMaxMil"] or 0), v["net"], v["centerMil"]))


def projected(board, paths):
    # Via-only requests cannot be solved by moving a capacitor.
    caps = [c for c in board.comps.values() if c.is_two_pin and
            (c.ref.upper().startswith("C") or "CAP" in c.fp.upper())]
    return sum(not any(covers(c, p) for c in caps) if p["need"] == "cap" else p["missing"] for p in paths)


class Planner:
    def __init__(self, board, lock, start=()):
        self.board = board
        self.caps, self.clocks = layout(board)
        self.owners = {r["cap"]: r["ic_pin"] for r in self.caps}
        self.locked = set(locked_parts(board, {})) | set(lock) | {r for r, c in board.comps.items() if c.fixed}
        self.locked.update(c.ref for c in board.comps.values() if any(p.through for p in c.pads))
        self.relations = guards(board)
        self.index = guard_index(self.relations)
        self.constraints = constraints.index(board, board.source["spec"].get("constraints", []))
        self.copper = copper_summary(board, self.clocks)
        self.paths = self.copper["paths"]
        self.start_refs = [m["ref"] for m in start]
        if len(set(self.start_refs)) != len(start) or set(self.start_refs) - board.comps.keys():
            raise ValueError("startMoves must reference distinct components in the snapshot")
        self.initial = with_moves(board, start) if start else board
        if start and not self.safe(self.initial, self.start_refs):
            blocked = {r: legal(self.initial, self.initial.comps[r])[1] or ["outline/keepout"]
                       for r in self.start_refs if not fits(self.initial, self.initial.comps[r])}
            violations = guard_violations(self.initial, self.relations, self.index, self.start_refs)
            raise ValueError(f"startMoves conflict: locked={sorted(self.locked.intersection(self.start_refs))}, "
                             f"blocked={blocked}, guards={violations}, check accepted constraints")
        self.initial_caps, self.initial_clocks = layout(self.initial, self.owners)

    def safe(self, after, refs):
        return (not self.locked.intersection(refs)
                and all(fits(after, after.comps[r]) for r in refs)
                and not self.constraints.worsened(self.board, after, refs, tol=0)
                and not guard_violations(after, self.relations, self.index, refs))

    def clock_group(self, work, rows, budget):
        name = rows[0]["xtal"]
        loads = {ref: v["net"] for v in rows for ref, _ in v["load_caps"]}
        group = [name, *loads]
        if (len(group) > budget or self.locked.intersection(group) or not any(r["excess"] for r in rows)
                or any(not work.comps[r].is_two_pin for r in loads)):
            return work, []
        # Clear only the group's old boxes in the offline copy. Repack the
        # crystal and its load capacitors as an indivisible candidate.
        best = (max(q["dist"] for q in rows), work)
        crystal = work.comps[name]
        net, target = rows[0]["net"], work.pad(rows[0]["ic_pin"])
        targets = [(r["net"], work.pad(r["ic_pin"])) for r in rows[1:]]
        for candidate in sites(work, crystal, target, net, count=48, omit=loads, clock_targets=targets):
            longest = max(distance(pad(candidate, q["net"]), work.pad(q["ic_pin"])) for q in rows)
            if longest + 0.5 >= best[0]:
                break
            cur = with_moves(work, [pose(candidate)])
            todo = set(loads)
            for ref, n in loads.items():
                opts = sites(cur, cur.comps[ref], pad(candidate, n), n, omit=todo)
                if not opts:
                    break
                cur.comps[ref] = opts[0]
                todo.remove(ref)
            if not todo and self.safe(cur, group):
                best = longest, cur
        return (best[1], group) if best[1] is not work else (work, [])

    def propose(self, budget, return_aware=False, clock_only=False):
        work = self.initial
        moved = []
        groups = defaultdict(list)
        for r in self.initial_clocks:
            groups[r["xtal"]].append(r)
        for rows in groups.values():
            next_board, refs = self.clock_group(work, rows, budget)
            if len(set(self.start_refs + moved + refs)) <= budget:
                work = next_board
                moved.extend(refs)
        paths = self.paths if return_aware else ()
        for row in sorted(self.initial_caps, key=lambda r: -r["excess"]):
            if clock_only:
                break
            ref, net = row["cap"], row["net"]
            if (not row["excess"] or ref in self.locked or ref in moved or
                    len(set(self.start_refs + moved + [ref])) > budget):
                continue
            target = work.pad(row["ic_pin"])
            choices = sites(work, work.comps[ref], target, net, paths, count=6)
            if not choices and row["dist"] > 280:
                choices = sites(work, work.comps[ref], target, net, paths, count=6, radius=560, step=10)
            for c in choices:
                if distance(pad(c, net), target) >= row["dist"] - 1:
                    continue
                after = with_moves(work, [pose(c)])
                if self.safe(after, [ref]):
                    work = after
                    moved.append(ref)
                    break
        if not moved:
            return None
        moved = list(dict.fromkeys(self.start_refs + moved))
        if not self.safe(work, moved):
            return None
        return self.candidate(work, moved)

    def candidate(self, work, moved):
        return {"moves": [pose(work.comps[r]) for r in moved],
                "frozenPins": stats(*layout(work, self.owners)), "reassigned": stats(*layout(work)),
                "bodySpacing": body_spacing(work),
                "projectedMissingAtOriginalVias": projected(work, self.paths)}

    def clustered(self, seed, budget, balance):
        start = with_moves(self.board, seed["moves"])
        before = layout(start, self.owners)
        work, reason = repack(start, *before, self.locked, self.index, balance)
        if work is None:
            return None, reason
        refs = sorted(r for r in self.board.comps if pose(work.comps[r]) != pose(self.board.comps[r]))
        if len(refs) > budget:
            return None, f"joint placement needs {len(refs)} moves, maxMoves is {budget}"
        if not self.safe(work, refs):
            return None, "joint placement conflicts with placement, distance or accepted constraints"
        if balance:
            # A relocated supply owner may need a final small translation as
            # well. Preserve its search radius and every frozen pin bound.
            owners = {pin.partition(".")[0] for pin in self.owners.values()}
            shifted = {r for r in refs if r in owners and pose(start.comps[r]) != pose(work.comps[r])}
            adjust = [r for r in refs if work.comps[r].is_two_pin or r in shifted]

            def valid(board, moved):
                return (all(distance(start.comps[r], board.comps[r]) <= 120 for r in shifted)
                        and self.safe(board, moved))

            spaced = spread(work, adjust, *layout(work, self.owners), valid)
            if self.safe(spaced, refs) and body_spacing(spaced)["shortfallMil"] < body_spacing(work)["shortfallMil"]:
                work = spaced
        candidate = self.candidate(work, refs)
        if candidate["frozenPins"]["decapsFar"] >= seed["frozenPins"]["decapsFar"]:
            return None, "joint placement did not reduce the over-limit count"
        return candidate, reason

    def interface_candidate(self, seed, max_moves, inline=False):
        start = with_moves(self.board, seed["moves"])
        work = align_interfaces(start, self.locked, self.index, inline=inline)
        if work is None:
            return None, "no supported protected pair with a closer legal placement"
        refs = sorted(r for r in self.board.comps if pose(work.comps[r]) != pose(self.board.comps[r]))
        if len(refs) > max_moves:
            return None, f"interface candidate needs {len(refs)} moves, maxMoves is {max_moves}"
        if not self.safe(work, refs):
            return None, "blocked by placement, distance or accepted constraints"
        return self.candidate(work, refs), "matched series resistors and connector protection"

    def refine_cluster(self, source, balance_spacing):
        refs = [m["ref"] for m in source["moves"]]
        start = with_moves(self.board, source["moves"])
        work = settle_signals(start, self.clocks, refs, self.locked | set(self.index))
        if work is not None and self.safe(work, refs):
            yield "signals", self.candidate(work, refs)
            start = work
        if balance_spacing:
            cleared = clock_channels(start, refs, *layout(start, self.owners), self.safe)
            if cleared is not start:
                yield "channels", self.candidate(cleared, refs)

    def plan(self, max_moves, balance_spacing=False, repack_neighbors=False, interfaces=False, feedback=None):
        if len(self.start_refs) > max_moves:
            raise ValueError("maxMoves includes startMoves")
        sets = {}
        if self.start_refs:
            sets["start"] = self.candidate(self.initial, self.start_refs)
        for label, focus, clock_only in [("clock", False, True), ("supply", False, False), ("returns", True, False)]:
            row = self.propose(max_moves, focus, clock_only)
            if row and all(row["moves"] != p["moves"] for p in sets.values()):
                sets[label] = row
        if balance_spacing and sets:
            candidate = sets.get("returns") or sets.get("supply") or sets.get("clock") or sets["start"]
            current = with_moves(self.board, candidate["moves"])
            refs = [m["ref"] for m in candidate["moves"]]
            spaced = spread(current, refs, *layout(current, self.owners), self.safe)
            if spaced is not current and self.safe(spaced, refs):
                delta = self.candidate(spaced, refs)
                if delta["bodySpacing"]["shortfallMil"] < candidate["bodySpacing"]["shortfallMil"]:
                    sets["spaced"] = delta
        extra = {}
        if feedback is not None:
            seeds = feedback["seeds"]
            work, changes = adjust_returns(self.initial, self.initial_caps, seeds, self.start_refs, self.locked,
                                           self.index, self.safe, max_moves, repack_neighbors)
            points = [p for seed in seeds for p in seed["paths"]]
            before = sum(p["missing"] for p in points)
            after = projected(work, points)
            if changes and after < before:
                refs = sorted(r for r in self.board.comps if pose(work.comps[r]) != pose(self.board.comps[r]))
                sets["returnFit"] = self.candidate(work, refs)
            extra["returnFeedback"] = {"run": feedback["run"], "variant": feedback["variant"],
                                       "seedCount": len(seeds), "checked": len(points), "missing": before,
                                       "projectedMissingAtPriorVias": after, "changes": changes}
        if repack_neighbors:
            seed = sets.get("supply") or self.candidate(self.initial, self.start_refs)
            packed, extra["repackStatus"] = self.clustered(seed, max_moves, balance_spacing)
            if packed:
                sets["clustered"] = packed
        inline = None
        if interfaces:
            seed = (sets.get("clustered") or sets.get("spaced") or sets.get("supply") or
                    self.candidate(self.initial, self.start_refs))
            aligned, extra["interfaceStatus"] = self.interface_candidate(seed, max_moves)
            inline, extra["inlineStatus"] = self.interface_candidate(seed, max_moves, inline=True)
            if aligned:
                sets["interfaces"] = aligned
        if "clustered" in sets:
            sets.update(self.refine_cluster(sets.get("interfaces") or sets["clustered"], balance_spacing))
            if inline:
                for _, refined in self.refine_cluster(inline, balance_spacing):
                    inline = refined
        if inline:
            if all(inline["moves"] != p["moves"] for p in sets.values()):
                sets["inline"] = inline
            else:
                extra["inlineStatus"] = "same moves as another candidate"
        if repack_neighbors and balance_spacing and "clustered" in sets:
            source = next(sets[k] for k in ("inline", "channels", "signals", "interfaces", "clustered") if k in sets)
            start = with_moves(self.board, source["moves"])
            refs = [m["ref"] for m in source["moves"]]
            work = finish_clearance(start, layout(start, self.owners)[0], refs, self.locked, self.safe, max_moves)
            if work is not start:
                refs = sorted(r for r in self.board.comps if pose(work.comps[r]) != pose(self.board.comps[r]))
                if len(refs) <= max_moves and self.safe(work, refs):
                    final = self.candidate(work, refs)
                    if (final["bodySpacing"]["shortPairs"] < source["bodySpacing"]["shortPairs"] and
                            final["bodySpacing"]["shortfallMil"] < source["bodySpacing"]["shortfallMil"]):
                        sets["clearance"] = final
            if "inline" in sets:
                source = sets.get("clearance", sets["inline"])
                start = with_moves(self.board, source["moves"])
                refs = {m["ref"] for m in source["moves"]}
                work = clear_series(start, layout(start, self.owners)[0], refs, self.locked, self.safe, max_moves)
                if work is not start:
                    refs = sorted(r for r in self.board.comps if pose(work.comps[r]) != pose(self.board.comps[r]))
                    if len(refs) <= max_moves and self.safe(work, refs):
                        final = self.candidate(work, refs)
                        if (final["bodySpacing"]["shortPairs"] <= source["bodySpacing"]["shortPairs"] and
                                final["bodySpacing"]["shortfallMil"] <= source["bodySpacing"]["shortfallMil"]):
                            sets["escape"] = final
        return {**extra, "baseline": stats(self.caps, self.clocks), "returnPaths": return_summary(self.paths),
                "bodySpacing": body_spacing(self.board),
                "decoupling": self.caps, "clocks": self.clocks, "paths": self.paths,
                "candidates": sets, "locked": sorted(self.locked),
                "baselineCopper": self.copper,
                "stage": "placement only; reroute to measure new return paths"}


def load_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def layer_use(board):
    """Check the actual copper against explicit use_layer rules, in editor layer names."""
    from free_router.io_easyeda import DSN_LAYER

    result = {}
    for net, rule in board.source["spec"].get("net_rules", {}).items():
        if not isinstance(rule, dict) or not rule.get("layers"):
            continue
        permitted = {DSN_LAYER.get(k, k) for k in rule["layers"]}
        traces = [s for s in board.segs if s.net == net]
        layers = {s.layer for s in traces}
        result[net] = {"layers": sorted(layers), "permitted": sorted(permitted),
                       "lengthMm": mm(sum(s.length for s in traces)),
                       "vias": sum(v.net == net for v in board.vias), "outside": sorted(layers - permitted)}
    return result


def pair_copper(board):
    """Include branched nets skipped by the routing score. Sum *all* planar
    segments on each net. This does not measure end-to-end length or delay.
    """
    return [{"p": d["p"], "n": d["n"], "branched": d["multidrop"],
             "padsP": d["pads_p"], "padsN": d["pads_n"],
             "positiveMm": mm(d["len_p"]), "negativeMm": mm(d["len_n"]),
             "deltaMm": mm(d["skew"]), "budgetMm": d["max_skew_mm"]}
            for d in diffpair_analysis(board) if "skew" in d]


def worst_pair_copper(seeds):
    worst = {}
    for seed in seeds:
        for pair in seed.get("pairCopper", []):
            key = pair["p"], pair["n"]
            if key not in worst or pair["deltaMm"] > worst[key]["deltaMm"]:
                worst[key] = {**pair, "seed": seed["seed"]}
    return list(worst.values())


def pair_regressions(base, row):
    """Averaging can hide a single extreme detour. Compare worst per pair.
    Use a branch sum as a screening metric only for equal fan-out.
    """
    def index(r):
        return {(d["p"], d["n"]): d for d in r.get("worstPairCopper", [])}

    before, after = index(base), index(row)
    if before.keys() != after.keys():
        return ["differential pair coverage changed"]
    issues = []
    for key, prior in before.items():
        now = after[key]
        if (prior["padsP"], prior["padsN"]) != (now["padsP"], now["padsN"]):
            issues.append(f"{key[0]}/{key[1]} endpoint counts changed")
        elif (prior["padsP"] == prior["padsN"] and
              now["deltaMm"] > max(prior["deltaMm"], prior["budgetMm"])):
            issues.append(f"{key[0]}/{key[1]} worst planar length difference increased beyond budget "
                          f"({prior['deltaMm']:g} to {now['deltaMm']:g} mm, seed {now['seed']})")
    return issues


def trace_geometry(board, nets):
    """Local plot data, in editor mil. Include branches, layers and drill sizes."""
    result = {name: {"lengthMm": 0, "segments": [], "vias": []} for name in sorted(nets)}
    lengths = defaultdict(float)
    for s in board.segs:
        if s.net in result:
            lengths[s.net] += s.length
            result[s.net]["segments"].append([s.x1, s.y1, s.x2, s.y2, s.w, s.layer])
    for v in board.vias:
        if v.net in result:
            result[v.net]["vias"].append([v.x, v.y, v.d, v.drill])
    for name, length in lengths.items():
        result[name]["lengthMm"] = mm(length)
    return result


def missing_signal_copper(record):
    """Zero-length clocks and pairs can mean an incomplete SES or omitted protected wires.
    Never score absent data as a shorter path, even if the router reported success.
    """
    signals = set(record["clockCopper"])
    for pair in record["pairCopper"]:
        for side, count in (("p", "padsP"), ("n", "padsN")):
            if pair[count] >= 2:
                signals.add(pair[side])
    copper = {**record["clockCopper"], **record["pairTraces"]}

    def routed(net):
        return any(math.dist(s[:2], s[2:4]) > 0 for s in copper.get(net, {}).get("segments", ()))

    return sorted(net for net in signals if not routed(net))


def copper_summary(board, clocks):
    si = run_si(board)
    if not si["enabled"]:
        raise ValueError("No routed copper for SI review")
    clocks = {row["net"] for row in clocks}
    metrics = si["metrics"]
    return {"returns": return_summary(si["return_paths"]), "paths": si["return_paths"], "layerUse": layer_use(board),
            "pairCopper": pair_copper(board), "clockCopper": trace_geometry(board, clocks),
            "clockLengthMm": mm(sum(s.length for s in board.segs if s.net in clocks)),
            "clockVias": sum(v.net in clocks for v in board.vias),
            "splitCritical": metrics["si_split_crit"], "noRefCriticalMm": metrics["si_noref_crit_mm"],
            "slotCritical": metrics["si_slot_crit"], "planes": metrics["planes"],
            "totalVias": len(board.vias), "diffUnpairedVias": metrics["si_diff_unpaired_vias"],
            "diffLayerMm": metrics["si_diff_layer_mm"], "notes": si["notes"]}


def inspect_seed(folder, fixture, row, clocks, refs, offset, named):
    from placement_runner import check_pads, route_status

    record = {**row, **route_status(row, folder)}
    reasons = record["reasons"]
    try:
        dsn = folder / "route.dsn"
        if refs:
            record["checkedPads"] = check_pads(load_json(fixture / "board.json"), dsn.read_text(encoding="utf-8"),
                                               refs, offset, named)
        routed = load_board(str(fixture / "board.json"), str(folder / "route.ses"),
                            str(fixture / "floorplan.json"), str(dsn), str(fixture / "sch.json"))
        record.update(copper_summary(routed, clocks))
        pair_nets = {pair[side] for pair in record["pairCopper"] for side in ("p", "n")}
        record["pairTraces"] = trace_geometry(routed, pair_nets)
        missing = missing_signal_copper(record)
        if missing:
            reasons.append("missing clock or differential copper in SES: " + ", ".join(missing))
        wrong = [n for n, entry in record["layerUse"].items() if entry["outside"]]
        if wrong:
            reasons.append("routed outside requested layers: " + ", ".join(wrong))
    except (OSError, ValueError, KeyError, IndexError) as exc:
        reasons.append(str(exc))
    return {**record, "ok": not reasons, "reasons": reasons}


def summarize_seeds(seeds, expected):
    if sorted(s["seed"] for s in seeds) != list(range(1, expected + 1)) or not all(s["ok"] for s in seeds):
        return None

    def avg(fn):
        return round(sum(fn(row) for row in seeds) / len(seeds), 3)

    fields = ("score_route", "score", "total_mm", "totalVias", "clockLengthMm", "clockVias",
              "splitCritical", "noRefCriticalMm", "slotCritical", "diffLayerMm", "diffUnpairedVias")
    if not all(isinstance(s.get(k), (float, int)) and math.isfinite(s[k]) for s in seeds for k in fields):
        return None
    return {**{k: avg(lambda r: r[k]) for k in fields},
            "returnChecked": avg(lambda r: r["returns"]["checked"]),
            "returnMissing": avg(lambda r: r["returns"]["missing"]),
            "clockWorstMm": max(s["clockLengthMm"] for s in seeds),
            "clockWorstVias": max(s["clockVias"] for s in seeds),
            "returnWorst": max(r["returns"]["missing"] for r in seeds)}


def review_reasons(base, row, tie):
    before, after = base["mean"], row["mean"]
    if not before or not after:
        return ["base or candidate has missing or failed seeds"]
    issues = pair_regressions(base, row)
    for k in ("score_route", "score"):
        if after[k] > before[k] + tie:
            issues.append(f"{k} worsened beyond {tie:g} points")
    for k in ("returnMissing", "returnWorst", "clockVias", "splitCritical", "noRefCriticalMm",
              "slotCritical", "diffUnpairedVias", "clockLengthMm", "clockWorstMm", "clockWorstVias"):
        if after[k] > before[k]:
            issues.append(f"{k} increased")
    for k in ("decapsFar", "decapMaxMm", "decapExcessMm", "clockMaxMm", "clockExcessMm", "clockLoadMaxMm"):
        if row["frozenPins"][k] > base["frozenPins"][k]:
            issues.append(f"{k} increased")
    if not (after["returnMissing"] < before["returnMissing"] or
            any(row["frozenPins"][k] < base["frozenPins"][k] for k in ("clockMaxMm", "decapExcessMm"))):
        issues.append("no placement or return-path improvement")
    if row["constraintMil"] > base["constraintMil"] or row["illegal"] or row["preExisting"] > base["preExisting"]:
        issues.append("placement, clearance or accepted constraint regression")
    return issues


def quality_decision(doc, rows):
    """Keep routing-score gains visible, but only recommend a reviewed improvement."""
    from placement_runner import gate_decision

    failed = {row["id"] for row in rows if not row["mean"]}
    failed.update({r["id"] for r in doc["decision"]["rows"]} - {r["id"] for r in rows[1:]})
    decision = gate_decision(doc["decision"], failed, doc["candidates"])
    decision["routingWinner"] = decision["winner"]
    reasons = {row["id"]: row["reasons"] for row in rows[1:]}
    for result in decision["rows"]:
        if result["verdict"] == "better" and reasons.get(result["id"]):
            result.update(verdict="rejected", reasons=reasons[result["id"]])
    return gate_decision(decision, set(), doc["candidates"])


def verify_poses(board, moves):
    """Never export a move list different from the one that was routed."""
    refs = set()
    for m in moves:
        ref = m["ref"]
        c = board.comps.get(ref)
        if ref in refs or c is None:
            raise ValueError(f"Duplicate or unknown move for {ref}")
        refs.add(ref)
        error = math.remainder(c.rot - m["rot"], 360)
        if not (math.hypot(c.x - m["x"], c.y - m["y"]) <= 0.001 and abs(error) <= 0.001):
            raise ValueError(f"Move list disagrees with the routed placement of {ref}")
    return refs


def review(directory, doc=None):
    """Re-read prepared DSNs and final SES files for every routed seed, including the base."""
    from free_router.optimize import load_fixture, summary_md

    if doc is None:
        doc = load_json(directory / "optimize.json")
    expected = doc["meta"].get("seeds", doc["meta"].get("opts", {}).get("seeds"))
    if not isinstance(expected, int) or expected < 1:
        raise ValueError("Expected seed count unavailable")
    base = load_fixture(str(directory / "base"))
    caps, clocks = layout(base)
    owners = {r["cap"]: r["ic_pin"] for r in caps}
    rows = []
    for c in [doc["base"], *(item for item in doc["candidates"] if "routes" in item)]:
        label = c["id"]
        if not re.fullmatch(r"[\w.-]+", label) or label in (".", ".."):
            raise ValueError("Unexpected layout name in optimize.json")
        fixture = directory / "base" if c is doc["base"] else directory / "cands" / label
        board = load_fixture(str(fixture))
        refs = verify_poses(board, c["moves"])
        proof = load_json(fixture / "placement-check.json") if refs else {}
        if refs != set(proof.get("components", [])):
            raise ValueError(f"Missing placement check for {label}")
        frozen = layout(board, owners)
        if {v["cap"]: v["ic_pin"] for v in frozen[0]} != owners:
            raise ValueError(f"Changed supply-pin assignments for {label}")
        seeds = []
        for r in sorted(c["routes"], key=lambda e: e["seed"]):
            folder = directory / "routes" / label / f"s{int(r['seed'])}"
            seed = inspect_seed(folder, fixture, r, clocks, refs, base.source["dsn_to_board_offset"],
                                proof.get("mode") == "placement")
            if refs and seed.get("checkedPads") != proof.get("checkedPads"):
                seed["ok"] = False
                seed["reasons"].append("prepared DSN pad count differs from placement check")
            if c.get("retainedPairs"):
                changed = changed_nets(c["retainedPairs"], seed.get("pairTraces", {}))
                seed["retainedPairsMatch"] = not changed
                if changed:
                    seed["ok"] = False
                    seed["reasons"].append("retained copper changed in SES: " + ", ".join(changed))
            seeds.append(seed)
        rows.append({"id": label, "frozenPins": stats(*frozen), "reassigned": stats(*layout(board)),
                     "bodySpacing": body_spacing(board),
                     "retainedPairs": {k: v for k, v in c.get("retainedPairs", {}).items() if k != "segments"} or None,
                     "decoupling": frozen[0], "clocks": frozen[1], "placementCheck": proof,
                     "seeds": seeds, "mean": summarize_seeds(seeds, expected), "worstPairCopper": worst_pair_copper(seeds),
                     "repeatedReturns": repeated_returns(seeds), "returnByNet": return_by_net(seeds),
                     "illegal": c.get("illegal", {}), "constraintMil": c.get("constraint_mil", 0),
                     "preExisting": c.get("actual", {}).get("pre_existing", 0)})
    for row in rows[1:]:
        row["reasons"] = review_reasons(rows[0], row, doc["decision"]["tie"])
    # Also handle a previous run whose scorer selected one incomplete layout
    # over another. Keep the original optimize.json and its summary intact.
    decision = quality_decision(doc, rows)
    summary = summary_md(doc).replace("best_moves.json", "verified_moves.json").replace(
        "best_moves_small.json", "verified_moves_small.json")
    if not decision["winner"] and (decision["routingWinner"] or any(not r["mean"] for r in rows)):
        summary = re.sub(r"^\*\*结论[^\n]+", "**本次没有候选同时通过布线和质量复核。**", summary, count=1, flags=re.M)
    return {"expectedSeeds": expected, "rows": rows, "decision": decision, "summary": summary,
            "eligible": [r["id"] for r in rows[1:] if not r["reasons"]],
            "stage": "offline routed comparison; confirm DRC and connectivity in the editor before use"}


def feedback_source(directory):
    """Read the previous verified winner from its routes, not a copied move list."""
    doc = load_json(directory / "optimize.json")
    source = review(directory, doc)
    name = source["decision"]["winner"]
    if not name or source["expectedSeeds"] < 2:
        raise ValueError("Return feedback requires a verified winner over at least two seeds")
    row = next(r for r in source["rows"] if r["id"] == name)
    entry = next(c for c in doc["candidates"] if c["id"] == name)
    if any(not seed.get("artifactHashes") for c in (doc["base"], entry) for seed in c["routes"]):
        raise ValueError("Return feedback requires recorded routing artifact hashes")
    return entry["moves"], {"run": directory.name, "variant": name, "seeds": row["seeds"]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["plan", "review"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("--lock", nargs="*", default=[])
    parser.add_argument("--max-moves", type=int, default=24)
    initial = parser.add_mutually_exclusive_group()
    initial.add_argument("--start", type=Path)
    initial.add_argument("--return-feedback", type=Path)
    parser.add_argument("--balance-spacing", action="store_true")
    parser.add_argument("--repack-neighbors", action="store_true")
    parser.add_argument("--align-interfaces", action="store_true")
    parser.add_argument("--dsn", type=Path)
    args = parser.parse_args()
    d = args.directory
    if args.mode == "review":
        print(json.dumps(review(d), allow_nan=False, ensure_ascii=True))
        return
    work = d / "work"
    board = load_board(str(work / "board.json"), str(work / "tracks.json"), str(d / "floorplan.json"),
                       str(args.dsn or work / "analyze.dsn"), str(work / "sch.json"))
    if not board.routed or not board.segs:
        raise ValueError("A routed snapshot is required for a return-path baseline")
    if board.source["pad_geometry"].get("estimated"):
        raise ValueError("A DSN with pad geometry is required")
    start, feedback = (feedback_source(args.return_feedback) if args.return_feedback
                       else (load_json(args.start) if args.start else (), None))
    planner = Planner(board, args.lock, start)
    result = planner.plan(args.max_moves, args.balance_spacing, args.repack_neighbors, args.align_interfaces, feedback)
    print(json.dumps(result, allow_nan=False, ensure_ascii=True))


if __name__ == "__main__":
    main()
