"""Isolation-aware simulated-annealing placer for small 2-layer boards.

Input : work/board.json (from js/read_board.js) + a floorplan spec (JSON).
Output: work/candidates.json — top-N placements with their cost breakdown.

Units are EasyEDA Pro mil, board origin at centre, y up, rotation CCW in degrees.
"""
import json, math, random, sys, argparse
from itertools import combinations


def rot(px, py, deg):
    a = math.radians(deg)
    c, s = round(math.cos(a), 9), round(math.sin(a), 9)
    return px * c - py * s, px * s + py * c


def load(board_path, spec):
    comps = json.load(open(board_path, encoding="utf-8"))["comps"]
    parts = {}
    for c in comps:
        # pad/bbox offsets in the footprint's local frame (undo current rotation)
        pads = [(p["n"], p["net"], *rot(p["x"] - c["x"], p["y"] - c["y"], -c["rot"])) for p in c["pins"]]
        b = c["bbox"]
        corners = [rot(x - c["x"], y - c["y"], -c["rot"]) for x in (b["minX"], b["maxX"]) for y in (b["minY"], b["maxY"])]
        lb = (min(p[0] for p in corners), min(p[1] for p in corners), max(p[0] for p in corners), max(p[1] for p in corners))
        parts[c["des"]] = dict(id=c["id"], fp=c["fp"], pads=pads, lbox=lb, x=c["x"], y=c["y"], rot=c["rot"])
    for des, f in spec["fixed"].items():
        parts[des].update(x=f["x"], y=f["y"], rot=f["rot"], fixed=True)
    bus = set(spec.get("bus_nets", []))
    for des, p in parts.items():
        nets = {n for _, n, _, _ in p["pads"] if n}
        p["domain"] = "both" if (nets & bus and nets - bus) else ("bus" if nets & bus else "mcu")
    return parts


def geom(p, x=None, y=None, r=None):
    x = p["x"] if x is None else x
    y = p["y"] if y is None else y
    r = p["rot"] if r is None else r
    pads = [(n, net, *(lambda q: (q[0] + x, q[1] + y))(rot(px, py, r))) for n, net, px, py in p["pads"]]
    l = p["lbox"]
    cs = [rot(cx, cy, r) for cx in (l[0], l[2]) for cy in (l[1], l[3])]
    box = (min(c[0] for c in cs) + x, min(c[1] for c in cs) + y, max(c[0] for c in cs) + x, max(c[1] for c in cs) + y)
    return pads, box


def seg_cross(a, b, c, d):
    def o(p, q, r_):
        return (q[0] - p[0]) * (r_[1] - p[1]) - (q[1] - p[1]) * (r_[0] - p[0])
    if a in (c, d) or b in (c, d):
        return False
    return (o(a, b, c) * o(a, b, d) < 0) and (o(c, d, a) * o(c, d, b) < 0)


def mst(points):
    if len(points) < 2:
        return []
    inside, edges = {0}, []
    while len(inside) < len(points):
        best = None
        for i in inside:
            for j in range(len(points)):
                if j in inside:
                    continue
                d = (points[i][0] - points[j][0]) ** 2 + (points[i][1] - points[j][1]) ** 2
                if best is None or d < best[0]:
                    best = (d, i, j)
        inside.add(best[2])
        edges.append((points[best[1]], points[best[2]]))
    return edges


class Cost:
    def __init__(self, parts, spec):
        self.parts, self.spec = parts, spec
        self.half_x = spec.get("board_half_x", spec.get("board_half")) - spec["edge_margin"]
        self.half_y = spec.get("board_half_y", spec.get("board_half")) - spec["edge_margin"]
        self.gap = spec["clearance"]
        self.bar = spec.get("barrier")  # optional [xmin, xmax] of the isolation strip
        self.skip_nets = set(spec.get("hpwl_skip", []))
        self.part_nets = {d: {n for _, n, _, _ in p["pads"] if n and n not in self.skip_nets} for d, p in parts.items()}

    def _box_viol(self, d, box):
        if self.parts[d].get("fixed"):
            return 0.0
        x0, y0, x1, y1 = box
        v = max(0.0, -self.half_x - x0) + max(0.0, x1 - self.half_x) + max(0.0, -self.half_y - y0) + max(0.0, y1 - self.half_y)
        if self.bar is not None:
            dom = self.parts[d]["domain"]
            if dom == "bus":
                v += max(0.0, x1 - self.bar[0])
            elif dom == "mcu":
                v += max(0.0, self.bar[1] - x0)
        return v

    def evaluate(self, state, detail=False):
        geo = {d: geom(self.parts[d], *state[d]) for d in self.parts}
        nets = {}
        for d, (pads, _) in geo.items():
            for _, net, x, y in pads:
                if net and net not in self.skip_nets:
                    nets.setdefault(net, []).append((x, y))
        hpwl = sum((max(p[0] for p in v) - min(p[0] for p in v)) + (max(p[1] for p in v) - min(p[1] for p in v))
                   for n, v in nets.items() if len(v) > 1)
        w = self.spec["weights"]
        cross = 0
        if detail or w.get("cross", 0) > 0:
            eb = []
            for n, v in nets.items():
                if len(v) < 2:
                    continue
                for a, b in mst(list(dict.fromkeys(v))):
                    ax, ay = a; bx, by = b
                    eb.append((min(ax, bx), max(ax, bx), min(ay, by), max(ay, by), n, a, b))
            eb.sort(key=lambda t: t[0])
            ne = len(eb)
            for i in range(ne):
                ax0, ax1, ay0, ay1, n1, a1, b1 = eb[i]
                for j in range(i + 1, ne):
                    bx0, bx1, by0, by1, n2, a2, b2 = eb[j]
                    if bx0 >= ax1:
                        break
                    if n1 == n2 or by1 <= ay0 or by0 >= ay1:
                        continue
                    if seg_cross(a1, b1, a2, b2):
                        cross += 1
        overlap = 0.0
        sboxes = sorted(((g[1][0], g[1][1], g[1][2], g[1][3], d) for d, g in geo.items()), key=lambda t: t[0])
        nb = len(sboxes)
        gap = self.gap
        for i in range(nb):
            ax0, ay0, ax1, ay1, _ = sboxes[i]
            lim = ax1 + gap
            for j in range(i + 1, nb):
                bx0, by0, bx1, by1, _ = sboxes[j]
                if bx0 >= lim:
                    break
                oy = min(ay1, by1) + gap - max(ay0, by0)
                if oy > 0:
                    overlap += (min(ax1, bx1) + gap - max(ax0, bx0)) * oy
        viol = sum(self._box_viol(d, geo[d][1]) for d in geo)
        total = w["hpwl"] * hpwl + w["cross"] * cross + w["overlap"] * overlap + w["viol"] * viol
        if detail:
            return dict(total=round(total, 1), hpwl=round(hpwl), cross=cross, overlap=round(overlap, 1), viol=round(viol, 1))
        return total


def anneal(parts, spec, seed, iters):
    rng = random.Random(seed)
    cost = Cost(parts, spec)
    movable = [d for d, p in parts.items() if not p.get("fixed")]
    hx = spec.get("board_half_x", spec.get("board_half")) - spec["edge_margin"]
    hy = spec.get("board_half_y", spec.get("board_half")) - spec["edge_margin"]
    bar = spec.get("barrier")
    state = {d: (p["x"], p["y"], p["rot"]) for d, p in parts.items()}
    # random start inside each part's bounds (or domain side when barrier is configured)
    for d in movable:
        dom = parts[d]["domain"]
        if bar is not None:
            lo, hi = (-hx, bar[0]) if dom == "bus" else (bar[1], hx)
        else:
            lo, hi = (-hx, hx)
        state[d] = (rng.uniform(lo + 40, hi - 40), rng.uniform(-hy + 40, hy - 40), rng.choice([0, 90, 180, 270]))
    cur = cost.evaluate(state)
    best, best_state = cur, dict(state)
    t0, t1 = spec["t_start"], spec["t_end"]
    for k in range(iters):
        t = t0 * (t1 / t0) ** (k / iters)
        sigma = max(10, 300 * (t / t0) ** 0.5)
        d = rng.choice(movable)
        old = dict(state)
        m = rng.random()
        x, y, r = state[d]
        if m < 0.6:
            state[d] = (x + rng.gauss(0, sigma), y + rng.gauss(0, sigma), r)
        elif m < 0.8:
            state[d] = (x, y, (r + rng.choice([90, 180, 270])) % 360)
        else:
            same = [e for e in movable if e != d and parts[e]["fp"] == parts[d]["fp"] and parts[e]["domain"] == parts[d]["domain"]]
            if not same:
                continue
            e = rng.choice(same)
            state[d], state[e] = (state[e][0], state[e][1], state[d][2]), (state[d][0], state[d][1], state[e][2])
        new = cost.evaluate(state)
        if new <= cur or rng.random() < math.exp((cur - new) / t):
            cur = new
            if new < best:
                best, best_state = new, dict(state)
        else:
            state = old
    # snap to 5 mil grid, then legalize: fast local overlap & violation elimination
    snapped = {d: (round(s[0] / 5) * 5, round(s[1] / 5) * 5, s[2] % 360) for d, s in best_state.items()}
    return legalize(cost, snapped, movable), None


def box_at(part, x, y, r):
    l = part["lbox"]
    if r == 0:
        return (l[0] + x, l[1] + y, l[2] + x, l[3] + y)
    cs = [rot(cx, cy, r) for cx in (l[0], l[2]) for cy in (l[1], l[3])]
    return (min(c[0] for c in cs) + x, min(c[1] for c in cs) + y, max(c[0] for c in cs) + x, max(c[1] for c in cs) + y)


def legalize(cost, state, movable, step=10, rounds=8):
    gap = cost.gap
    hx, hy = cost.half_x, cost.half_y
    boxes = {d: box_at(cost.parts[d], *state[d]) for d in cost.parts}

    def box_score(d, box, x, y):
        v = cost._box_viol(d, box)
        ax0, ay0, ax1, ay1 = box
        ov = 0.0
        for o, ob in boxes.items():
            if o == d:
                continue
            ox = min(ax1, ob[2]) + gap - max(ax0, ob[0])
            if ox > 0:
                oy = min(ay1, ob[3]) + gap - max(ay0, ob[1])
                if oy > 0:
                    ov += ox * oy
        return (ov + v) * 1e4 + (x - state[d][0]) ** 2 * 0.01 + (y - state[d][1]) ** 2 * 0.01

    for _ in range(rounds):
        moved_any = False
        any_bad = False
        for d in movable:
            cur_sc = box_score(d, boxes[d], state[d][0], state[d][1])
            if cur_sc < 1e-6:
                continue
            any_bad = True
            x, y, r = state[d]
            best = (cur_sc, (x, y, r), boxes[d])
            # Coarse board-wide scan + local fine neighborhood (O(400) evals, < 2ms per part)
            for rr in (r, (r + 90) % 360):
                b0 = box_at(cost.parts[d], 0, 0, rr)
                hw = (b0[2] - b0[0]) / 2
                hh = (b0[3] - b0[1]) / 2
                # Local rings
                for rad, st in ((150, 15), (400, 40)):
                    for dx in range(-rad, rad + 1, st):
                        for dy in range(-rad, rad + 1, st):
                            cx, cy = round((x + dx) / 5) * 5, round((y + dy) / 5) * 5
                            if cx + b0[0] < -hx or cx + b0[2] > hx or cy + b0[1] < -hy or cy + b0[3] > hy:
                                continue
                            cand_b = (b0[0] + cx, b0[1] + cy, b0[2] + cx, b0[3] + cy)
                            sc = box_score(d, cand_b, cx, cy)
                            if sc < best[0]:
                                best = (sc, (cx, cy, rr), cand_b)
                # Global coarse fallback only if still overlapping
                if best[0] >= 1e4:
                    gx_min, gx_max = int(-hx - b0[0]), int(hx - b0[2])
                    gy_min, gy_max = int(-hy - b0[1]), int(hy - b0[3])
                    for cx in range(gx_min, gx_max + 1, max(80, int(hw))):
                        for cy in range(gy_min, gy_max + 1, max(60, int(hh))):
                            cx5, cy5 = round(cx / 5) * 5, round(cy / 5) * 5
                            cand_b = (b0[0] + cx5, b0[1] + cy5, b0[2] + cx5, b0[3] + cy5)
                            sc = box_score(d, cand_b, cx5, cy5)
                            if sc < best[0]:
                                best = (sc, (cx5, cy5, rr), cand_b)
            if best[1] != state[d]:
                state[d] = best[1]
                boxes[d] = best[2]
                moved_any = True
        if not any_bad or not moved_any:
            break
    return state


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--board", default="work/board.json")
    ap.add_argument("--spec", default="floorplan.json")
    ap.add_argument("--seeds", type=int, default=12)
    ap.add_argument("--iters", type=int, default=40000)
    ap.add_argument("--top", type=int, default=4)
    ap.add_argument("--out", default="work/candidates.json")
    a = ap.parse_args()
    spec = json.load(open(a.spec, encoding="utf-8"))
    parts = load(a.board, spec)
    print("domains:", {d: p["domain"] for d, p in sorted(parts.items())})
    base = {d: (p["x"], p["y"], p["rot"]) for d, p in parts.items()}
    print("original (fixed parts moved per spec):", Cost(parts, spec).evaluate(base, detail=True))
    results = []
    for s in range(a.seeds):
        st, _ = anneal(parts, spec, s, a.iters)
        c = Cost(parts, spec).evaluate(st, detail=True)
        print(f"seed {s:2d}: {c}", flush=True)
        results.append(dict(seed=s, cost=c, place={d: dict(id=parts[d]["id"], x=v[0], y=v[1], rot=v[2]) for d, v in st.items()}))
    results.sort(key=lambda r: r["cost"]["total"])
    json.dump(results[: a.top], open(a.out, "w", encoding="utf-8"), indent=1)
    print("top:", [(r["seed"], r["cost"]) for r in results[: a.top]])


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
