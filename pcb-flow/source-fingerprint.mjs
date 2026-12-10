// Ignore only the three export-session fields proved volatile in EasyEDA DOCHEAD.
// Raw source backups and their SHA-256 are kept separately from this versioned design fingerprint.
export const SOURCE_FINGERPRINT_STRATEGY = "easyeda-pcb-dochead-v1";

export function normalizePcbSource(source, expectedDocumentUuid) {
  if (typeof source !== "string" || source.length === 0) throw new Error("PCB source is empty.");
  const newline = source.indexOf("\n");
  let lineEnd = newline < 0 ? source.length : newline;
  if (source[lineEnd - 1] === "\r") lineEnd--;
  const line = source.slice(0, lineEnd);
  const separator = line.indexOf("||");
  if (separator < 0 || !line.endsWith("|")) throw new Error("PCB source lacks a supported DOCHEAD record.");
  let record, header;
  const body = line.slice(separator + 2, -1);
  try {
    record = JSON.parse(line.slice(0, separator).replace(/^\uFEFF/, ""));
    header = JSON.parse(body);
  } catch { throw new Error("PCB source DOCHEAD is not valid JSON."); }
  if (record?.type !== "DOCHEAD" || !header || Array.isArray(header) || header.docType !== "PCB" ||
      typeof header.uuid !== "string" || !header.uuid) {
    throw new Error("PCB source DOCHEAD must identify a PCB and its UUID.");
  }
  if (expectedDocumentUuid && header.uuid !== expectedDocumentUuid) {
    throw new Error("PCB source DOCHEAD UUID differs from the expected PCB.");
  }

  // Locate original top-level property slices instead of reserializing the object:
  // unknown fields, numeric literals, escaping, property order and whitespace stay byte-for-byte.
  const first = body.indexOf("{"), last = body.lastIndexOf("}");
  const parts = [];
  let start = first + 1, depth = 0, quoted = false, escaped = false;
  for (let i = start; i < last; i++) {
    const c = body[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    else if (c === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start, last));
  const seen = new Set();
  const keep = [];
  for (const part of parts) {
    const keyToken = part.match(/^\s*("(?:[^"\\]|\\.)*")\s*:/)?.[1];
    if (!keyToken) throw new Error("PCB source DOCHEAD has an unsupported property.");
    const key = JSON.parse(keyToken);
    if (seen.has(key)) throw new Error("PCB source DOCHEAD contains a duplicate property.");
    seen.add(key);
    if (key !== "client" && key !== "updateTime" && key !== "version") keep.push(part);
  }
  return line.slice(0, separator + 2) + body.slice(0, first + 1) + keep.join(",") +
    body.slice(last) + "|" + source.slice(lineEnd);
}

// Page helpers run as source strings. Both helpers receive exactly the same normalizer and policy.
export const SOURCE_FINGERPRINT_PRELUDE =
  "const pcbSourceHashStrategy = " + JSON.stringify(SOURCE_FINGERPRINT_STRATEGY) + ";\n" +
  "const normalizePcbSource = (" + normalizePcbSource.toString() + ");\n";
