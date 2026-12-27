"""Placement geometry, pad targets and bounded site searches in editor mil."""
import math

import numpy as np
from free_router.placement import legal, rect_overlap, transformed
from placement_spacing import obstacles


def pose(c):
    return dict(ref=c.ref, x=round(c.x, 4), y=round(c.y, 4), rot=round(c.rot % 360, 4) % 360)


def distance(a, b):
    return math.hypot(a.x - b.x, a.y - b.y)


def pad(c, net):
    return next(p for p in c.pads if p.net == net)


def radial_pose(part, net, dx, dy):
    # Place the die-side pad closest to the IC and the connector pad outside.
    for turn in (0, 90, 180, 270):
        c = transformed(part, 0, 0, (part.rot + turn) % 360)
        a, b = pad(c, net), next(p for p in c.pads if p.net != net)
        if abs((b.x-a.x)*dy - (b.y-a.y)*dx) < 1e-5 and (b.x-a.x)*dx + (b.y-a.y)*dy > 0:
            return c
    return None


def serves(comp, path):
    return (path["need"] == "cap" and comp.is_two_pin and
            set(path["plane_nets"]) == {p.net for p in comp.pads})


def covers(comp, path):
    return serves(comp, path) and any(math.hypot(p.x - path["at"][0], p.y - path["at"][1])
                                      <= path["limit_mil"] for p in comp.pads)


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


def site_axis(target, low, high, axis, obstacles, step, radius=280, clearance=8):
    """Also sample the legal sides of narrow gaps between footprint boxes.

    Round outwards to 0.1 mil so that a saved pose still meets the 8 mil
    body margin when the normal grid falls on either side of a corridor.
    """
    positions = set(range(round(target / step) * step - radius, round(target / step) * step + radius + 1, step))
    for box in obstacles:
        for gap in {8, clearance}:
            lo = math.floor((box[axis] - high - gap) * 10) / 10
            hi = math.ceil((box[axis + 2] - low + gap) * 10) / 10
            positions.update(v for v in (lo, hi) if abs(v - target) <= radius)
    return np.array(sorted(positions))


def sites(board, comp, target, net, paths=(), count=1, omit=(), clock_targets=(), step=5, radius=280,
          within=None, clearance=8):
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
        xx, yy = np.meshgrid(site_axis(target.x, x0, x1, 0, obstacles, step, radius, clearance),
                             site_axis(target.y, y0, y1, 1, obstacles, step, radius, clearance))
        x, y = xx.ravel(), yy.ravel()
        l, b, r, t = x + x0, y + y0, x + x1, y + y1
        ok = (l >= left + edge) & (r <= right - edge) & (b >= bottom + edge) & (t <= top - edge)
        xmin, xmax, ymin, ymax = l.min(), r.max(), b.min(), t.max()
        cost = np.zeros_like(x, dtype=float) if clearance > 8 else None
        for a, u, z, v in obstacles:
            if z + clearance < xmin or a - clearance > xmax or v + clearance < ymin or u - clearance > ymax:
                continue
            ok &= (l >= z + 8) | (r <= a - 8) | (b >= v + 8) | (t <= u - 8)
            if cost is not None:
                gap = np.maximum(np.maximum(l - z, a - r), np.maximum(b - v, u - t))
                cost += 4 * np.maximum(0, clearance - gap)
        if not ok.any():
            continue
        sx, sy = x[ok], y[ok]
        scores = np.hypot(sx + pin.x - target.x, sy + pin.y - target.y)
        for n, t in clock_targets:
            p = pad(shape, n)
            scores = np.maximum(scores, np.hypot(sx + p.x - t.x, sy + p.y - t.y))
        physical = scores.copy() if within is not None else None
        if cost is not None:
            scores += cost[ok]
            if clock_targets:
                # Align the pad-pair midpoint along the IC pin row. Minimizing
                # just the longer diagonal can crowd adjacent supply pins.
                other_net, other_target = clock_targets[0]
                other = pad(shape, other_net)
                dx, dy = other_target.x - target.x, other_target.y - target.y
                length = math.hypot(dx, dy)
                if length:
                    ex = sx + (pin.x + other.x - target.x - other_target.x) / 2
                    ey = sy + (pin.y + other.y - target.y - other_target.y) / 2
                    scores += np.abs(dx*ex + dy*ey) / length
        # A return-aware search may trade a little distance within the limit.
        # Never count this projection as routed evidence.
        for q in paths:
            if serves(shape, q):
                vx, vy = q["at"]
                hit = np.minimum.reduce([np.hypot(sx + p.x - vx, sy + p.y - vy) for p in shape.pads])
                scores -= 24 * (hit <= q["limit_mil"])
        order = np.argsort(scores, kind="stable")
        if within is not None:
            order = order[physical[order] <= within + 1e-6]
            if len(order) > count:
                # A cluster needs usable poses all around the target. Sampling
                # only the closest corner can discard the only legal far side.
                centers = np.column_stack((sx[order], sy[order]))
                _, first = np.unique(np.floor(centers / step), axis=0, return_index=True)
                order = order[np.sort(first)]
                if len(order) > count:
                    order = order[np.linspace(0, len(order)-1, count, dtype=int)]
        for i in order[:count]:
            best.append((float(scores[i]), float(sx[i]), float(sy[i]), shape.rot))
    chosen = sorted(best) if within is not None else sorted(best)[:count]
    return [transformed(comp, x, y, rot) for _, x, y, rot in chosen]
