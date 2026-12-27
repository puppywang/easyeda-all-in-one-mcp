"""Inject design constraints into an EasyEDA-exported Specctra DSN before autorouting.

- drops any existing (wiring ...) so the router starts clean, then adds floorplan.json "prewires"
  (fixed pre-route copper in editor coordinates, see prewire_block)
- rewrites per-net class width/clearance from floorplan.json "net_rules"
- enforces explicit net_rules[net].layers through class circuit use_layer; absent layer rules are unchanged
- applies floorplan.json "diff_pairs" width_mil / gap_mil (see pair_widths, apply_diff_pairs)
  and declares each pair with its gap / max skew (see declare_pairs; read by our Freerouting fork)
- adds a copper keepout over the isolation barrier strip
Editor coordinates use board_center; DSN transforms use explicit dsn_offset_x/y when supplied.
Legacy centred boards retain their board_half translation.
"""
import json, math, re, sys


def strip_block(text, head):
    i = text.find(head)
    if i < 0:
        return text
    depth, j = 0, i
    while True:
        if text[j] == "(":
            depth += 1
        elif text[j] == ")":
            depth -= 1
            if depth == 0:
                return text[:i] + text[j + 1:]
        j += 1


def _dsn_layer_name(layer_id):
    lid = int(layer_id)
    return {1: "TopLayer", 2: "BottomLayer"}.get(lid, f"Inner{lid - 14}" if 15 <= lid <= 46 else str(layer_id))


def dsn_offset(spec):
    """Translate editor coordinates to DSN. Never guess the offset of a non-centred board."""
    hx = spec.get("board_half_x", spec.get("board_half"))
    hy = spec.get("board_half_y", spec.get("board_half"))
    explicit = "dsn_offset_x" in spec or "dsn_offset_y" in spec
    if explicit:
        values = (spec.get("dsn_offset_x"), spec.get("dsn_offset_y"))
    else:
        if abs(spec.get("board_center_x", 0)) > 1e-6 or abs(spec.get("board_center_y", 0)) > 1e-6:
            raise ValueError("A non-centred board requires explicit dsn_offset_x and dsn_offset_y; snapshot the DSN/editor coordinate transform first.")
        values = (hx, hy)
    if any(not isinstance(v, (int, float)) or not math.isfinite(v) for v in values):
        raise ValueError("DSN offsets must be two finite numbers (legacy boards need board_half_x/y).")
    return values


def _exported_planes(text):
    """Identify editor-owned planes without flattening islands or their clearance windows."""
    if not re.search(r"\(\s*plane\s", text, re.I):
        return set(), None
    structures = _layer_scope_tree(text).children_named("structure")
    if len(structures) != 1:
        raise ValueError("Expected one structure scope for exported DSN planes")
    result = set()
    for plane in structures[0].children_named("plane"):
        shapes = [s for s in plane.children if s.head in ("polygon", "rect", "circle", "path")]
        if len(plane.atoms) < 2 or not shapes or any(len(s.atoms) < 2 for s in shapes):
            raise ValueError("Cannot identify an exported DSN plane's net and layer")
        net = plane.atoms[1].strip("'")
        result.update((net, shape.atoms[1].strip("'")) for shape in shapes)
    return result, structures[0].end - 1


def declare_planes(t, spec):
    """Declare floorplan "pours" as Specctra planes, so the router connects their nets with a short stub + via
    instead of routing them as long signal traces. A populated board can already
    export planes. Reuse those polygons and only synthesize missing net/layer pairs.

    floorplan.json "dsn_planes": "solid" (default) also marks an inner layer that holds a pour as (type power),
    keeping the plane free of signal traces; "shared" declares the planes but leaves the layers routable;
    "off" keeps the old behaviour.
    """
    mode = spec.get("dsn_planes") or "solid"
    pours = spec.get("pours") or []
    if mode == "off" or not pours:
        return t, []
    hx = spec.get("board_half_x", spec.get("board_half"))
    hy = spec.get("board_half_y", spec.get("board_half"))
    cx, cy = spec.get("board_center_x", 0), spec.get("board_center_y", 0)
    dx, dy = dsn_offset(spec)
    layer_names = set(re.findall(r"\(layer (\S+)\s*\(type", t))
    exported, structure_end = _exported_planes(t)
    planes, done = [], []
    for p in pours:
        x0, x1 = p.get("x0", cx - hx) + dx, p.get("x1", cx + hx) + dx
        y0, y1 = p.get("y0", cy - hy) + dy, p.get("y1", cy + hy) + dy
        for lid in p.get("layers") or []:
            lay = _dsn_layer_name(lid)
            if lay not in layer_names:
                continue
            if (p["net"], lay) in exported:
                if (p["net"], lay) not in done:
                    done.append((p["net"], lay))
                continue
            planes.append(f"    (plane {p['net']} (polygon {lay} 0 {x0} {y0} {x1} {y0} {x1} {y1} {x0} {y1} {x0} {y0}))\n")
            done.append((p["net"], lay))
    if not done:
        return t, []
    if planes:
        if structure_end is None:
            # Retain the original EasyEDA formatting on boards without planes.
            i = t.find("\n  (placement")
            structure_end = t.rfind("\n", 0, t.rfind(")", 0, i)) + 1
        t = t[:structure_end] + "".join(planes) + t[structure_end:]
    if mode == "solid":
        for _, lay in done:
            if lay.startswith("Inner"):  # top/bottom pours share the layer with the parts' pads
                t = re.sub(rf"(\(layer {re.escape(lay)}\s*\(type )signal\)", r"\1power)", t, count=1)
    return t, [f"{net}@{lay}{' (power)' if mode == 'solid' and lay.startswith('Inner') else ''}" for net, lay in done]


def block_end(text, start):
    """Index of the parenthesis closing the block that opens at text[start] (-1 if unbalanced)."""
    depth = 0
    for j in range(start, len(text)):
        if text[j] == "(":
            depth += 1
        elif text[j] == ")":
            depth -= 1
            if depth == 0:
                return j
    return -1


def pair_widths(spec):
    """{net: width} from floorplan "diff_pairs" entries with width_mil (e.g. written by `free-router rules gen`).
    An explicit "net_rules" entry for the net wins."""
    rules = spec.get("net_rules") or {}
    out = {}
    for dp in spec.get("diff_pairs") or []:
        w = dp.get("width_mil")
        if w is None:
            continue
        for net in (dp.get("p"), dp.get("n")):
            if net and "width" not in (rules.get(net) or {}):
                out[net] = w
    return out


def apply_diff_pairs(t, spec, class_names):
    """P-N spacing of each diff pair with gap_mil, as a wire-to-wire class_class clearance rule.

    Freerouting 2.6 (io/specctra/parser/Network.java) reads
        (class_class (classes A B) (rule (clearance v (type wire_wire))))
    and sets the clearance between the two classes' traces to v, lower or higher than the classes' own
    clearance; pins keep theirs. It has no diff-pair routing (the "diff_pair" keyword is not read), so this only
    sets the minimum P-N trace spacing: the pair is still routed as two separate nets.
    Written only where the gap differs from the pair's ordinary clearance (otherwise it would change nothing).
    """
    rules = spec.get("net_rules") or {}
    default = rules.get("default") or {}
    lines, done = [], []
    for dp in spec.get("diff_pairs") or []:
        p, n, gap = dp.get("p"), dp.get("n"), dp.get("gap_mil")
        if gap is None or p not in class_names or n not in class_names:
            continue
        clr = max(float((rules.get(x) or {}).get("clearance", default.get("clearance", 0))) for x in (p, n))
        if abs(float(gap) - clr) < 1e-6:
            continue
        lines.append(f"    (class_class (classes {class_names[p]} {class_names[n]})"
                     f" (rule (clearance {gap} (type wire_wire))))\n")
        done.append(f"{p}/{n} {gap}")
    t, ok = insert_in_network(t, lines)
    return t, done if ok else []


def insert_in_network(t, lines):
    """Insert whole lines just before the closing paren of (network ...); (text, inserted?)."""
    i = t.find("(network")
    j = block_end(t, i) if lines and i >= 0 else -1
    if j < 0:
        return t, False
    k = t.rfind("\n", 0, j) + 1  # start of the line holding the closing paren of (network ...)
    if t[k:j].strip():  # the paren shares its line with content: insert right before it
        return t[:j] + "\n" + "".join(lines) + "  " + t[j:], True
    return t[:k] + "".join(lines) + t[k:], True


MM_PER_MIL = 0.0254


def declare_pairs(t, spec, class_names):
    """Each floorplan "diff_pairs" entry as a pair declaration in the network scope (DSN unit: mil):

        (pair <name> (nets "P" "N") (gap <gap_mil>) (max_skew <max_skew_mm in mil>))

    gap / max_skew only when the entry has gap_mil / max_skew_mm; max_skew not for "speed": "fs" / "slow" entries. Our Freerouting fork (branch free-router)
    registers the pair: a gap turns on pulling the legs together for that pair, a max skew turns on length
    matching to it. Upstream Freerouting skips the unknown (pair ...) scope (same SES as without it).
    """
    lines, done, names = [], [], set()
    for dp in spec.get("diff_pairs") or []:
        p, n = dp.get("p"), dp.get("n")
        if p not in class_names or n not in class_names or p == n:
            continue
        name = re.sub(r"[^A-Za-z0-9_.+-]", "_", str(dp.get("name") or f"{p}__{n}"))
        base, k = name, 2
        while name in names:
            name, k = f"{base}_{k}", k + 1
        names.add(name)
        rule = f'    (pair {name} (nets "{p}" "{n}")'
        if dp.get("gap_mil") is not None:
            rule += f" (gap {float(dp['gap_mil']):g})"
        # length matching only for high-speed pairs: old floorplans may carry the 10 mm budget of fs / slow pairs
        if dp.get("max_skew_mm") is not None and dp.get("speed", "hs") == "hs":
            rule += f" (max_skew {round(float(dp['max_skew_mm']) / MM_PER_MIL, 2):g})"
        lines.append(rule + ")\n")
        done.append(f"{p}/{n}")
    t, ok = insert_in_network(t, lines)
    return t, done if ok else []



class _LayerScope:
    def __init__(self, start):
        self.start, self.end, self.atoms, self.children = start, None, [], []
        self.atom_spans = []

    @property
    def head(self):
        # Specctra keywords are case-insensitive; names in atoms stay byte-for-byte unchanged.
        return self.atoms[0].lower() if self.atoms else None

    def children_named(self, name):
        return [node for node in self.children if node.head == name]


def _layer_scope_tree(text):
    """Read scoped DSN records for explicit layer rules and exported planes."""
    # The lone quote in EasyEDA's (string_quote ") declares a delimiter.
    # Mask that one character in the parser input, preserving edit offsets.
    text = re.sub(r'(\(string_quote\s+)"(\s*\))', r'\1_\2', text, count=1, flags=re.I)
    roots, stack = [], []
    token_rx = re.compile(r'"(?:\\.|[^"\\])*"|[()]|[^\s()]+')
    for match in token_rx.finditer(text):
        token = match.group()
        if token == "(":
            node = _LayerScope(match.start())
            (stack[-1].children if stack else roots).append(node)
            stack.append(node)
        elif token == ")":
            if not stack:
                raise ValueError("Unbalanced DSN while applying explicit net layers")
            stack.pop().end = match.end()
        else:
            if not stack:
                raise ValueError("DSN atom outside a scope")
            if token.startswith('"'):
                if len(token) < 2 or not token.endswith('"'):
                    raise ValueError("Unclosed DSN quoted atom")
                token = re.sub(r'\\(["\\])', r'\1', token[1:-1])
            stack[-1].atoms.append(token)
            if stack[-1].head == "place":
                stack[-1].atom_spans.append(match.span())
    if stack or len(roots) != 1 or roots[0].head != "pcb":
        raise ValueError("Explicit net layers require one complete pcb scope")
    return roots[0]


def apply_net_layers(text, spec):
    """Honor explicit net_rules[net].layers using each class circuit use_layer.

    Widths, clearances, use_via and other class attributes remain unchanged.
    Shared classes must declare the same layer set for every member, otherwise
    reject instead of silently restricting unrelated nets.
    """
    rules = spec.get("net_rules") or {}
    requested = {}
    for net, rule in rules.items():
        if not isinstance(rule, dict) or "layers" not in rule:
            continue
        if net == "default":
            raise ValueError("Routing layers must be declared for explicit nets, not default")
        layers = rule["layers"]
        if (not isinstance(layers, list) or not layers or
                any(not isinstance(layer, str) or not layer for layer in layers) or
                len(set(layers)) != len(layers)):
            raise ValueError("Explicit net layers must be a nonempty list of unique layer names: " + net)
        requested[net] = set(layers)
    if not requested:
        return text, []
    root = _layer_scope_tree(text)
    structures, networks = root.children_named("structure"), root.children_named("network")
    if len(structures) != 1 or len(networks) != 1:
        raise ValueError("Explicit net layers need one structure and one network scope")
    available = []
    for layer in structures[0].children_named("layer"):
        types = layer.children_named("type")
        if (len(layer.atoms) >= 2 and len(types) == 1 and
                [value.lower() for value in types[0].atoms[1:]] == ["signal"]):
            available.append(layer.atoms[1])
    for net, layers in requested.items():
        if not layers <= set(available):
            raise ValueError("Unknown or non-signal routing layer for " + net + ": " +
                             ", ".join(sorted(layers - set(available))))
    network = networks[0]
    declared = {node.atoms[1] for node in network.children_named("net") if len(node.atoms) >= 2}
    if set(requested) - declared:
        raise ValueError("Layer rule refers to an absent net: " + ", ".join(sorted(set(requested) - declared)))
    seen, edits, done = {}, [], []
    quote = lambda value: '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'
    for node in network.children_named("class"):
        if len(node.atoms) < 3:
            continue
        members = node.atoms[2:]
        selected = [net for net in members if net in requested]
        if not selected:
            continue
        wanted = requested[selected[0]]
        if len(selected) != len(members) or any(requested[net] != wanted for net in selected):
            raise ValueError("A shared DSN class needs identical explicit layers for every member: " + node.atoms[1])
        for net in selected:
            seen[net] = seen.get(net, 0) + 1
        ordered = [layer for layer in available if layer in wanted]
        directive = "(use_layer " + " ".join(quote(layer) for layer in ordered) + ")"
        circuits = node.children_named("circuit")
        if len(circuits) > 1:
            raise ValueError("Ambiguous multiple circuit scopes in class " + node.atoms[1])
        if circuits:
            circuit = circuits[0]
            existing = circuit.children_named("use_layer")
            if len(existing) > 1:
                raise ValueError("Ambiguous multiple use_layer rules in class " + node.atoms[1])
            if existing:
                edits.append((existing[0].start, existing[0].end, directive))
            else:
                edits.append((circuit.end - 1, circuit.end - 1, " " + directive))
        else:
            edits.append((node.end - 1, node.end - 1, " (circuit " + directive + ")"))
        done.extend(net + "@" + "+".join(ordered) for net in selected)
    if any(seen.get(net) != 1 for net in requested):
        raise ValueError("Every constrained net must have exactly one DSN class")
    for start, end, replacement in sorted(edits, reverse=True):
        text = text[:start] + replacement + text[end:]
    return text, done


def grow_polygon(coords, delta, steps=16):
    """Conservative outward offset of a Specctra polygon by delta: the convex hull of every vertex
    swept by a polygonal circle that circumscribes radius delta. Never smaller than the true
    offset; for a non-convex outline the hull is larger still. Keeps the input winding."""
    vals = [float(v) for v in coords.split()]
    pts = list(dict.fromkeys(zip(vals[0::2], vals[1::2])))
    if len(pts) < 3 or len(vals) % 2:
        raise ValueError("NPTH polygon needs at least three distinct vertices")
    r = delta / math.cos(math.pi / steps)
    cloud = sorted({(x + r * math.cos(2 * math.pi * k / steps), y + r * math.sin(2 * math.pi * k / steps))
                    for x, y in pts for k in range(steps)})

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower, upper = [], []
    for p in cloud:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    for p in reversed(cloud):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    hull = lower[:-1] + upper[:-1]  # counter-clockwise
    area = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(pts, pts[1:] + pts[:1]))
    if area < 0:
        hull.reverse()
    # Round away from the hull centre so rounding never shrinks the keepout.
    cx = sum(p[0] for p in hull) / len(hull)
    cy = sum(p[1] for p in hull) / len(hull)
    out = []
    for x, y in hull:
        rx = math.ceil(x * 1000) / 1000 if x >= cx else math.floor(x * 1000) / 1000
        ry = math.ceil(y * 1000) / 1000 if y >= cy else math.floor(y * 1000) / 1000
        out.append(f"{rx:g} {ry:g}")
    out.append(out[0])
    return " ".join(out)


def _num(v):
    return f"{round(float(v), 4):g}"


def prewire_block(t, spec, render_number=_num):
    """Build a (wiring ...) block from floorplan.json "prewires" (editor coordinates, mil).

    {"type": "protect", "wires": [{"net", "layer", "width", "points": [[x, y], ...]}],
     "vias": [{"net", "at": [x, y], "padstack": "via0"}]}
    "protect" keeps the copper fixed for the autorouter and writes it back to the session, so a normal
    import replaces the board copper with pre-route + routed copper together. Nets, layers and padstacks
    must already exist in the DSN; anything else is rejected instead of silently dropped.
    """
    pre = spec.get("prewires")
    if not pre:
        return "", 0, 0
    kind = pre.get("type", "protect")
    if kind not in ("protect", "fix"):
        raise ValueError(f"prewires.type must be protect or fix, not {kind!r}")
    dx, dy = dsn_offset(spec)
    # net name -> the token exactly as the DSN network spells it (quoted or not)
    nets = {}
    for raw in re.findall(r"\(net\s+(\"[^\"]+\"|'[^']+'|[^\s()]+)\s*\(pins", t):
        nets.setdefault(raw.strip("\"'"), raw)
    layers = set(re.findall(r"\(layer\s+(\S+)\s*\(type\s+\w+\)", t))
    padstacks = set(re.findall(r"\(padstack\s+(\S+)", t))

    def net_ref(net):
        if net not in nets:
            raise ValueError(f"prewire net {net!r} is not in the DSN network")
        return nets[net]

    def pt(p):
        x, y = float(p[0]), float(p[1])
        if not (math.isfinite(x) and math.isfinite(y)):
            raise ValueError("prewire coordinates must be finite")
        return f"{render_number(x + dx)} {render_number(y + dy)}"

    lines = []
    for w in pre.get("wires", []):
        if w["layer"] not in layers:
            raise ValueError(f"prewire layer {w['layer']!r} is not a DSN layer")
        width = float(w["width"])
        if not (width > 0 and math.isfinite(width)):
            raise ValueError("prewire width must be positive")
        pts = w["points"]
        if len(pts) < 2:
            raise ValueError("a prewire needs at least two points")
        coords = " ".join(pt(p) for p in pts)
        lines.append(f"    (wire (path {w['layer']} {render_number(width)} {coords})\n      (net {net_ref(w['net'])})\n      (type {kind})\n    )")
    for v in pre.get("vias", []):
        ps = v.get("padstack", "via0")
        if ps not in padstacks:
            raise ValueError(f"prewire via padstack {ps!r} is not in the DSN library")
        lines.append(f"    (via {ps} {pt(v['at'])}\n      (net {net_ref(v['net'])})\n      (type {kind})\n    )")
    nw, nv = len(pre.get("wires", [])), len(pre.get("vias", []))
    return "  (wiring\n" + "\n".join(lines) + "\n  )\n", nw, nv


def main(src, dst, spec_path, planes=None):
    spec = json.load(open(spec_path, encoding="utf-8"))
    if planes:  # caller override, e.g. "off" for routers that cannot connect to planes
        spec["dsn_planes"] = planes
    t = open(src, encoding="utf-8").read()
    t = strip_block(t, "(wiring")
    rules = spec["net_rules"]
    default = rules["default"]
    pair_w = pair_widths(spec)
    class_names = {}

    def class_rule(m):
        net = m.group(1)
        class_names[net] = net
        r = {**default, **({"width": pair_w[net]} if net in pair_w else {}), **(rules.get(net) or {})}
        # EasyEDA quotes net names with ' but declares no (string_quote '), so Freerouting would
        # look up a net literally named '$1N…' and silently drop the class rule -> use "…".
        return f"(class {net} \"{net}\"{m.group(2)}(rule\n        (width {r['width']})\n        (clearance {r['clearance']})\n      )"

    t, n = re.subn(r"\(class (\S+) (?:'[^']*'|\"[^\"]*\"|\S+)(\s*\(circuit\s*\(use_via via0\)\s*\)\s*)\(rule\s*\(width [\d.]+\)\s*\(clearance [\d.]+\)\s*\)", class_rule, t)
    t = re.sub(r"\(rule\(width [\d.]+\)\)", f"(rule(width {default['width']}))", t)
    t = re.sub(r"\(rule\(clear [\d.]+", f"(rule(clear {default['clearance']}", t)

    # Expand unconnected multi-layer circular NPTH/slot padstacks (+13.0 mil dia = +6.5 mil radius,
    # giving >= 6.5 + 6.3 = 12.8 mil = 0.325 mm > 0.30 mm EasyEDA Slot Region to Track clearance).
    connected_pins = set()
    for pm in re.finditer(r"\(pins\s+([^)]*)\)", t):
        for tok in pm.group(1).split():
            connected_pins.add(tok)
            if "-" in tok:
                connected_pins.add(tok.split("-", 1)[1])
    ps_pins = {}
    for pin_m in re.finditer(r"\(pin\s+(\S+)\s+(\S+)\s+[-\d.]+\s+[-\d.]+\)", t):
        ps_pins.setdefault(pin_m.group(1), []).append(pin_m.group(2))
    npth_padstacks = {
        ps for ps, pids in ps_pins.items()
        if ps != "via0" and pids and all(pid not in connected_pins for pid in pids)
    }
    npth_expanded = 0

    def expand_padstack(m):
        nonlocal npth_expanded
        ps = m.group(1)
        body = m.group(2)
        if ps not in npth_padstacks:
            return m.group(0)
        circular = "(shape(circle TopLayer " in body and "(shape(circle BottomLayer " in body
        # Oval slots (e.g. Type-C shell legs) are exported as polygons; they are Slot Regions too.
        polygonal = "(shape(polygon TopLayer " in body and "(shape(polygon BottomLayer " in body
        if not (circular or polygonal):
            return m.group(0)
        npth_expanded += 1
        new_body = re.sub(
            r"\(shape\(circle (\S+) ([\d.]+) 0 0\)\)",
            lambda sm: f"(shape(circle {sm.group(1)} {round(float(sm.group(2)) + 13.0, 2)} 0 0))",
            body,
        )
        new_body = re.sub(
            r"\(shape\(polygon (\S+) ([\d.]+) ([-\d.\s]+)\)\)",
            lambda sm: f"(shape(polygon {sm.group(1)} {sm.group(2)} {grow_polygon(sm.group(3), 6.5)}))",
            new_body,
        )
        return f"(padstack {ps}{new_body})"

    t = re.sub(r"\(padstack (\S+)(\s+(?:\(shape\([^)]+\)\)\s+)+)\)", expand_padstack, t)

    if spec.get("barrier"):
        hx = spec.get("board_half_x", spec.get("board_half"))
        hy = spec.get("board_half_y", spec.get("board_half"))
        dx, dy = dsn_offset(spec)
        cy = spec.get("board_center_y", 0)
        x0, x1 = spec["barrier"][0] + dx, spec["barrier"][1] + dx
        y0, y1 = cy - hy + dy, cy + hy + dy
        keepout = f"    (keepout \"isolation\" (rect signal {x0} {y0} {x1} {y1}))\n"
        t = t.replace("    (layer TopLayer", keepout + "    (layer TopLayer", 1)
        print(f"classes rewritten: {n}, keepout x=[{x0},{x1}] (DSN coords), npth expanded: {npth_expanded}")
    else:
        print(f"classes rewritten: {n}, no barrier keepout, npth expanded: {npth_expanded}")
    t, planes = declare_planes(t, spec)
    print(f"planes: {', '.join(planes) or 'none'}")
    if spec.get("diff_pairs"):
        t, gaps = apply_diff_pairs(t, spec, class_names)
        t, declared = declare_pairs(t, spec, class_names)
        widths = ", ".join(f"{k} {v}" for k, v in pair_w.items())
        print(f"diff pairs: width {widths or 'none'}; P-N gap {', '.join(gaps) or 'none'}; "
              f"declared {', '.join(declared) or 'none'}")
    t, constrained_layers = apply_net_layers(t, spec)
    if constrained_layers:
        print(f"net routing layers: {', '.join(constrained_layers)}")
    wiring, nw, nv = prewire_block(t, spec)
    if wiring:
        end = t.rstrip().rfind(")")
        t = t[:end] + wiring + t[end:]
        print(f"prewires: {nw} wires, {nv} vias ({spec['prewires'].get('type', 'protect')})")
    open(dst, "w", encoding="utf-8", newline="\n").write(t)


if __name__ == "__main__":
    main(*sys.argv[1:5])
