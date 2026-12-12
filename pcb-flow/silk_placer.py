"""Place designators + free silk labels so they never cover pads or each other.

Inputs : work/labels.json (js/silk_measure.js, measured without changing the editor),
         work/board_now.json (js/read_board.js), a raw EasyEDA DSN (exact pad shapes).
Output : work/silk_plan.json  -> consumed by js/silk_apply.js
Anchor convention (alignMode 3): (x, y) is the text box's lower-left corner; a mirrored bottom-silk designator is
anchored at its lower-right corner instead.
Coordinates: DSN pin positions are mapped to editor coordinates with floorplan dsn_offset_x/y (editor = DSN - offset)
when given, else by putting the DSN boundary centre on board_center_x/y (0, 0 by default: the legacy centred board).
The board edge test uses the DSN boundary polygon itself, so rounded or chamfered outlines are respected.
"""
import json, math, re, sys
from pathlib import Path

# GAP: silk-to-pad clearance in mil. JLC asks >= 0.15 mm (5.9 mil); the editor's bbox after the move lands up to
# ~0.5 mil off the planned box, so 8 keeps a margin.
HALF, EDGE, GAP = 600, 12, 8


def board_frame(t, spec):
    """Return (tx, ty, outline): editor = DSN + (tx, ty); outline is the boundary polygon in editor coordinates."""
    bm = re.search(r"\(boundary\s*\(path\s+\S+\s+[\d.]+\s+([^)]+)\)", t)
    nums = [float(v) for v in bm.group(1).split()] if bm else []
    pts = list(zip(nums[0::2], nums[1::2]))
    ox = (min(nums[0::2]) + max(nums[0::2])) / 2.0 if pts else HALF
    oy = (min(nums[1::2]) + max(nums[1::2])) / 2.0 if pts else HALF
    offx, offy = spec.get("dsn_offset_x"), spec.get("dsn_offset_y")
    if isinstance(offx, (int, float)) and isinstance(offy, (int, float)):
        tx, ty = -float(offx), -float(offy)
    else:
        tx, ty = spec.get("board_center_x", 0.0) - ox, spec.get("board_center_y", 0.0) - oy
    outline = [(x + tx, y + ty) for x, y in pts]
    if len(outline) > 1 and outline[0] == outline[-1]:
        outline.pop()
    return tx, ty, (outline if len(outline) >= 3 else None)


def inside_outline(box, poly, edge):
    """box (x0, y0, x1, y1) lies inside the closed polygon with at least `edge` clearance to every outline segment."""
    def seg_dist(px, py, a, b):
        dx, dy = b[0] - a[0], b[1] - a[1]
        L = dx * dx + dy * dy
        u = 0.0 if L == 0 else max(0.0, min(1.0, ((px - a[0]) * dx + (py - a[1]) * dy) / L))
        return ((px - a[0] - u * dx) ** 2 + (py - a[1] - u * dy) ** 2) ** 0.5

    def contains(px, py):
        c = False
        for i in range(len(poly)):
            (x1, y1), (x2, y2) = poly[i - 1], poly[i]
            if (y1 > py) != (y2 > py) and px < x1 + (py - y1) * (x2 - x1) / (y2 - y1):
                c = not c
        return c

    corners = ((box[0], box[1]), (box[2], box[1]), (box[2], box[3]), (box[0], box[3]))
    if not all(contains(x, y) for x, y in corners):
        return False
    if any(min(seg_dist(x, y, poly[i - 1], poly[i]) for i in range(len(poly))) < edge for x, y in corners):
        return False
    # a concave outline vertex inside the (grown) box would cut it
    return not any(box[0] - edge < x < box[2] + edge and box[1] - edge < y < box[3] + edge for x, y in poly)


def dsn_tree(text):
    # A quote in the parser declaration is a literal delimiter, not an open string.
    text = re.sub(r'\(string_quote\s+"\s*\)', '', text)
    stack = [[]]
    for m in re.finditer(r'"(?:[^"\\]|\\.)*"|[()]|[^\s()"]+|"', text):
        token = m.group()
        if token == '(':
            stack[-1].append([])
            stack.append(stack[-1][-1])
        elif token == ')':
            if len(stack) < 2:
                raise ValueError("Unexpected closing parenthesis in DSN")
            stack.pop()
        elif token == '"':
            raise ValueError("Unterminated quoted DSN identifier")
        else:
            stack[-1].append(token.strip('"'))
    if len(stack) != 1 or len(stack[0]) != 1 or stack[0][0][0] != "pcb":
        raise ValueError("Malformed DSN board")
    return stack[0][0]


def children(node, kind):
    return [c for c in node if isinstance(c, list) and c and c[0] == kind]


def shape_points(shape):
    kind, layer, *args = shape
    nums = list(map(float, args))
    if not all(map(math.isfinite, nums)):
        raise ValueError("Non-finite pad shape")
    if kind == "circle" and len(nums) in (1, 3):
        return layer, [tuple(nums[1:] or (0, 0))], nums[0] / 2
    if kind == "rect" and len(nums) == 4:
        return layer, [(x, y) for x in nums[::2] for y in nums[1::2]], 0
    if kind == "polygon" and len(nums) >= 7 and len(nums) % 2:
        return layer, list(zip(nums[1::2], nums[2::2])), nums[0] / 2
    raise ValueError("Unsupported DSN pad shape: " + kind)


def rotation(angle):
    r = math.radians(float(angle))
    c, s = math.cos(r), math.sin(r)
    return lambda x, y: (x * c - y * s, x * s + y * c)


def pad_boxes(dsn_path, tx=None, ty=None, board=None):
    text = Path(dsn_path).read_text(encoding="utf-8-sig")
    if tx is None:
        tx, ty, _ = board_frame(text, {})
    root = dsn_tree(text)
    if any(unit[1] != "mil" for unit in children(root, "unit")):
        raise ValueError("Silk placement requires DSN mil coordinates")
    lib, = children(root, "library")
    images = {im[1]: children(im, "pin") for im in children(lib, "image")}
    stacks = {p[1]: [shape_points(s[1]) for s in children(p, "shape")] for p in children(lib, "padstack")}
    placements = children(root, "placement")
    if placements:
        section, = placements
        flips = [f[1] for c in children(section, "place_control") for f in children(c, "flip_style")]
        if flips and flips != ["mirror_first"]:
            raise ValueError("Unsupported DSN flip style")
        instances = [(c[1], *p[1:6]) for c in children(section, "component") for p in children(c, "place")]
        if not instances:
            raise ValueError("Empty DSN placement")
    else:
        # Legacy exports encoded absolute pin locations in a separate image per component.
        instances = [(name, name, 0, 0, "front", 0) for name in images]
    expected = {c["des"]: list(c["pins"]) for c in board or []}
    boxes = []
    for image, ref, x, y, side, angle in instances:
        if image not in images or side not in ("front", "back"):
            raise ValueError(f"Invalid DSN instance {ref} / {image} / {side}")
        rotate = rotation(angle)
        def project(u, v):
            dx, dy = rotate(-u if side == "back" else u, v)
            return float(x) + tx + dx, float(y) + ty + dy

        for pin in images[image]:
            _, stack, number, px, py = [a for a in pin if isinstance(a, str)]
            if not stacks.get(stack):
                raise ValueError(f"Missing padstack {stack} for {ref}.{number}")
            px, py = float(px), float(py)
            if placements and board is not None:
                # The SDK rounds pins to 0.1 mil. Repeated pin numbers are legal.
                center = project(px, py)
                pins = expected.get(ref, [])
                match = next((p for p in pins if math.dist(center, (p["x"], p["y"])) <= 0.15), None)
                if match is None:
                    raise ValueError(f"DSN / PCB pad mismatch at {ref}.{number} {center}")
                pins.remove(match)
            spin = rotation(next((r[1] for r in children(pin, "rotate")), 0))
            xs, ys, layers = [], [], set()
            for layer, points, radius in stacks[stack]:
                if side == "back":
                    layer = {"TopLayer": "BottomLayer", "BottomLayer": "TopLayer"}.get(layer, layer)
                layers.add(layer)
                for u, v in points:
                    dx, dy = spin(u, v)
                    cx, cy = project(px + dx, py + dy)
                    xs.extend((cx - radius, cx + radius))
                    ys.extend((cy - radius, cy + radius))
            if layers.isdisjoint({"TopLayer", "BottomLayer"}):
                raise ValueError(f"No outer layer for {ref}.{number} ({stack})")
            boxes.append(((min(xs), min(ys), max(xs), max(ys)), layers))
    if not boxes or (placements and any(expected.values())):
        raise ValueError("Missing DSN pads: " + ", ".join(k for k, v in expected.items() if v))
    return boxes


def hit(a, b, gap=GAP):
    return a[0] < b[2] + gap and b[0] < a[2] + gap and a[1] < b[3] + gap and b[1] < a[3] + gap


def area(a, b):
    return max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))


def main(labels_path, board_path, dsn_path, out_path, spec_path=None):
    spec = json.load(open(spec_path, encoding="utf-8")) if spec_path else {}
    hx = spec.get("board_half_x", spec.get("board_half", HALF))
    hy = spec.get("board_half_y", spec.get("board_half", HALF))
    pin_conn = spec.get("silk", {}).get("pin_label_connector")
    labels = json.load(open(labels_path, encoding="utf-8"))["labels"]
    comps = {c["id"]: c for c in json.load(open(board_path, encoding="utf-8"))["comps"]}
    tx, ty, outline = board_frame(open(dsn_path, encoding="utf-8").read(), spec)
    cx0, cy0 = spec.get("board_center_x", 0.0), spec.get("board_center_y", 0.0)
    if outline:  # the real board extent, not the floorplan's nominal one
        bx0, by0 = min(p[0] for p in outline), min(p[1] for p in outline)
        bx1, by1 = max(p[0] for p in outline), max(p[1] for p in outline)
    else:
        bx0, by0, bx1, by1 = cx0 - hx, cy0 - hy, cx0 + hx, cy0 + hy
    pads = pad_boxes(dsn_path, tx, ty, list(comps.values()))
    top_pads = [b for b, L in pads if "TopLayer" in L]
    bot_pads = [b for b, L in pads if "BottomLayer" in L]
    bodies = {cid: (c["bbox"]["minX"], c["bbox"]["minY"], c["bbox"]["maxX"], c["bbox"]["maxY"]) for cid, c in comps.items()}
    # silk layer of each part's own side: a bottom part's designator lives on bottom silk (4) over bottom pads/bodies
    side = {cid: (4 if str(c.get("layer")) in ("2", "BOTTOM") else 3) for cid, c in comps.items()}
    by_des = {c["des"]: c for c in comps.values()}
    placed = {3: [], 4: []}
    plan = []

    def size(l):
        b = l["bb"]
        w, h = b["maxX"] - b["minX"], b["maxY"] - b["minY"]
        angle = l.get("rotation", 0) % 180
        if angle not in (0, 90) or l.get("align", 3) != 3:
            raise ValueError("Unsupported rotation or alignment for " + l["text"])
        return (h, w) if angle == 90 else (w, h)

    def free(box, layer, owner=None, allow_body=False):
        if box[0] < bx0 + EDGE or box[2] > bx1 - EDGE or box[1] < by0 + EDGE or box[3] > by1 - EDGE:
            return None
        if outline and not inside_outline(box, outline, EDGE):
            return None
        if any(hit(box, p) for p in (top_pads if layer == 3 else bot_pads)):
            return None
        if any(hit(box, q, 4) for q in placed[layer]):
            return None
        body = sum(area(box, b) for cid, b in bodies.items() if cid != owner and side[cid] == layer)
        if body and not allow_body:
            return None
        return body

    def candidates(target, w, h, sides="abrl"):
        x0, y0, x1, y1 = target
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        for d in (GAP, GAP + 15, GAP + 35, GAP + 60):
            for s in (0, -20, 20, -40, 40, -70, 70):
                if "a" in sides: yield (cx - w / 2 + s, y1 + d)      # above
                if "b" in sides: yield (cx - w / 2 + s, y0 - d - h)  # below
                if "r" in sides: yield (x1 + d, cy - h / 2 + s)      # right
                if "l" in sides: yield (x0 - d - w, cy - h / 2 + s)  # left
        if "n" in sides:  # near-grid fallback: any free spot within 250 mil (still nearest-first by score)
            for gx in range(-250, 251, 10):
                for gy in range(-250, 251, 10):
                    yield (cx + gx - w / 2, cy + gy - h / 2)
        if "g" in sides:  # whole-board scan, for a free label that has nowhere to go near its old spot
            step = 20
            ys = int(by1 - EDGE - h)
            while ys >= by0 + EDGE:
                xs = bx0 + EDGE
                while xs + w <= bx1 - EDGE:
                    yield (xs, ys)
                    xs += step
                ys -= step

    def place(l, target, owner, layers=(3,), sides="abrl", search_near=False):
        w, h = size(l)
        tcx, tcy = (target[0] + target[2]) / 2, (target[1] + target[3]) / 2
        # Exhaust nearby clear positions before accepting an overlap with a neighbouring body.
        attempts = [(False, sides), (True, sides)]
        if search_near:
            attempts = [(False, sides), (False, "n"), (True, sides + "n")]
        for allow_body, search in attempts:
            best = None
            for layer in layers:
                for ax, ay in candidates(target, w, h, search):
                    box = (ax, ay, ax + w, ay + h)
                    body = free(box, layer, owner, allow_body)
                    if body is None:
                        continue
                    score = ((ax + w / 2 - tcx) ** 2 + (ay + h / 2 - tcy) ** 2) ** 0.5 + body * 0.5 + (300 if layer == 4 else 0)
                    if best is None or score < best[0]:
                        best = (score, layer, ax, ay, box, body)
            if best:
                score, layer, ax, ay, box, body = best
                placed[layer].append(box)
                # measured: a mirrored bottom-silk string still extends +x from its anchor, but a bottom-silk
                # designator (attr) is anchored at its lower-RIGHT corner (anchor x == bbox maxX)
                anchor_x = ax + w if (l["kind"] == "attr" and layer == 4) else ax
                return dict(kind=l["kind"], id=l["id"], text=l["text"], layer=layer, x=round(anchor_x, 1), y=round(ay, 1),
                            mirror=layer == 4, overBody=round(body, 1), score=round(score, 1), box=[round(v, 1) for v in box])
        return dict(kind=l["kind"], id=l["id"], text=l["text"], failed=True)

    # connector pin labels first (free strings whose text equals a pin's net, e.g. TX/VCC on a header),
    # then designators largest-part first
    h1 = by_des.get(pin_conn) if pin_conn else None
    pin_y = {p["net"]: p["y"] for p in h1["pins"]} if h1 else {}
    pin_x = {p["net"]: p["x"] for p in h1["pins"]} if h1 else {}
    for l in [l for l in labels if l["kind"] == "string"]:
        net = l["text"].upper()
        if h1 and net in pin_y:
            w, h = size(l)
            tgt = (pin_x[net] - 40, pin_y[net] - 1, pin_x[net] + 40, pin_y[net] + 1)
            plan.append(place(l, tgt, h1["id"], layers=(3, 4)))
    # other free strings (board title, "USB-C", ...) stay where the designer put them, unless that spot covers a pad:
    # the optimizer moves parts under them. Kept ones are reserved first so designators avoid them; covered ones are
    # re-placed after the designators, near their old spot or anywhere free on the board.
    handled = {p["id"] for p in plan}
    moved = []
    for l in [l for l in labels if l["kind"] == "string" and l["id"] not in handled]:
        b = l["bb"]
        box = (b["minX"], b["minY"], b["maxX"], b["maxY"])
        layer = l.get("layer", 3)
        if any(hit(box, p) for p in (bot_pads if layer == 4 else top_pads)):
            moved.append(l)
        else:
            placed[4 if layer == 4 else 3].append(box)
    attrs = [l for l in labels if l["kind"] == "attr"]
    attrs.sort(key=lambda l: -area(bodies[l["owner"]], bodies[l["owner"]]) if l["owner"] in bodies else 0)
    # One bounded retry gives crowded labels first choice. Keep whichever layout
    # places more labels, then prefer less body overlap and shorter moves.
    reserved = {layer: list(boxes) for layer, boxes in placed.items()}

    def layout(order):
        placed.update({layer: list(boxes) for layer, boxes in reserved.items()})
        result = []
        for l in order:
            # a pin-labelled connector's own designator goes above/below it, never in between its pin labels
            sides = "ab" if h1 and l["owner"] == h1["id"] else "abrl"
            own = (side.get(l["owner"], 3),)
            result.append(place(l, bodies[l["owner"]], l["owner"], layers=own, sides=sides, search_near=sides == "abrl"))
        for l in moved:
            b = l["bb"]
            result.append(place(l, (b["minX"], b["minY"], b["maxX"], b["maxY"]), None, layers=(l.get("layer", 3),), sides="abrlg"))
        return result

    def cost(items):
        return (sum(bool(p.get("failed")) for p in items), sum(p.get("overBody", 0) for p in items),
                sum(p.get("score", 0) for p in items))

    design = layout(attrs)
    crowded = {p["id"] for p in design if p["kind"] == "attr" and (p.get("failed") or p["overBody"])}
    if crowded:
        alternate = layout(sorted(attrs, key=lambda l: l["id"] not in crowded))
        design = min(design, alternate, key=cost)
    plan.extend(design)
    json.dump(plan, open(out_path, "w", encoding="utf-8"), indent=1, ensure_ascii=False)
    for p in plan:
        print(p)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main(*sys.argv[1:6])
