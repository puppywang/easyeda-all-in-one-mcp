"""Keep a routed differential pair only on its exact, previously verified layout.

The base and each candidate choose independently under identical criteria.
No mixing copper from different seeds or accepting copper supplied by the caller.
"""
import hashlib
import json
import math
from pathlib import Path
import re

from dsn_prep import prewire_block


LAYERS = {"Top": "TopLayer", "Bottom": "BottomLayer"}


def choose_pairs(row, positives):
    if not row["mean"] or len(row["seeds"]) < 2:
        raise ValueError("Pair retention needs at least two fully verified seeds per layout")
    options = []
    for seed in row["seeds"]:
        if not seed["ok"]:
            raise ValueError("Cannot retain pairs from incomplete routing")
        pairs = [p for p in seed["pairCopper"] if p["p"] in positives]
        nets = {p[k] for p in pairs for k in ("p", "n")}
        if ({p["p"] for p in pairs} != set(positives) or len(pairs) != len(positives)
                or len(nets) != 2 * len(positives)):
            raise ValueError("Specify distinct positive nets of known, disjoint pairs")
        if any(p["padsP"] != p["padsN"] or p["padsP"] < 2 or p["deltaMm"] > p["budgetMm"] for p in pairs):
            continue
        traces = {n: seed["pairTraces"][n] for n in sorted(nets)}
        if any(t["vias"] or not t["segments"] or t["lengthMm"] <= 0 for t in traces.values()):
            continue
        layers = [{s[5] for net in (p["p"], p["n"]) for s in traces[net]["segments"]} for p in pairs]
        if any(len(v) != 1 or not v.issubset(LAYERS) for v in layers):
            continue
        lengths = {n: t["lengthMm"] for n, t in traces.items()}
        rank = (round(sum(lengths.values()), 3), max(p["deltaMm"] for p in pairs), seed["seed"])
        options.append((rank, {"seed": seed["seed"], "positiveNets": positives,
                               "lengthsMm": lengths, "sourceHashes": seed["artifactHashes"],
                               "segments": {n: t["segments"] for n, t in traces.items()}}))
    if not options:
        raise ValueError("No single verified seed has all requested pairs within budget on one outer layer each")
    return min(options, key=lambda t: t[0])[1]


def read_pairs(parent, request):
    from layout_quality import load_json, review

    run = request["run"]
    if not re.fullmatch(r"\d{8}-\d{6}-verify", run):
        raise ValueError("Expected a previous verification ID")
    path = parent / run
    doc = load_json(path / "optimize.json")
    if load_json(path / "base" / "floorplan.json").get("prewires"):
        raise ValueError("Cannot combine retained pairs and existing prewires")
    rows = {r["id"]: r for r in review(path, doc)["rows"]}
    result = {}
    for c in [doc["base"], *doc["candidates"]]:
        name = c["id"]
        if name != "base" and name not in request["variants"]:
            continue
        if c.get("retainedPairs") or not c.get("routes") or any(not seed.get("artifactHashes") for seed in c["routes"]):
            raise ValueError("Use an original verification with recorded hashes for all routes")
        result[name] = {"run": run, **choose_pairs(rows[name], request["positiveNets"])}
    if set(result) != {"base", *request["variants"]}:
        raise ValueError("Every requested variant must be present in the source verification")
    return result


def protected_dsn(raw, spec, keep):
    # A prepared DSN binds the footprint poses, stack, clearances and obstacles.
    if hashlib.sha256(raw).hexdigest() != keep["sourceHashes"]["route.dsn"]:
        raise ValueError("Prepared DSN differs from the retained pair source")
    text = raw.decode("utf-8")
    if spec.get("prewires") or re.search(r"\(wiring\b", text, re.I) or not text.rstrip().endswith(")"):
        raise ValueError("Expected a clean DSN before retaining pairs")
    wires = [dict(net=n, layer=LAYERS[layer], width=w, points=[[x, y], [u, v]])
             for n, items in keep["segments"].items() for x, y, u, v, w, layer in items]
    # Keep the SES grid even at large coordinate offsets. Six significant
    # figures can collapse a short segment or shift it into a nearby pad.
    def render(v):
        return f"{v:.8f}".rstrip("0").rstrip(".")
    block, _, _ = prewire_block(text, {**spec, "prewires": {"type": "protect", "wires": wires}}, render)
    end = text.rfind(")")
    return text[:end] + block + text[end:]


def keep_on_prepare(prepare, selections):
    def wrapped(cfg, fixture, dst, planes=None):
        result = prepare(cfg, fixture, dst, planes)
        key = Path(fixture).name
        spec = json.loads((Path(fixture) / "floorplan.json").read_text(encoding="utf-8"))
        target = Path(dst)
        updated = protected_dsn(target.read_bytes(), spec, selections[key])
        target.write_text(updated, encoding="utf-8", newline="\n")
        return result
    return wrapped


def covered(segment, others, tol=0.002):
    """Same centreline, layer and width. A session may reverse or split wires."""
    x, y, u, v, w, layer = segment
    size = math.hypot(u - x, v - y)
    if size == 0:
        return False
    dx, dy = (u - x) / size, (v - y) / size
    spans = []
    for a, b, c, d, width, side in others:
        if layer != side or abs(w - width) > 1e-6:
            continue
        if max(abs((a-x)*dy - (b-y)*dx), abs((c-x)*dy - (d-y)*dx)) > tol:
            continue
        spans.append(sorted(((a-x)*dx + (b-y)*dy, (c-x)*dx + (d-y)*dy)))
    end = 0
    for lo, hi in sorted(spans):
        if lo > end + tol:
            break
        if hi <= end:
            continue
        end = hi
        if end >= size - tol:
            return True
    return False


def changed_nets(keep, traces):
    changed = []
    for net, before in keep["segments"].items():
        trace = traces.get(net)
        if (not trace or trace["vias"] or abs(keep["lengthsMm"][net] - trace["lengthMm"]) > 0.002
                or not all(covered(s, trace["segments"]) for s in before)
                or not all(covered(s, before) for s in trace["segments"])):
            changed.append(net)
    return changed
