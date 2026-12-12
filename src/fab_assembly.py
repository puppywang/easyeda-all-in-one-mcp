"""Audit EasyEDA Pro manufacturing exports. No ZIP extraction or edits to input files."""
import csv
import hashlib
import io
import json
import math
import re
import sys
import zipfile
from collections import Counter
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def table(raw, columns):
    encoding = "utf-16" if raw.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
    lines = raw.decode(encoding).splitlines(keepends=True)
    reader = csv.reader(lines, delimiter="\t" if "\t" in lines[0] else ",", strict=True)
    header = next(reader)
    require(set(columns) <= set(header) and len(header) == len(set(header)), "Unexpected BOM/CPL columns")
    start = reader.line_num
    rows = {}
    for row in reader:
        if not row:
            start = reader.line_num
            continue
        require(len(row) == len(header), "Malformed BOM/CPL row")
        entry = dict(zip(header, row))
        refs = [s.strip() for s in entry["Designator"].split(",")]
        qty = int(entry["Quantity"]) if "Quantity" in columns else 1
        require(len(refs) == qty, "Quantity differs from designator count: " + str(refs))
        for ref in refs:
            require(ref and ref not in rows, "Empty or duplicate designator: " + ref)
            rows[ref] = (entry, "".join(lines[start:reader.line_num]))
        start = reader.line_num

    def excluding(refs):
        result = lines[0] + "".join(line for ref, (_, line) in rows.items() if ref not in refs)
        if raw.startswith(b"\xfe\xff"):
            return b"\xfe\xff" + result.encode("utf-16-be")
        return result.encode("utf-8" if encoding == "utf-8-sig" and not raw.startswith(b"\xef\xbb\xbf") else encoding)
    return rows, excluding


def read_gerber(raw):
    layers = {}
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        probe = None
        for f in archive.infolist():
            ext = Path(f.filename).suffix.upper()
            is_probe = Path(f.filename).name == "FlyingProbeTesting.json"
            if not is_probe and ext not in (".GTP", ".GBP"):
                require("paste" not in Path(f.filename).name.lower(), "Unrecognized paste layer " + f.filename)
                continue
            require(f.file_size <= 32 * 1024 * 1024, "Oversized probe or paste data")
            if is_probe:
                require(probe is None, "Duplicate flying probe file")
                probe = json.loads(archive.read(f))
            else:
                side = "T" if ext == ".GTP" else "B"
                require(side not in layers, "Duplicate paste layer " + ext)
                text = archive.read(f).decode("ascii")
                declared = re.findall(r"^G04 Layer: (\w+)\*", text, re.M)
                expected = "TopPasteMaskLayer" if side == "T" else "BottomPasteMaskLayer"
                require(not declared or declared == [expected], "Conflicting paste layer header " + ext)
                layers[side] = text
    require(probe and probe.get("lengthUnit") == "mil", "Need FlyingProbeTesting.json in mil")
    require(layers, "No GTP/GBP layers found")
    return probe, layers


def openings(text):
    """Accept only explicit absolute linear commands. Preserve the exact spans for deletion."""
    require(text.strip().endswith("M02*"), "Truncated paste file")
    headers = set()
    apertures = {}
    selected = region = None
    for line in re.finditer(r"[^\r\n]+", text):
        token = line.group()
        if region is not None and token != "G37*" and not token.startswith("G01X"):
            raise ValueError("Unsupported command inside region")
        if token.startswith("G04 ") and token.endswith("*") and token.count("*") == 1:
            continue
        if token in ("%FSLAX45Y45*%", "%MOMM*%"):
            require(token not in headers, "Repeated paste header")
            headers.add(token)
        elif token == "G75*":
            continue
        elif token == "M02*":
            require(not text[line.end():].strip(), "Extra data after M02")
        elif m := re.fullmatch(r"%ADD(\d+)([ROC]),([\d.]+)(?:X([\d.]+))?\*%", token):
            code, shape, w, h = m.groups()
            require(code not in apertures and (shape == "C") == (h is None), "Ambiguous aperture")
            apertures[code] = float(w), float(h or w)
        elif m := re.fullmatch(r"G(?:54|01)D(\d+)\*", token):
            selected = apertures[m[1]]
        elif token == "G36*":
            start, region = line.start(), []
        elif token == "G37*":
            require(region and len(region) >= 4 and region[0] == region[-1], "Unclosed region")
            xs, ys = zip(*region)
            yield start, line.end(), ((min(xs)+max(xs))/2, (min(ys)+max(ys))/2), (max(xs)-min(xs), max(ys)-min(ys))
            region = None
        elif m := re.fullmatch(r"G01X(-?\d{1,9})Y(-?\d{1,9})D0([123])\*", token):
            require(len(headers) == 2, "Need absolute 4.5 mm paste coordinates")
            point = int(m[1])/1e5, int(m[2])/1e5
            if region is None:
                require(m[3] == "3" and selected, "Unsupported flash or track")
                yield line.start(), line.end(), point, selected
            else:
                require(m[3] == ("1" if region else "2"), "Unsupported multi-contour region")
                region.append(point)
        else:
            raise ValueError("Unsupported paste command: " + token[:72])
    require(region is None and len(headers) == 2, "Incomplete paste data")


def fields(probe, name, required):
    block = probe[name]
    keys = block["fields"]
    require(set(required) <= set(keys) and len(set(keys)) == len(keys), "Unexpected probe " + name)
    for row in block["rows"]:
        require(len(row) == len(keys), "Malformed probe " + name)
        yield dict(zip(keys, row))


def pcb_data(probe):
    parts = {}
    for c in fields(probe, "components", ["COMPONENT_NAME", "LAYER", "X_COORDINATE", "Y_COORDINATE", "ANGLE"]):
        ref = c["COMPONENT_NAME"]
        require(ref and ref not in parts and c["LAYER"] in ("T", "B"), "Ambiguous PCB component " + str(ref))
        parts[ref] = c
    pads = {}
    for p in fields(probe, "pins", ["PIN_NAME", "PIN_X", "PIN_Y", "LAYER", "PIN_TYPE", "PAD_SIZEX", "PAD_SIZEY"]):
        name = p["PIN_NAME"]
        owners = [name[:m.start()] for m in re.finditer("_", name) if name[:m.start()] in parts]
        require(len(owners) == 1 and p["LAYER"] in ("T", "B") and p["PIN_TYPE"] in ("SMD", "DIP"),
                "Ambiguous probe pin " + name)
        x, y = p["PIN_X"] * .0254, p["PIN_Y"] * .0254
        key = (p["LAYER"], x, y)
        value = (owners[0], name, p["PIN_TYPE"], p["PAD_SIZEX"] * .0254, p["PAD_SIZEY"] * .0254)
        # Plated slots can appear twice. Do not collapse repeated pin numbers at distinct locations.
        require(key not in pads or (value[2] == "DIP" and pads[key] == value), "Coincident probe pins: " + name)
        pads[key] = value
    require(parts and pads, "Empty PCB probe data")
    return parts, pads


def filter_paste(layers, pads, exclude, absent):
    stats, output, seen = {}, {}, set()
    buckets = {}
    for key in pads:
        side, x, y = key
        buckets.setdefault((side, math.floor(x), math.floor(y)), []).append(key)
    for side, text in layers.items():
        removed, outside_bom, keep = [], Counter(), []
        count = start = 0
        for a, b, (x, y), size in openings(text):
            count += 1
            matches = [key for i in range(math.floor(x)-1, math.floor(x)+2)
                       for j in range(math.floor(y)-1, math.floor(y)+2)
                       for key in buckets.get((side, i, j), []) if math.dist(key[1:], (x, y)) <= .1]
            require(len(matches) == 1, f"Review {side} paste at {x:.5f}, {y:.5f} mm: {len(matches)} pad candidates")
            key, = matches
            ref, pin, kind, w, h = pads[key]
            require(key not in seen, "Multiple openings on one pad: " + pin)
            seen.add(key)
            if ref in absent:
                outside_bom[ref] += 1
            if ref in exclude:
                # Only remove a single centred opening of compatible size. Never cut around an estimated part bbox.
                require(kind == "SMD" and min(size) > 0 and math.dist(key[1:], (x, y)) < min(w, h)/2
                        and math.hypot(*size) <= math.hypot(w, h) + .15, "Review paste geometry: " + pin)
                removed.append(dict(pin=pin, centerMm=[x, y]))
                keep.append(text[start:a])
                start = b
        keep.append(text[start:])
        filtered = "".join(keep)
        require(sum(1 for _ in openings(filtered)) == count-len(removed), "Filtered opening count mismatch")
        stats[side] = dict(openings=count, kept=count-len(removed), outsideBom=dict(outside_bom), removed=removed)
        output[side] = filtered.encode("ascii")
    missing = [p[1] for k, p in pads.items() if p[2] == "SMD" and k not in seen]
    require(not missing, "SMD pads without matching paste: " + ", ".join(missing[:12]))
    return stats, output


def audit(bom, cpl, gerber, assembly, report):
    bom_rows, _ = table(bom, ["Designator", "Quantity"])
    placements, filtered_cpl = table(cpl, ["Designator", "Mid X", "Mid Y", "Layer", "Rotation"])
    unlisted = placements.keys() - bom_rows.keys()
    report.update(bom=len(bom_rows), cpl=len(placements), cplOutsideBom=sorted(unlisted),
                  bomOutsideCpl=sorted(bom_rows.keys() - placements.keys()))
    probe, layers = read_gerber(gerber)
    parts, pads = pcb_data(probe)
    absent = parts.keys() - bom_rows.keys()
    smd = {p[0] for p in pads.values() if p[2] == "SMD"}
    holes = {p[0] for p in pads.values() if p[2] == "DIP"}
    report.update(pcb=len(parts), pcbOutsideBom=sorted(absent), throughHoleOnly=sorted(holes-smd), mixed=sorted(holes & smd))
    require(bom_rows.keys() <= parts.keys() and placements.keys() <= parts.keys(), "BOM/CPL contains unknown PCB references")
    for ref, (row, _) in placements.items():
        c = parts[ref]
        center = [float(row[k].removesuffix("mm")) for k in ("Mid X", "Mid Y")]
        pcb = [c[k]*.0254 for k in ("X_COORDINATE", "Y_COORDINATE")]
        require(row["Layer"] == c["LAYER"] and math.dist(center, pcb) <= .01
                and abs(math.remainder(float(row["Rotation"]) - c["ANGLE"], 360)) < .01, "Stale CPL placement: " + ref)
    exclude = set()
    if assembly is not None:
        dnp = set(assembly["dnp"])
        manual = set(assembly.get("manual", []))
        require(dnp == absent, "Explicit dnp must exactly match pcbOutsideBom")
        require(manual <= bom_rows.keys() and (manual or dnp), "Specify DNP or populated manual-solder references")
        report.update(dnp=sorted(dnp), manual=sorted(manual))
        exclude = dnp | manual
    report["paste"], masks = filter_paste(layers, pads, exclude, absent)
    missing = (smd & bom_rows.keys()) - placements.keys() - exclude
    require(not missing, "Populated SMD refs missing from CPL: " + ", ".join(sorted(missing)))
    if assembly is None:
        report["status"] = "review" if absent or report["bomOutsideCpl"] else "consistent"
        return {}
    result = filtered_cpl(exclude)
    remain, _ = table(result, ["Designator"])
    require(remain.keys() == placements.keys() - exclude, "Filtered CPL mismatch")
    report.update(status="derived", cplKept=len(remain), cplRemoved=sorted(placements.keys() & exclude))
    return {"BOM.csv": bom, "CPL.csv": result, **{("TopPaste.GTP" if k == "T" else "BottomPaste.GBP"): v for k, v in masks.items()}}


def main(request):
    report = {}
    try:
        inputs = {}
        for key in ("bom", "cpl", "gerber"):
            source = request["sources"][key]
            raw = Path(source["path"]).read_bytes()
            require(hashlib.sha256(raw).hexdigest() == source["sha256"], "Export changed on disk: " + key)
            inputs[key] = raw
        report["sourceSha256"] = {k: v["sha256"] for k, v in request["sources"].items()}
        outputs = audit(**inputs, assembly=request.get("assembly"), report=report)
        if outputs:
            report["files"] = {name: hashlib.sha256(raw).hexdigest() for name, raw in outputs.items()}
            with zipfile.ZipFile(request["output"], "x", zipfile.ZIP_DEFLATED) as bundle:
                for name, raw in outputs.items():
                    bundle.writestr(name, raw)
                bundle.writestr("audit.json", json.dumps(report, indent=2, ensure_ascii=False).encode("utf-8"))
            report["bundle"] = request["output"]
    except Exception as e:
        report.update(status="blocked", error=f"{type(e).__name__}: {e}")
    return report


if __name__ == "__main__":
    print(json.dumps(main(json.loads(sys.argv[1]))))
