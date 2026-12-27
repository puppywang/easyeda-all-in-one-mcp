"""Local, translation-only spacing refinement for proposed component poses."""
import math
from itertools import combinations

import numpy as np
from free_router.placement import with_moves


def obstacles(a, b):
    return a.side == b.side or any(p.through for p in a.pads + b.pads)


def gap(a, b, dx=0, dy=0):
    l, d, r, u = a.bbox
    x, y, z, w = b.bbox
    return np.maximum(np.maximum(l + dx - z, x - r - dx), np.maximum(d + dy - w, y - u - dy))


def body_spacing(board):
    """The SA placer's desired body spacing is a soft goal, separate from DRC."""
    target = float(board.source["spec"].get("clearance", 8))
    gaps = [float(gap(a, b)) for a, b in combinations(board.comps.values(), 2) if obstacles(a, b)]
    return {"targetMil": target, "minimumMil": round(min(gaps), 3) if gaps else None,
            "shortPairs": sum(g < target - 1e-6 for g in gaps),
            "shortfallMil": round(sum(max(0.0, target - g) for g in gaps), 2)}


def electrical_limits(board, caps, clocks):
    # Build pad-to-pad bounds at the candidate, where the original excess
    # may already be fixed. Moving an IC also changes the target pad.
    def pin(ref, net):
        return next(p.key for p in board.comps[ref].pads if p.net == net)

    for r in caps:
        yield pin(r["cap"], r["net"]), r["ic_pin"], max(r["dist"], r["limit"])
    for r in clocks:
        key = pin(r["xtal"], r["net"])
        yield key, r["ic_pin"], r["dist"] + 12
        for load, dist in r["load_caps"]:
            yield key, pin(load, r["net"]), max(dist, 150)


def spread(board, refs, caps, clocks, safe):
    """Reduce shortfalls using deterministic small steps, no extra parts or rotations."""
    target = float(board.source["spec"].get("clearance", 8))
    if not math.isfinite(target) or target <= 8:
        return board
    bounds = list(electrical_limits(board, caps, clocks))
    axis = np.arange(-24, 25, 1)
    dx, dy = (v.ravel() for v in np.meshgrid(axis, axis))
    work = board
    for iteration in range(4):
        changed = False
        for ref in refs if iteration % 2 == 0 else reversed(refs):
            c, old = work.comps[ref], board.comps[ref]
            nearby = [b for b in work.comps.values() if b.ref != ref and obstacles(c, b)
                      and gap(c, b) < target + 25]
            if all(gap(c, b) >= target - 1e-6 for b in nearby):
                continue
            # Prefer small displacements. Score all nearby pairs together so
            # pushing a component away from one neighbour cannot hide another.
            score = 0.04 * np.hypot(c.x + dx - old.x, c.y + dy - old.y)
            for b in nearby:
                distance = gap(c, b, dx, dy)
                short = np.maximum(target - distance, 0)
                score += short + 2 * (short > 1e-6)
                score[distance < 8] = np.inf
            for ka, kb, limit in bounds:
                a, b = work.pad(ka), work.pad(kb)
                sign = int(a.comp == ref) - int(b.comp == ref)
                if sign:
                    score[np.hypot(a.x - b.x + sign * dx, a.y - b.y + sign * dy) > limit + 1e-6] = np.inf
            initial = score[len(score) // 2]
            for i in np.argsort(score, kind="stable")[:12]:
                if not math.isfinite(score[i]) or score[i] >= initial - 1e-6:
                    break
                pose = dict(ref=ref, x=round(c.x + float(dx[i]), 4), y=round(c.y + float(dy[i]), 4))
                after = with_moves(work, [pose])
                if safe(after, [ref]):
                    work = after
                    changed = True
                    break
        if not changed:
            break
    return work


def push_row(board, origin, axis, direction, width, movable, spacing):
    """Open a side channel by sliding a short row in a single direction.

    Propagate only the clearance displaced by this step. A fixed terminal
    or a hard obstruction leaves the whole row in its original position.
    """
    start = origin.bbox[axis + (2 if direction > 0 else 0)] * direction
    parts = []
    for c in board.comps.values():
        if c is origin or not obstacles(origin, c):
            continue
        lo, hi = sorted((c.bbox[axis] * direction, c.bbox[axis+2] * direction))
        if lo >= start:
            parts.append((lo, c.ref, hi, c))
    shifts, frontier = [], [(origin, start + width)]
    for lo, ref, hi, c in sorted(parts):
        required = 0
        for other, edge in frontier:
            if edge <= lo or (other is origin and ref not in movable):
                # Existing fixed neighbors bound the usable channel but need
                # not prevent clearing a separate stretch of this side.
                continue
            across = max(c.bbox[1-axis] - other.bbox[3-axis], other.bbox[1-axis] - c.bbox[3-axis])
            if across < spacing - 1e-6:
                required = max(required, edge - lo)
        if required < 1e-6:
            continue
        if ref not in movable or required > 32 or len(shifts) >= 8:
            return board
        delta = math.ceil(required * 10) / 10
        shifts.append(dict(ref=ref, x=round(c.x + (direction * delta if axis == 0 else 0), 4),
                           y=round(c.y + (direction * delta if axis == 1 else 0), 4)))
        frontier.append((c, hi + delta + spacing))
    return with_moves(board, shifts) if shifts else board


def clock_channels(board, refs, caps, clocks, safe):
    """Leave room beside a crystal for the far pad to escape past the near pad."""
    spec = board.source["spec"]
    spacing = max(8, float(spec.get("clearance", 8)))
    rules = spec.get("net_rules") or {}
    loads = {r for clock in clocks for r, _ in clock["load_caps"]}
    movable = {r for r in refs if r.upper().startswith(("R", "C")) and r not in loads
               and board.comps[r].is_two_pin}
    bounds = list(electrical_limits(board, caps, clocks))
    work = board
    for name in sorted({row["xtal"] for row in clocks}):
        rows = [row for row in clocks if row["xtal"] == name]
        if len(rows) != 2:
            continue
        a, b = (work.pad(r["ic_pin"]) for r in rows)
        osc = work.comps[name]
        if a.comp != b.comp or osc.side != work.comps[a.comp].side:
            continue
        axis = 0 if abs(a.x-b.x) > abs(a.y-b.y) else 1
        for row in rows:
            target = work.pad(row["ic_pin"])
            pin = next(p for p in osc.pads if p.net == row["net"])
            offset = pin.x - osc.x if axis == 0 else pin.y - osc.y
            if abs(offset) < 0.1:
                continue
            # Count a second track when another pad lies between this pad and
            # the MCU pin row. Use the requested track and spacing in mil.
            def across(p):
                return p.y if axis == 0 else p.x

            near, far = sorted((across(pin), across(target)))
            obstructed = any(near < across(p) < far and
                             abs((p.x - pin.x) if axis == 0 else (p.y - pin.y)) < 1 for p in osc.pads)
            rule = {**(rules.get("default") or {}), **(rules.get(row["net"]) or {})}
            tracks = 2 if obstructed else 1
            width = tracks * float(rule.get("width", 0)) + (tracks+1) * float(rule.get("clearance", 0))
            trial = push_row(work, osc, axis, 1 if offset > 0 else -1, max(spacing, width), movable, spacing)
            if trial is work or not safe(trial, refs):
                continue
            if any(math.hypot(trial.pad(a).x-trial.pad(b).x, trial.pad(a).y-trial.pad(b).y) > limit + 1e-6
                   for a, b, limit in bounds):
                continue
            if body_spacing(trial)["shortfallMil"] <= body_spacing(work)["shortfallMil"]:
                work = trial
    return work
