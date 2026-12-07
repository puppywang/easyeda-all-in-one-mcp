"""Pick stitching-via sites for each domain's pour net (clear of pads, tracks, vias, bodies, edge, barrier).

Usage: python tools/stitch.py work/tracks.json work/board_now.json work/route_4_raw.dsn floorplan.json work/stitch_plan.json
"""
import json, math, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from silk_placer import pad_boxes

VIA_D, VIA_H, CLR, EDGE = 24, 12, 10, 25


def seg_dist(px, py, x0, y0, x1, y1):
    dx, dy = x1 - x0, y1 - y0
    L = dx * dx + dy * dy
    t = 0 if L == 0 else max(0, min(1, ((px - x0) * dx + (py - y0) * dy) / L))
    return math.hypot(px - x0 - t * dx, py - y0 - t * dy)


def box_dist(px, py, b):
    dx = max(b[0] - px, 0, px - b[2])
    dy = max(b[1] - py, 0, py - b[3])
    return math.hypot(dx, dy)


def main(tracks_path, board_path, dsn_path, spec_path, out_path):
    tr = json.load(open(tracks_path, encoding="utf-8"))
    comps = json.load(open(board_path, encoding="utf-8"))["comps"]
    spec = json.load(open(spec_path, encoding="utf-8"))
    pads = [b for b, _ in pad_boxes(dsn_path)]
    bodies = [(c["bbox"]["minX"], c["bbox"]["minY"], c["bbox"]["maxX"], c["bbox"]["maxY"]) for c in comps]
    vias = [(v[1], v[2]) for v in tr["vias"]]
    hx = spec.get("board_half_x", spec.get("board_half")) - EDGE - VIA_D / 2
    hy = spec.get("board_half_y", spec.get("board_half")) - EDGE - VIA_D / 2
    rad = VIA_D / 2
    plan = []
    for p in spec.get("stitch", []):
        net, (x_lo, x_hi), want = p["net"], p["x_range"], p["count"]
        net_pads = [(c["des"], q["x"], q["y"]) for c in comps for q in c["pins"] if q["net"] == net]
        sites = []
        for gx in range(int(x_lo), int(x_hi) + 1, 10):
            for gy in range(-int(hy), int(hy) + 1, 10):
                if abs(gx) > hx or abs(gy) > hy:
                    continue
                if any(box_dist(gx, gy, b) < rad + CLR for b in pads):
                    continue
                if any(seg_dist(gx, gy, l[2], l[3], l[4], l[5]) < rad + l[6] / 2 + CLR for l in tr["lines"]):
                    continue
                if any(math.hypot(gx - vx, gy - vy) < VIA_D + CLR for vx, vy in vias):
                    continue
                if any(box_dist(gx, gy, b) < rad for b in bodies):
                    continue
                near = min(math.hypot(gx - x, gy - y) for _, x, y in net_pads)
                sites.append((near, gx, gy))
        sites.sort()
        chosen = []
        for near, gx, gy in sites:
            if all(math.hypot(gx - cx, gy - cy) >= p["min_spacing"] for _, cx, cy in chosen):
                chosen.append((near, gx, gy))
                vias.append((gx, gy))
            if len(chosen) >= want:
                break
        plan += [dict(net=net, x=gx, y=gy, hole=VIA_H, dia=VIA_D, near=round(n)) for n, gx, gy in chosen]
        print(net, f"{len(sites)} legal sites, chose {len(chosen)}:", [(gx, gy, round(n)) for n, gx, gy in chosen])
    json.dump(plan, open(out_path, "w", encoding="utf-8"), indent=1)


if __name__ == "__main__":
    main(*sys.argv[1:6])
