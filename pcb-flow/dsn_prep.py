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
    if spec.get("barrier"):
        hx = spec.get("board_half_x", spec.get("board_half"))
        hy = spec.get("board_half_y", spec.get("board_half"))
        x0, x1 = spec["barrier"][0] + hx, spec["barrier"][1] + hx
        keepout = f"    (keepout \"isolation\" (rect signal {x0} 0 {x1} {2 * hy}))\n"
        t = t.replace("    (layer TopLayer", keepout + "    (layer TopLayer", 1)
        print(f"classes rewritten: {n}, keepout x=[{x0},{x1}] (DSN coords)")
    else:
        print(f"classes rewritten: {n}, no barrier keepout")
    open(dst, "w", encoding="utf-8", newline="\n").write(t)


if __name__ == "__main__":
    main(*sys.argv[1:4])
