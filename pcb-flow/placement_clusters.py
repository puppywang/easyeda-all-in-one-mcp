"""Optional bounded repacking of supply and oscillator neighborhoods.

Assign the most constrained capacitor first. Check all remaining domains
before descending so a legal pose for one pin cannot strand the next pin.
Only unguarded R/C blockers and small supply owners may be displaced.
"""
import math
import re
from collections import defaultdict

import numpy as np
from free_router.placement import rect_overlap, transformed, with_moves
from free_router.semantic import gnd_nets, power_nets
from placement_sites import distance, fits, keepout_boxes, pad, pose, radial_pose, sites
from placement_spacing import gap, obstacles


def pack(domains, node_limit=4000, failure=None, clearance=8, *, minimum=8):
    """Find one compatible assignment in bounded, deterministic search."""
    minimum = max(8, minimum)
    clearance = max(minimum, clearance)
    if not domains or any(not values for values in domains.values()):
        return None
    boxes = {ref: np.array([c.bbox for c in choices]) for ref, choices in domains.items()}
    neighbors = {ref: set() for ref in domains}
    bounds = {ref: (*b[:, :2].min(axis=0), *b[:, 2:].max(axis=0)) for ref, b in boxes.items()}
    for ref, choices in domains.items():
        for other in domains:
            if (ref != other and obstacles(choices[0], domains[other][0])
                    and rect_overlap(bounds[ref], bounds[other], clearance)):
                neighbors[ref].add(other)
    budget = node_limit
    failure = failure if failure is not None else {}

    def prune(todo):
        # A box needs at least one compatible pose of every neighbor.
        # Four extrema suffice to test all four separating directions.
        changed = True
        while changed:
            changed = False
            for ref in todo:
                a, b, z, v = boxes[ref][todo[ref]].T
                for other in sorted(neighbors[ref].intersection(todo)):
                    indices = todo[other]
                    l, d, r, u = boxes[other][indices].T
                    ok = ((l >= z.min() + minimum) | (d >= v.min() + minimum)
                          | (r <= a.max() - minimum) | (u <= b.max() - minimum))
                    if not ok.any():
                        failure["pair"] = f"{ref}, {other}"
                        return False
                    if not ok.all():
                        todo[other] = indices[ok]
                        changed = True
        return True

    def assign(todo):
        nonlocal budget
        if not todo:
            return {}
        ref = min(todo, key=lambda r: (len(todo[r]), -len(neighbors[r]), r))
        for i in todo[ref]:
            if budget <= 0:
                break
            budget -= 1
            c = domains[ref][i]
            a, b, z, v = c.bbox
            remaining = todo.copy()
            del remaining[ref]
            for other in sorted(neighbors[ref].intersection(remaining)):
                indices = todo[other]
                l, d, r, u = boxes[other][indices].T
                ok = (l >= z + minimum) | (d >= v + minimum) | (r <= a - minimum) | (u <= b - minimum)
                if not ok.any():
                    failure["pair"] = f"{ref}, {other}"
                    break
                available = indices[ok]
                if clearance > minimum:
                    separation = np.maximum(np.maximum(l - z, a - r), np.maximum(d - v, b - u))
                    available = available[np.argsort(np.maximum(0, clearance - separation[ok]), kind="stable")]
                remaining[other] = available
            else:
                rest = assign(remaining)
                if rest is not None:
                    rest[ref] = c
                    return rest
        return None

    available = {ref: np.arange(len(values)) for ref, values in domains.items()}
    return assign(available) if prune(available) else None


def box_distance(target, box):
    x, y, z, w = box
    return math.hypot(max(x-target.x, 0, target.x-z), max(y-target.y, 0, target.y-w))


def capacitor_sites(board, name, spec, movable, limit=480, clearance=8):
    net, target, radius = spec
    part = board.comps[name]
    poses = sites(board, part, target, net, count=limit, omit=movable, radius=180,
                  within=radius, clearance=clearance)
    options = [c for c in poses if distance(pad(c, net), target) <= radius + 1e-6]
    if distance(pad(part, net), target) <= radius + 1e-6 and clear(board, part, movable):
        options.insert(0, part)
    return options


def clear(board, c, movable):
    margin = board.source["spec"].get("edge_margin", 40)
    l, b, r, t = board.outline
    x, y, z, w = c.bbox
    return (x >= l+margin and y >= b+margin and z <= r-margin and w <= t-margin
            and not any(rect_overlap(c.bbox, box, 8) for box in keepout_boxes(board, c))
            and not any(rect_overlap(c.bbox, p.bbox, 8) for p in board.comps.values()
                        if p.ref != c.ref and p.ref not in movable and obstacles(c, p)))


def move_blocker(board, ref, specs, movable, owners, locked, clearance):
    """Try a nearby pose for a small SMD IC obstructing a required pad."""
    target = specs[ref][1]
    candidates = [board.comps[r] for r in sorted(owners - locked)
                  if 3 <= len(board.comps[r].pads) <= 16 and
                  box_distance(target, board.comps[r].bbox) <= 150]
    shifts = sorted((math.hypot(dx, dy), dx, dy) for dx in range(-120, 121, 20)
                    for dy in range(-120, 121, 20) if math.hypot(dx, dy) <= 120)
    for ic in sorted(candidates, key=lambda c: box_distance(target, c.bbox))[:2]:
        tested = 0
        best = None
        for shift, dx, dy in shifts:
            for angle in (0, -90, 90, 180):
                other = transformed(ic, ic.x+dx, ic.y+dy, (ic.rot+angle) % 360)
                if not clear(board, other, movable):
                    continue
                trial = with_moves(board, [pose(other)])
                net, old, radius = specs[ref]
                test = net, trial.pad(old.key), radius
                opts = capacitor_sites(trial, ref, test, movable, limit=1, clearance=clearance)
                if opts:
                    others = [c for r, c in trial.comps.items() if r not in movable and r != ic.ref]
                    score = shift + sum(6 * max(0, clearance - float(gap(a, b)))
                                        for a in (other, opts[0]) for b in others if obstacles(a, b))
                    score += 6 * max(0, clearance - float(gap(other, opts[0])))
                    if best is None or score < best[0]:
                        best = score, trial
                tested += 1
                if tested >= 56:
                    break
            if tested >= 56:
                break
        if best is not None:
            return best[1], ic.ref
    return board, None


def place_clock(board, rows, movable, clearance):
    osc = board.comps[rows[0]["xtal"]]
    targets = [(s["net"], board.pad(s["ic_pin"])) for s in rows]
    net, target = targets[0]
    poses = sites(board, osc, target, net, count=1, omit=movable, clock_targets=targets[1:], clearance=clearance)
    return with_moves(board, [pose(poses[0])]) if poses else board


def return_passives(board, passives, clearance):
    """Only move passive blockers, trying to retain their original position."""
    blocked = {r for r in passives if not fits(board, board.comps[r])}
    if not blocked:
        return board, []
    for r in sorted(blocked):
        c = board.comps[r]
        target = c.pads[0]
        options = sites(board, c, target, target.net, count=60, omit=blocked, radius=360, step=10, clearance=clearance)
        options = [p for p in options if distance(c, p) <= 360]
        if not options:
            return None, []
        chosen = min(options, key=lambda p: distance(c, p) + 0.5 * distance(p.pads[1], c.pads[1]))
        board = with_moves(board, [pose(chosen)])
        blocked.remove(r)
    return board, sorted(r for r in passives if not fits(board, board.comps[r]))


def load_cost(p, source, a, b):
    # Penalize sideways excursions along the line joining the IC pins.
    offset = abs((p.x-source.x)*(b.x-a.x) + (p.y-source.y)*(b.y-a.y)) / max(1, distance(a, b))
    return distance(p, source) + 0.5 * offset


def repack(board, caps, clocks, locked, guarded, balance=False):
    clearance = max(8, board.source["spec"].get("clearance", 8)) if balance else 8
    far = [r for r in caps if r["excess"] > 0 and not r["bulk"] and r["cap"] not in locked]
    if not far:
        return None, "no movable over-limit bypass capacitors"
    focus = [board.pad(r["ic_pin"]) for r in far]

    def nearby(p):
        return any(distance(p, target) <= 300 for target in focus)

    supply = [r for r in caps if not r["bulk"] and r["cap"] not in locked
              and board.comps[r["cap"]].is_two_pin and nearby(board.pad(r["ic_pin"]))]
    groups = defaultdict(list)
    for clock in clocks:
        groups[clock["xtal"]].append(clock)
    loads = {}
    for name, rows in list(groups.items()):
        companions = {c: r["net"] for r in rows for c, _ in r["load_caps"]}
        if (locked.intersection([name, *companions]) or not any(nearby(board.pad(r["ic_pin"])) for r in rows)
                or any(not board.comps[r].is_two_pin for r in companions)):
            del groups[name]
        else:
            loads.update({c: (name, n) for c, n in companions.items()})
    passives = {c.ref for c in board.comps.values() if c.ref not in locked and c.ref not in guarded
                and c.ref.upper().startswith(("R", "C")) and c.is_two_pin and nearby(c)}
    movable = {r["cap"] for r in supply} | set(loads) | passives
    if not supply or len(supply) + len(loads) > 40:
        return None, "no small neighborhood eligible for joint placement"
    for rows in groups.values():
        board = place_clock(board, rows, movable, clearance)
    owners = {r["ic_pin"].partition(".")[0] for r in supply}
    shifted = set()
    for attempt in range(4):
        specs = {r["cap"]: (r["net"], board.pad(r["ic_pin"]), r["limit"]) for r in supply}
        for c, (name, net) in loads.items():
            specs[c] = (net, pad(board.comps[name], net), 150)
        blocked = next((r for r, spec in specs.items() if not capacitor_sites(board, r, spec, movable, 1)), None)
        if blocked is None:
            break
        if attempt == 3:
            return None, f"no site for {blocked} within the local search budget"
        board, ic = move_blocker(board, blocked, specs, movable, owners, locked | shifted, clearance)
        if ic is None:
            return None, f"no legal site for {blocked} without releasing additional parts"
        shifted.add(ic)
    domains = {r: capacitor_sites(board, r, spec, movable, clearance=clearance) for r, spec in specs.items()}
    # Prefer clock loads along the outgoing direction. This leaves the
    # neighboring supply pins accessible and reduces crossed load branches.
    for name, rows in groups.items():
        if len(rows) == 2:
            a, b = (board.pad(r["ic_pin"]) for r in rows)
            for r in rows:
                source = pad(board.comps[name], r["net"])
                for ref, _ in r["load_caps"]:
                    domains[ref].sort(key=lambda c: load_cost(pad(c, r["net"]), source, a, b))
    failure = {}
    packed = pack(domains, failure=failure, clearance=clearance)
    if not packed:
        return None, ("no joint assignment within the local search budget, conflict at " +
                      failure.get("pair", "unknown") + ", shifted owners " + str(sorted(shifted)))
    board = with_moves(board, [pose(c) for c in packed.values()])
    board, unresolved = return_passives(board, passives, clearance)
    if not board or unresolved:
        return None, "could not return passive blockers to legal sites"
    return board, "joint placement"


def rc_column(board, parts, target, ic, movable, spacing):
    """Keep a bypass/bias pair together outside the IC edge, capacitor first."""
    dx, dy = target.x - ic.x, target.y - ic.y
    nx, ny = (math.copysign(1, dx), 0) if abs(dx) > abs(dy) else (0, math.copysign(1, dy))
    ordered = sorted(parts, key=lambda c: c.ref)
    shapes = [radial_pose(c, target.net, nx, ny) for c in ordered]
    if not all(shapes):
        return None
    edge = max((x-target.x)*nx + (y-target.y)*ny for x, y in (ic.bbox[:2], ic.bbox[2:]))
    centers = []
    for c in shapes:
        depth = max(abs(c.bbox[i]) for i in ((0, 2) if nx else (1, 3)))
        centers.append(edge + spacing + depth + 0.05)
        edge += spacing + 2 * depth + 0.05
    stationary = [c for r, c in board.comps.items() if r not in movable and obstacles(shapes[0], c)]
    for side in [0] + [v for step in range(5, 361, 5) for v in (step, -step)]:
        pair = [transformed(c, target.x+nx*d-ny*side, target.y+ny*d+nx*side)
                for c, d in zip(shapes, centers)]
        if all(distance(pad(c, target.net), target) < distance(pad(old, target.net), target)
               and clear(board, c, movable) and all(gap(c, q) >= spacing for q in stationary)
               for c, old in zip(pair, ordered)):
            return pair
    return None


def settle_signals(board, clocks, refs, protected):
    """Revisit displaced R/C shunts next to an oscillator. A nearby vacancy
    can still strand their signal terminal on the far side of the IC.
    """
    rails = gnd_nets(board) | power_nets(board)
    by_signal = defaultdict(list)
    for ref in refs:
        c = board.comps[ref]
        nets = [p.net for p in c.pads if p.net and p.net not in rails]
        if (ref not in protected and c.is_two_pin and len(nets) == 1
                and ref.upper().startswith(("R", "C")) and any(p.net in rails for p in c.pads)):
            by_signal[nets[0]].append(c)
    nets = board.nets()
    for clock in clocks:
        die = board.pad(clock["ic_pin"])
        ic = board.comps[die.comp]
        crystal = board.comps[clock["xtal"]]
        if ic.side != crystal.side:
            continue
        # Require a shunt capacitor and a bias resistor on a single IC pin.
        # A nearby passive with only one signal partner can also be returned
        # near that partner, leaving room for the RC network.
        targets, paired = {}, set()
        for net, parts in by_signal.items():
            if any(c.side != ic.side for c in parts):
                continue
            if len(parts) == 2 and {c.ref[0].upper() for c in parts} == {"R", "C"}:
                end = [p for p in nets[net] if p.comp == ic.ref]
                if len(end) == 1 and distance(end[0], die) <= 120:
                    for c in parts:
                        targets[c.ref] = end[0]
                        paired.add(c.ref)
            if len(parts) == 1 and distance(parts[0], crystal) < 360 and len(nets[net]) == 2:
                mate = [p for p in nets[net] if p.comp != parts[0].ref]
                if mate:
                    targets[parts[0].ref] = mate[0]
        if not paired or len(targets) > 8 or any(p.comp in targets for p in targets.values()):
            continue
        trial = board
        todo = set(targets)
        spacing = max(8, float(board.source["spec"].get("clearance", 8)))
        for net in sorted({targets[r].net for r in paired}):
            parts = by_signal[net]
            column = rc_column(trial, parts, targets[parts[0].ref], ic, todo, spacing)
            if column:
                trial = with_moves(trial, [pose(c) for c in column])
                todo.difference_update(c.ref for c in column)
        for r in sorted(todo, key=lambda name: (name not in paired, name)):
            part, target = board.comps[r], targets[r]
            choices = sites(trial, part, target, target.net, count=400, omit=todo, radius=450,
                            step=5, clearance=spacing)
            before = distance(pad(part, target.net), target)
            candidates = [c for c in choices if distance(pad(c, target.net), target) < before]
            if r in paired and not candidates:
                break
            if not candidates:
                candidates = choices
            if not candidates:
                break
            other = [c for name, c in trial.comps.items() if name not in todo and obstacles(part, c)]
            preferred = next((c for c in candidates if all(gap(c, p) >= spacing for p in other)), candidates[0])
            trial = with_moves(trial, [pose(preferred)])
            todo.remove(r)
        if not todo:
            return trial
    return None


def switch_target(board, part, rails, nets):
    """Identify a displaced pull resistor between one switch and one IC."""
    signals = [p.net for p in part.pads if p.net and p.net not in rails]
    if (not re.fullmatch(r"R\d+", part.ref, re.I) or len(signals) != 1
            or not any(p.net in rails for p in part.pads)):
        return None
    peers = [p for p in nets[signals[0]] if p.comp != part.ref]
    switches = [p for p in peers if re.fullmatch(r"SW\d+", p.comp, re.I)]
    ic = [p for p in peers if p not in switches and board.comps[p.comp].is_ic]
    if len({p.comp for p in switches}) != 1 or len(ic) != 1 or len(peers) != len(switches)+1:
        return None
    return min(switches, key=lambda p: distance(p, ic[0]))


def finish_clearance(board, caps, refs, locked, safe, budget):
    """Try new orientations where translating a passive left a narrow gap.

    Only supply capacitors and already displaced switch pulls are eligible.
    A new pose must clear the local spacing goal, preserving the frozen target
    pin and the existing move budget. Limit work on larger designs.
    """
    spacing = float(board.source["spec"].get("clearance", 8))
    if not math.isfinite(spacing) or spacing <= 8:
        return board
    rails = gnd_nets(board) | power_nets(board)
    nets = board.nets()
    supply = {r["cap"]: r for r in caps}
    moved = set(refs)
    candidates = []
    for ref in sorted((set(supply) | moved) - set(locked)):
        part = board.comps[ref]
        if not part.is_two_pin:
            continue
        cap = supply.get(ref)
        pin = board.pad(cap["ic_pin"]) if cap else switch_target(board, part, rails, nets)
        if pin is None or board.comps[pin.comp].side != part.side:
            continue
        shortest = min((float(gap(part, c)) for r, c in board.comps.items()
                        if r != ref and obstacles(part, c)), default=spacing)
        if shortest < spacing - 1e-6:
            candidates.append((ref not in moved, shortest, ref, pin))
    work = board
    for new, _, ref, target in sorted(candidates)[:12]:
        if new and len(moved) >= budget:
            break
        part = work.comps[ref]
        others = [c for r, c in work.comps.items() if r != ref and obstacles(part, c)]
        if all(gap(part, c) >= spacing-1e-6 for c in others):
            continue
        cap = supply.get(ref)
        limit = cap["limit"] if cap else distance(pad(part, target.net), target)
        if cap:
            limit = min(limit, cap["dist"] + 20)
        choices = sites(work, part, target, target.net, count=240, within=limit, radius=300, clearance=spacing)
        options = [c for c in choices if distance(part, c) <= (120 if cap else 360) and
                   not any(rect_overlap(c.bbox, other.bbox, spacing-1e-6) for other in others)]

        def cost(c):
            displacement = distance(c, part) * (1 if cap else 0.2)
            return displacement + distance(pad(c, target.net), target)

        for c in sorted(options, key=cost)[:12]:
            trial = with_moves(work, [pose(c)])
            if safe(trial, [ref]):
                work = trial
                moved.add(ref)
                break
    return work
