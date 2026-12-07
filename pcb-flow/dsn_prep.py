"""Inject design constraints into an EasyEDA-exported Specctra DSN before autorouting.

- drops any existing (wiring ...) so the router starts clean
- rewrites per-net class width/clearance from floorplan.json "net_rules"
- adds a copper keepout over the isolation barrier strip
EasyEDA DSN origin is the board's lower-left corner, so board-centre coords are shifted by board_half.
"""
import json, re, sys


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


def main(src, dst, spec_path):
    spec = json.load(open(spec_path, encoding="utf-8"))
    t = open(src, encoding="utf-8").read()
    t = strip_block(t, "(wiring")
    rules = spec["net_rules"]
    default = rules["default"]

    def class_rule(m):
        net = m.group(1)
        r = rules.get(net, default)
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
        if not ("(shape(circle TopLayer " in body and "(shape(circle BottomLayer " in body):
            return m.group(0)
        npth_expanded += 1
        new_body = re.sub(
            r"\(shape\(circle (\S+) ([\d.]+) 0 0\)\)",
            lambda sm: f"(shape(circle {sm.group(1)} {round(float(sm.group(2)) + 13.0, 2)} 0 0))",
            body,
        )
        return f"(padstack {ps}{new_body})"

    t = re.sub(r"\(padstack (\S+)(\s+(?:\(shape\([^)]+\)\)\s+)+)\)", expand_padstack, t)

    if spec.get("barrier"):
        hx = spec.get("board_half_x", spec.get("board_half"))
        hy = spec.get("board_half_y", spec.get("board_half"))
        x0, x1 = spec["barrier"][0] + hx, spec["barrier"][1] + hx
        keepout = f"    (keepout \"isolation\" (rect signal {x0} 0 {x1} {2 * hy}))\n"
        t = t.replace("    (layer TopLayer", keepout + "    (layer TopLayer", 1)
        print(f"classes rewritten: {n}, keepout x=[{x0},{x1}] (DSN coords), npth expanded: {npth_expanded}")
    else:
        print(f"classes rewritten: {n}, no barrier keepout, npth expanded: {npth_expanded}")
    open(dst, "w", encoding="utf-8", newline="\n").write(t)


if __name__ == "__main__":
    main(*sys.argv[1:4])
