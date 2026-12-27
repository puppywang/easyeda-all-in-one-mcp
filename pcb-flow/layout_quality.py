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

import numpy as np

from free_router import constraints
from free_router.analyze import DEFAULTS
from free_router.io_easyeda import load_board
from free_router.optimize import guard_index, guard_violations, guards, locked_parts
from free_router.placement import legal, rect_overlap, transformed, with_moves
from free_router.semantic import crystal_analysis, decap_analysis, diffpair_analysis
from free_router.si import run_si
from placement_spacing import body_spacing, obstacles, spread


def mm(mil):
    return round(mil * 0.0254, 3)


def pose(c):
    return dict(ref=c.ref, x=round(c.x, 4), y=round(c.y, 4), rot=round(c.rot % 360, 4) % 360)


def distance(a, b):
    return math.hypot(a.x - b.x, a.y - b.y)


def pad(c, net):
    return next(p for p in c.pads if p.net == net)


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


def serves(comp, path):
    return (path["need"] == "cap" and comp.is_two_pin and
            set(path["plane_nets"]) == {p.net for p in comp.pads})


def covers(comp, path):
    return serves(comp, path) and any(math.hypot(p.x - path["at"][0], p.y - path["at"][1])
                                      <= path["limit_mil"] for p in comp.pads)


def projected(board, paths):
    # Via-only requests cannot be solved by moving a capacitor.
    caps = [c for c in board.comps.values() if c.is_two_pin and
            (c.ref.upper().startswith("C") or "CAP" in c.fp.upper())]
    return sum(not any(covers(c, p) for c in caps) if p["need"] == "cap" else p["missing"] for p in paths)


def keepout_boxes(board, comp):
    for k in board.source.get("keepouts", ()):
        if k["layer"] not in (comp.side, "signal", "all", None):
            continue
        if not k.get("points"):
            raise ValueError("Missing keepout boundary")
        xs, ys = zip(*k["points"])
        r = k.get("radius") or 0
        yield min(xs) - r, min(ys) - r, max(xs) + r, max(ys) + r


def fits(board, comp):
    if not legal(board, comp)[0] or any(rect_overlap(comp.bbox, b, 8) for b in keepout_boxes(board, comp)):
        return False
    return not any(other.side != comp.side and obstacles(comp, other) and rect_overlap(comp.bbox, other.bbox, 8)
                   for other in board.comps.values())


def aligned(p1, p2, t1, t2):
    """Keep oscillator pads in the same order as the two MCU pins."""
    return (p2.x - p1.x) * (t2.x - t1.x) + (p2.y - p1.y) * (t2.y - t1.y) >= 0


def site_axis(target, low, high, axis, obstacles, step, radius=280):
    """Also sample the legal sides of narrow gaps between footprint boxes.

    Round outwards to 0.1 mil so that a saved pose still meets the 8 mil
    body margin when the normal grid falls on either side of a corridor.
    """
    positions = set(range(round(target / step) * step - radius, round(target / step) * step + radius + 1, step))
    for box in obstacles:
        lo = math.floor((box[axis] - high - 8) * 10) / 10
        hi = math.ceil((box[axis + 2] - low + 8) * 10) / 10
        positions.update(v for v in (lo, hi) if abs(v - target) <= radius)
    return np.array(sorted(positions))


def sites(board, comp, target, net, paths=(), count=1, omit=(), clock_targets=(), step=5, radius=280):
    """Search legal 90-degree poses by pad distance, with optional return coverage.

    Filter the complete footprint bbox before materializing a few best poses.
    Keep the same side, avoid through parts, and respect the floorplan edge.
    """
    obstacles = [c.bbox for c in board.comps.values() if c.ref != comp.ref and c.ref not in omit
                 and (c.side == comp.side or any(p.through for p in c.pads))]
    obstacles.extend(keepout_boxes(board, comp))
    edge = board.source["spec"].get("edge_margin", 40)
    left, bottom, right, top = board.outline
    best = []
    for rotation in range(0, 360, 90):
        shape = transformed(comp, 0, 0, (comp.rot + rotation) % 360)
        pin = pad(shape, net)
        if any(not aligned(pin, pad(shape, n), target, t) for n, t in clock_targets):
            continue
        x0, y0, x1, y1 = shape.bbox
        xx, yy = np.meshgrid(site_axis(target.x, x0, x1, 0, obstacles, step, radius),
                             site_axis(target.y, y0, y1, 1, obstacles, step, radius))
        x, y = xx.ravel(), yy.ravel()
        l, b, r, t = x + x0, y + y0, x + x1, y + y1
        ok = (l >= left + edge) & (r <= right - edge) & (b >= bottom + edge) & (t <= top - edge)
        xmin, xmax, ymin, ymax = l.min(), r.max(), b.min(), t.max()
        for a, u, z, v in obstacles:
            if z + 8 < xmin or a - 8 > xmax or v + 8 < ymin or u - 8 > ymax:
                continue
            ok &= (l >= z + 8) | (r <= a - 8) | (b >= v + 8) | (t <= u - 8)
        if not ok.any():
            continue
        sx, sy = x[ok], y[ok]
        scores = np.hypot(sx + pin.x - target.x, sy + pin.y - target.y)
        for n, t in clock_targets:
            p = pad(shape, n)
            scores = np.maximum(scores, np.hypot(sx + p.x - t.x, sy + p.y - t.y))
        # A return-aware search may trade a little distance within the limit.
        # Never count this projection as routed evidence.
        for q in paths:
            if serves(shape, q):
                vx, vy = q["at"]
                hit = np.minimum.reduce([np.hypot(sx + p.x - vx, sy + p.y - vy) for p in shape.pads])
                scores -= 24 * (hit <= q["limit_mil"])
        for i in np.argsort(scores, kind="stable")[:count]:
            best.append((float(scores[i]), float(sx[i]), float(sy[i]), shape.rot))
    return [transformed(comp, x, y, rot) for _, x, y, rot in sorted(best)[:count]]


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

    def plan(self, max_moves, balance_spacing=False):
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
        return {"baseline": stats(self.caps, self.clocks), "returnPaths": return_summary(self.paths),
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


def copper_summary(board, clocks):
    si = run_si(board)
    if not si["enabled"]:
        raise ValueError("No routed copper for SI review")
    clocks = {row["net"] for row in clocks}
    metrics = si["metrics"]
    return {"returns": return_summary(si["return_paths"]), "paths": si["return_paths"], "layerUse": layer_use(board),
            "pairCopper": pair_copper(board),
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
              "slotCritical", "diffUnpairedVias", "clockLengthMm"):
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


def review(directory):
    """Re-read prepared DSNs and final SES files for every routed seed, including the base."""
    from free_router.optimize import load_fixture, summary_md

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
            seeds.append(seed)
        rows.append({"id": label, "frozenPins": stats(*frozen), "reassigned": stats(*layout(board)),
                     "bodySpacing": body_spacing(board),
                     "decoupling": frozen[0], "clocks": frozen[1], "placementCheck": proof,
                     "seeds": seeds, "mean": summarize_seeds(seeds, expected), "worstPairCopper": worst_pair_copper(seeds),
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["plan", "review"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("--lock", nargs="*", default=[])
    parser.add_argument("--max-moves", type=int, default=24)
    parser.add_argument("--start", type=Path)
    parser.add_argument("--balance-spacing", action="store_true")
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
    planner = Planner(board, args.lock, load_json(args.start) if args.start else ())
    result = planner.plan(args.max_moves, args.balance_spacing)
    print(json.dumps(result, allow_nan=False, ensure_ascii=True))


if __name__ == "__main__":
    main()
