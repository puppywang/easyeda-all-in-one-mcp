"""Try small bypass shifts at return-path gaps seen across routed seeds.

These sites belong to the previous routes. The projection can guide the next
experiment, but a new SES is needed to judge the change.
"""
from collections import defaultdict
import math
import re

from free_router.placement import transformed, with_moves
from placement_sites import covers, distance, pad, pose, serves
from placement_spacing import body_spacing, push_row


def coverage_gap(part, path):
    if not serves(part, path):
        return math.inf
    x, y = path["at"]
    return min(math.hypot(p.x - x, p.y - y) for p in part.pads) - path["limit_mil"]


def adjust_returns(board, caps, seeds, refs, locked, guarded, safe, budget, repack):
    """Move the nearest appropriate part only if the same need recurs.
    Keep all previously covered samples and allow at most one short push
    per resistor. Never substitute a capacitor for a stitching via.
    """
    targets = defaultdict(list)
    spacing = max(8, float(board.source["spec"].get("clearance", 8)))
    supply = {c["cap"]: c for c in caps if c["cap"] not in locked}
    for seed in seeds:
        for p in seed["paths"]:
            ref = p.get("cap")
            if p["need"] == "cap" and ref in supply:
                targets[ref].append((seed["seed"], p))
    resistors = {r for r, c in board.comps.items() if repack and c.is_two_pin and re.fullmatch(r"R\d+", r, re.I)
                 and r not in locked and r not in guarded}
    work = board
    moved = set(refs)
    result = []
    ranking = sorted(targets, key=lambda r: (-sum(p["missing"] for _, p in targets[r]), r))
    for ref in ranking[:8]:
        part = work.comps[ref]
        if not part.is_two_pin:
            continue
        target = supply[ref]
        pin = work.pad(target["ic_pin"])
        limit = min(target["limit"], target["dist"] + 20)
        missing = [(s, p) for s, p in targets[ref] if p["missing"] and 0 < coverage_gap(part, p) <= 32]
        if len({s for s, _ in missing}) < 2:
            continue
        keep = [p for _, p in targets[ref] if not p["missing"]]
        candidates = []
        for axis in (0, 1):
            for delta in range(-32, 33, 2):
                if not delta:
                    continue
                part2 = transformed(part, part.x + (delta if axis == 0 else 0), part.y + (delta if axis else 0))
                if distance(pad(part2, target["net"]), pin) > limit or not all(covers(part2, p) for p in keep):
                    continue
                gains = [(s, coverage_gap(part2, p)) for s, p in missing]
                covered = sorted({s for s, gap in gains if gap <= 0})
                if len(covered) < 2:
                    continue
                hits = sum(gap <= 0 for _, gap in gains)
                margin = sum(gap <= -5 for _, gap in gains)
                candidates.append(((-len(covered), -hits, -margin, abs(delta)), part2, axis, delta, covered))
        before = body_spacing(work)
        for score, part2, axis, delta, covered in sorted(candidates, key=lambda r: r[0]):
            trial = push_row(work, part, axis, 1 if delta > 0 else -1, spacing + abs(delta), resistors, spacing)
            trial = with_moves(trial, [pose(part2)])
            changed = {r for r in trial.comps if pose(trial.comps[r]) != pose(work.comps[r])}
            if len(moved | changed) > budget or not safe(trial, moved | changed):
                continue
            after = body_spacing(trial)
            if after["shortPairs"] > before["shortPairs"] or after["shortfallMil"] > before["shortfallMil"]:
                continue
            work = trial
            moved.update(changed)
            resistors.difference_update(changed)
            result.append({"cap": ref, "axis": "xy"[axis], "deltaMil": delta, "neighbors": sorted(changed - {ref}),
                           "seeds": covered, "projectedCovered": -score[1]})
            break
    return work, result
