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
