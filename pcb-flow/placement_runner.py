"""Run free-router's optimize/verify CLI with checked EasyEDA placement export.

The legacy fixture writer moves absolute pins inside library images. Newer
exports reuse local footprint images. Each instance has its own (place ...)
and editing a shared image would move unrelated instances. Keep this adapter
inside the isolated CLI worker, never change the installed router package.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sys

if os.environ.get("FREE_ROUTER_HOME"):
    sys.path.insert(0, os.environ["FREE_ROUTER_HOME"])
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dsn_prep import _layer_scope_tree
from free_router import calib
from free_router.dsn import read_dsn


def moved_anchor(x, y, move, offset):
    delta, old, new = move
    a = math.radians(delta)
    dx, dy = x + offset[0] - old.x, y + offset[1] - old.y
    return (new.x - offset[0] + dx * math.cos(a) - dy * math.sin(a),
            new.y - offset[1] + dx * math.sin(a) + dy * math.cos(a))


def number(value):
    if not math.isfinite(value):
        raise ValueError("Non-finite placement coordinate")
    return f"{value:.8f}".rstrip("0").rstrip(".") or "0"


def replace_places(text, moves, offset):
    """Return None for legacy DSNs without any named instances."""
    pcb = _layer_scope_tree(text)
    for u in pcb.children_named("resolution") + pcb.children_named("unit"):
        if u.atoms[1].lower() != "mil":
            raise ValueError("Placement verification requires mil DSN units")
    placements = pcb.children_named("placement")
    if len(placements) > 1:
        raise ValueError("Ambiguous DSN placement")
    if not placements:
        return None
    placement = placements[0]
    flip = any(f.atoms[1].lower() == "rotate_first" for c in placement.children_named("place_control")
               for f in c.children_named("flip_style"))
    edits, found = [], set()
    for component in placement.children_named("component"):
        for place in component.children_named("place"):
            a = place.atoms
            ref = a[1]
            if ref not in moves:
                continue
            if ref in found:
                raise ValueError(f"Ambiguous DSN placement for {ref}")
            found.add(ref)
            if place.children_named("lock_type") or place.children_named("fixed"):
                raise ValueError(f"Locked DSN placement for {ref}")
            if len(a) < 6 or a[4].lower() not in ("front", "back"):
                raise ValueError(f"Incomplete DSN placement for {ref}")
            move = moves[ref]
            x, y = moved_anchor(float(a[2]), float(a[3]), move, offset)
            sign = -1 if flip and a[4].lower() == "back" else 1
            rot = (float(a[5]) + move[0] * sign) % 360
            for index, value in ((2, x), (3, y), (5, rot)):
                edits.append((*place.atom_spans[index], number(value)))
    if not found:
        return None
    if found != set(moves):
        raise ValueError(f"Missing DSN placement for {sorted(set(moves) - found)}")
    for start, end, replacement in reversed(edits):
        text = text[:start] + replacement + text[end:]
    return text


def check_pads(raw, text, refs, offset, named):
    """Round-trip the emitted DSN and match each moved pad once, in editor mil."""
    pins = read_dsn(text)["pins"]
    checked, seen = 0, set()
    for comp in raw["comps"]:
        ref = comp["des"]
        if ref not in refs:
            continue
        if ref in seen or not comp["pins"]:
            raise ValueError(f"Cannot verify pads of {ref}")
        seen.add(ref)
        for p in comp["pins"]:
            hits = []
            for index, pin in enumerate(pins):
                if named and (pin["ref"] != ref or str(pin["pin"]) != str(p["n"])):
                    continue
                if (pin.get("net") or "") != (p.get("net") or ""):
                    continue
                error = math.hypot(pin["x"] + offset[0] - p["x"], pin["y"] + offset[1] - p["y"])
                # 0.1 mil editor anchors and 0.01 mil export rounding.
                if error <= 0.25:
                    hits.append((error, index))
            if not hits:
                raise ValueError(f"DSN pad mismatch after placement: {ref}.{p['n']} (limit 0.25 mil)")
            pins.pop(min(hits)[1])
            checked += 1
    if set(refs) != seen or (named and any(pin["ref"] in refs and pin["net"] for pin in pins)):
        raise ValueError("Incomplete DSN pad coverage for moved components")
    return checked


class VerifiedGeometry(calib.FixtureGeometry):
    def __init__(self, fixture):
        data = Path(fixture)
        self.dir = fixture
        self.raw = json.loads((data / "board.json").read_text(encoding="utf-8"))
        self.dsn = (data / "route_raw.dsn").read_text(encoding="utf-8")
        pins = read_dsn(self.dsn)["pins"]
        refs = {comp["des"] for comp in self.raw["comps"]}
        self.named = any(p["ref"] in refs for p in pins)
        if self.named:
            # Supply the CLI's unmatched-pin count using actual instances.
            # Retain the base writer for JSON/metadata, with no library edits.
            self.pin_ref = [p["ref"] if p["ref"] in refs else None for p in pins]
            self.pins = ()
        else:
            super().__init__(fixture)

    def write(self, dst, moves, board):
        for ref, (_, old, new) in moves.items():
            if old.fixed or old.side != new.side:
                raise ValueError(f"Fixed or side-changing component {ref}")
        offset = board.source["dsn_to_board_offset"]
        placed = replace_places(self.dsn, moves, offset)
        if moves and self.named and placed is None:
            raise ValueError("No matching instance in the named DSN for " + ", ".join(moves))
        super().write(dst, moves, board)
        path = Path(dst) / "route_raw.dsn"
        if placed is not None:
            path.write_text(placed, encoding="utf-8", newline="\n")
        raw = json.loads((Path(dst) / "board.json").read_text(encoding="utf-8"))
        count = check_pads(raw, path.read_text(encoding="utf-8"), moves, offset, placed is not None)
        proof = {"mode": "placement" if placed is not None else "legacy", "checkedPads": count,
                 "components": sorted(moves)}
        (Path(dst) / "placement-check.json").write_text(json.dumps(proof), encoding="utf-8")


def route_status(row, folder):
    """An SES may be written even when Freerouting exited with a kernel timeout."""
    reasons = []
    if row.get("error") or row.get("timed_out") or row.get("gate") is not True or row.get("unrouted") != 0:
        reasons.append("route error, timeout, gate failure or unrouted items")
    record = {"reasons": reasons}
    try:
        files = {}
        for name in ("router.log", "route.dsn", "route.ses"):
            data = (folder / name).read_bytes()
            if not data:
                reasons.append("empty " + name)
            files[name] = hashlib.sha256(data).hexdigest()
            if name == "router.log":
                log = data.decode("utf-8", errors="replace")
        record["artifactHashes"] = files
        if "artifactHashes" in row and files != row["artifactHashes"]:
            reasons.append("routing artifacts changed after verification")
        states = re.findall(r"\bJob\b[^\r\n]*?\bfinished(?:\s+with)?\s+state:\s*(\w+)", log, re.I)
        record["state"] = states[-1].upper() if states else None
        if record["state"] != "COMPLETED" or re.search(r"\bTIMED_OUT\b|completed with timeout", log, re.I):
            reasons.append("router completion not confirmed")
        result = re.findall(r"final score:.*?\((\d+) unrouted and (\d+) violations\)", log)
        if result:
            record["routerUnrouted"], record["routerViolations"] = map(int, result[-1])
            if any(int(s) for s in result[-1]):
                reasons.append("router reports unrouted items or violations")
        else:
            reasons.append("router final counts unavailable")
    except OSError as exc:
        reasons.append(str(exc))
    return record


def gate_decision(decision, failed, candidates):
    """A failed base makes every score comparison invalid. Do not record it in history."""
    for row in decision["rows"]:
        blocked = [name for name in ("base", row["id"]) if name in failed]
        if blocked:
            row.update(verdict="error", reasons=["incomplete or failed routing: " + ", ".join(blocked)])
    good = [r for r in decision["rows"] if r["verdict"] == "better"]
    counts = {c["id"]: len(c["moves"]) for c in candidates}
    for key in ("winner", "winner_small"):
        if key in decision:
            eligible = [r for r in good if key == "winner" or counts[r["id"]] <= decision["max_moves"]]
            decision[key] = min(eligible, key=lambda r: r["rank"])["id"] if eligible else None
    return decision


def guarded_decider(decide, out, expected, retained=None):
    def checked(base, candidates, *args, **kwargs):
        decision = decide(base, candidates, *args, **kwargs)
        failed = set()
        for layout in [base, *candidates]:
            if retained:
                layout["retainedPairs"] = retained[layout["id"]]
            name, rows = layout["id"], layout["routes"]
            if sorted(r["seed"] for r in rows) != list(range(1, expected + 1)):
                failed.add(name)
            for row in rows:
                proof = route_status(row, out / "routes" / name / f"s{row['seed']}")
                row.update(proof)
                if proof["reasons"]:
                    failed.add(name)
        return gate_decision(decision, failed, candidates)

    return checked


if __name__ == "__main__":
    from free_router import optimize
    from free_router.cli import main

    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--seeds", type=int, default=4)
    options, _ = parser.parse_known_args()
    calib.FixtureGeometry = VerifiedGeometry
    retained = None
    if os.environ.get("EASYEDA_MCP_RETAIN_PAIRS"):
        from placement_pairs import keep_on_prepare, read_pairs
        retained = read_pairs(options.out.parent, json.loads(os.environ["EASYEDA_MCP_RETAIN_PAIRS"]))
        calib.bench.prepare_dsn = keep_on_prepare(calib.bench.prepare_dsn, retained)
    optimize.decide = guarded_decider(optimize.decide, options.out, options.seeds, retained)
    # The CLI's overall timeout and the underlying 300 s per-seed limit are
    # independent. Only change the budget passed to this worker's router.
    original_route = calib.route_one

    def route_with_budget(cfg, case, *args, **kwargs):
        budget = int(os.environ.get("EASYEDA_MCP_SEED_TIMEOUT_SEC", "300"))
        return original_route(cfg, {**case, "timeout_s": budget}, *args, **kwargs)

    calib.route_one = route_with_budget
    sys.exit(main(sys.argv[1:]))
