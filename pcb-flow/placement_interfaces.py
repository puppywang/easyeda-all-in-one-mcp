"""Place a recognized connector protection array and matched series resistors.
No board-specific identifiers, coordinates or pin numbers are assumed.
"""
import math
import re
from itertools import islice
from types import SimpleNamespace

from free_router.placement import rect_overlap, transformed, with_moves
from free_router.semantic import detect_diff_pairs, gnd_nets, power_nets, series_parts
from placement_clusters import box_distance, capacitor_sites, clear, pack, return_passives
from placement_sites import distance, pad, pose, radial_pose, sites
from placement_spacing import gap, obstacles


def midpoint(pads):
    return SimpleNamespace(x=sum(p.x for p in pads) / len(pads), y=sum(p.y for p in pads) / len(pads))


def path_offset(point, start, end):
    """Distance from a protection pair to the port-to-resistor segment."""
    dx, dy = end.x-start.x, end.y-start.y
    length2 = dx*dx + dy*dy
    if length2 < 1e-8:
        return distance(point, start)
    t = max(0, min(1, ((point.x-start.x)*dx+(point.y-start.y)*dy)/length2))
    return math.hypot(point.x-start.x-t*dx, point.y-start.y-t*dy)


def protected_pairs(board):
    nets = board.nets()
    pairs = detect_diff_pairs(board)
    for pair in pairs:
        names = pair["p"], pair["n"]
        shared = set.intersection(*({p.comp for p in nets[n]} for n in names))
        ports = [r for r in shared if board.comps[r].is_connector]
        clamps = [r for r in shared if re.search(r"ESD|TVS|USBLC", board.comps[r].value or "", re.I)]
        if len(ports) != 1 or len(clamps) != 1 or ports == clamps:
            continue
        # The generic series detector includes two-pin ports. These are
        # endpoints already accounted for, not series resistors.
        links = [[x for x in series_parts(board, n) if x[0].ref not in shared] for n in names]
        if any(len(link) != 1 or not re.fullmatch(r"R\d+", link[0][0].ref, re.I) for link in links):
            continue
        resistors = [link[0][0] for link in links]
        inner = [link[0][2].net for link in links]
        if len(set(inner)) != 2 or inner[0] in names or inner[1] in names:
            continue
        if not any((dp["p"], dp["n"]) == tuple(inner) for dp in pairs):
            continue
        if any(len(nets[n]) != 2 for n in inner):
            continue
        pins = [[p for p in nets[n] if board.comps[p.comp].is_ic] for n in inner]
        if any(len(pp) != 1 for pp in pins) or pins[0][0].comp != pins[1][0].comp:
            continue
        port, clamp = board.comps[ports[0]], board.comps[clamps[0]]
        if set(shared) != {port.ref, clamp.ref} or any(sum(p.net == n for p in clamp.pads) != 1 for n in names):
            continue
        if len({c.side for c in [port, clamp, board.comps[pins[0][0].comp], *resistors]}) > 1:
            continue
        if {p.comp for n in names for p in nets[n]} != {port.ref, clamp.ref, *(r.ref for r in resistors)}:
            continue
        yield port, clamp, names, resistors, [pp[0] for pp in pins]


def series_sites(board, resistors, pins, spacing, omit=(), strict=False):
    ic = board.comps[pins[0].comp]
    a, b = pins
    mid = midpoint(pins)
    if abs(a.y-b.y) < 0.1 and abs(a.x-b.x) > 0.1:
        nx, ny, tx, ty = 0, math.copysign(1, mid.y-ic.y), math.copysign(1, b.x-a.x), 0
    elif abs(a.x-b.x) < 0.1 and abs(a.y-b.y) > 0.1:
        nx, ny, tx, ty = math.copysign(1, mid.x-ic.x), 0, 0, math.copysign(1, b.y-a.y)
    else:
        return None
    shapes = [radial_pose(c, p.net, nx, ny) for c, p in zip(resistors, pins)]
    if not all(shapes):
        return None
    refs = {c.ref for c in resistors} | set(omit)
    half = max(max(abs(c.bbox[i]) for i in ((0, 2) if tx else (1, 3))) for c in shapes)
    depth = max(max(abs(c.bbox[i]) for i in ((0, 2) if nx else (1, 3))) for c in shapes)
    edge = max((x-mid.x)*nx + (y-mid.y)*ny for x,y in (ic.bbox[:2], ic.bbox[2:]))
    other = [c for c in board.comps.values() if c.ref not in refs and obstacles(shapes[0], c)]
    for limit in ((spacing,) if strict else dict.fromkeys((spacing, 8))):
        pitch = 2 * half + limit + 0.05
        for step in range(0, 260, 5):
            d = edge + depth + limit + step + 0.05
            for shift in [0] + [v for i in range(5, 91, 5) for v in (i, -i)]:
                poses = [transformed(c, mid.x+nx*d+tx*(shift+s*pitch/2), mid.y+ny*d+ty*(shift+s*pitch/2))
                         for c, s in zip(shapes, (-1, 1))]
                if all(clear(board, c, refs) and all(gap(c, q) >= limit for q in other) for c in poses):
                    yield poses


def place_series(board, resistors, pins, spacing):
    return next(series_sites(board, resistors, pins, spacing), None)


def clear_series(board, caps, refs, locked, safe, budget):
    """Look for a shorter matched series pair beside its IC. Only rearrange
    nearby bypass parts serving that same IC, with hard pin and gap bounds.
    This is an optional further candidate. The unmodified pair is retained.
    """
    spacing = max(8, float(board.source["spec"].get("clearance", 8)))
    for _, _, _, resistors, pins in islice(protected_pairs(board), 4):
        series = {r.ref for r in resistors}
        if not series.issubset(refs) or locked.intersection(series):
            continue
        center = midpoint(pins)
        group = {}
        for cap in caps:
            ref = cap["cap"]
            if ref in locked or cap["bulk"] or not board.comps[ref].is_two_pin:
                continue
            pin = board.pad(cap["ic_pin"])
            if (pin.comp == pins[0].comp and distance(pin, center) <= 240
                    and board.comps[ref].side == resistors[0].side):
                group[ref] = (cap["net"], pin, min(cap["limit"], cap["dist"] + 20))
        if not 1 <= len(group) <= 5:
            continue
        omit = series | group.keys()
        fixed = [c for c in board.comps.values() if c.ref not in omit and obstacles(c, resistors[0])]
        options = {}
        for ref, spec in group.items():
            choices = capacitor_sites(board, ref, spec, omit, limit=240, clearance=spacing)
            part = board.comps[ref]
            valid = [c for c in choices if distance(c, part) <= 120 and
                     not any(rect_overlap(c.bbox, o.bbox, spacing) for o in fixed)]
            net, target, _ = spec
            options[ref] = sorted(valid, key=lambda c: distance(pad(c, net), target) + 0.2 * distance(c, part))
        if not all(options.values()):
            continue
        positions = series_sites(board, resistors, pins, spacing, omit, strict=True)
        for pair in islice(positions, 48):
            if any(distance(pad(r, p.net), p) >= distance(pad(old, p.net), p) - 1
                   for r, old, p in zip(pair, resistors, pins)):
                continue
            domains = {ref: [c for c in choices if not any(rect_overlap(c.bbox, r.bbox, spacing) for r in pair)]
                       for ref, choices in options.items()}
            chosen = pack(domains, node_limit=128, minimum=spacing)
            if not chosen:
                continue
            moves = [pose(c) for c in [*pair, *chosen.values()] if pose(c) != pose(board.comps[c.ref])]
            changed = set(refs) | {m["ref"] for m in moves}
            if len(changed) <= budget:
                trial = with_moves(board, moves)
                if safe(trial, changed):
                    return trial
    return board


def attach(board, link, locked, guarded, inline=False):
    port, clamp, names, resistors, pins = link
    if locked.intersection([clamp.ref, *(r.ref for r in resistors)]):
        return None
    spacing = max(8, float(board.source["spec"].get("clearance", 8)))
    targets = {n: midpoint([p for p in port.pads if p.net == n]) for n in names}
    ground, power = gnd_nets(board), power_nets(board)
    auxiliary = {p.net for p in clamp.pads if p.net} & {p.net for p in port.pads}
    auxiliary -= ground | power | set(names)
    shunts = {}
    for net in sorted(auxiliary):
        others = [c for c in board.comps.values() if c.is_two_pin and re.fullmatch(r"R\d+", c.ref, re.I)
                  and net in {p.net for p in c.pads} and any(p.net in ground for p in c.pads)]
        if len(others) == 1 and others[0].ref not in locked and others[0].ref not in guarded:
            shunts[others[0].ref] = net
    passives = {c.ref for c in board.comps.values() if c.ref not in locked and c.ref not in guarded
                and re.fullmatch(r"[RC]\d+", c.ref, re.I) and c.is_two_pin
                and box_distance(c, port.bbox) <= 200} - set(shunts)
    movable = passives | set(shunts)
    p, n = names
    start = midpoint(list(targets.values()))
    if inline:
        if distance(targets[p], targets[n]) < 1e-6:
            return None
        series = place_series(board, resistors, pins, spacing)
        if not series:
            return None
        end = midpoint([pad(c, name) for c, name in zip(series, names)])
    locs = sites(board, clamp, targets[p], p, count=200, radius=340, within=300,
                 omit=movable, clearance=spacing)
    static = [c for c in board.comps.values() if c.ref not in movable and c.ref != clamp.ref and obstacles(clamp, c)
              and box_distance(targets[p], c.bbox) < 500]

    def cost(c):
        a, b = pad(c, p), pad(c, n)
        dx, dy = targets[p].x - targets[n].x, targets[p].y - targets[n].y
        order = (a.x-b.x)*dx + (a.y-b.y)*dy
        # Require the same direction in the inline variant (cosine >= 0.95).
        # The nearest-placement variant may use a perpendicular pin row.
        if order < -1e-6 or (inline and order < 0.95 * distance(a, b) * math.hypot(dx, dy)):
            return math.inf
        lengths = distance(a, targets[p]), distance(b, targets[n])
        alignment = 3 * path_offset(midpoint((a, b)), start, end) if inline else 0
        return (max(lengths) + abs(lengths[0] - lengths[1]) + alignment
                + 5 * sum(max(0, spacing-float(gap(c, q))) for q in static))

    if not locs:
        return None
    best = min(locs, key=cost)
    if (not math.isfinite(cost(best)) or cost(best) >= cost(clamp) or
            any(distance(pad(best, n), targets[n]) >= distance(pad(clamp, n), targets[n]) for n in names)):
        return None
    trial = with_moves(board, [pose(best)])
    for ref, net in shunts.items():
        c = trial.comps[ref]
        anchor = midpoint([p for p in port.pads if p.net == net])
        if inline:
            # Keep the flank shunts outside the signal pair's escape path.
            if abs(best.x-port.x) > abs(best.y-port.y):
                anchor.y = (max(anchor.y, best.bbox[3]+spacing) if anchor.y > start.y
                            else min(anchor.y, best.bbox[1]-spacing))
            else:
                anchor.x = (max(anchor.x, best.bbox[2]+spacing) if anchor.x > start.x
                            else min(anchor.x, best.bbox[0]-spacing))
        options = sites(trial, c, anchor, net, count=1, omit=movable, radius=300, clearance=spacing)
        if not options:
            return None
        trial = with_moves(trial, [pose(options[0])])
        movable.remove(ref)
    trial, unresolved = return_passives(trial, passives, spacing)
    if not trial or unresolved:
        return None
    pair = place_series(trial, resistors, pins, spacing)
    if not pair or any(distance(pad(c, pin.net), pin) > distance(pad(old, pin.net), pin)
                       for pin, c, old in zip(pins, pair, resistors)):
        return None
    return with_moves(trial, [pose(c) for c in pair])


def align_interfaces(board, locked, guarded, inline=False):
    trial = board
    moved = set()
    for link in protected_pairs(board):
        _, clamp, _, resistors, _ = link
        group = {clamp.ref, *(c.ref for c in resistors)}
        if moved.intersection(group):
            continue
        alternative = attach(trial, link, locked | moved, guarded, inline)
        if alternative:
            moved.update(r for r, c in alternative.comps.items() if pose(c) != pose(trial.comps[r]))
            trial = alternative
        if len(moved) >= 24:
            break
    return trial if moved else None
