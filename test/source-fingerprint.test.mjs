import test from "node:test";
import assert from "node:assert/strict";
import { normalizePcbSource, SOURCE_FINGERPRINT_STRATEGY } from "../pcb-flow/source-fingerprint.mjs";

test("only the three volatile top-level DOCHEAD property slices are removed", () => {
  const kept = '"docType":"PCB","uuid":"pcb-2", "future": {"client":"nested","version":7,"n":90071992547409931234,"f":1.0000000000000000001,"s":"\\u003C,}x"}';
  const prefix = '{"type":"DOCHEAD","ticket":9}||{';
  const tail = '}|\r\n{"type":"LINE"}||{"client":"do not remove","updateTime":88,"version":"geometry-version","x":12.345}|\r\n';
  const source = prefix + '"client":"export-a",' + kept + ',"updateTime":1,"version":"1"' + tail;
  assert.equal(normalizePcbSource(source, "pcb-2"), prefix + kept + tail);
  assert.equal(SOURCE_FINGERPRINT_STRATEGY, "easyeda-pcb-dochead-v1");
});

test("missing volatile fields and property positions preserve all other bytes", () => {
  const kept = '"docType":"PCB","uuid":"pcb-2"';
  for (const fields of [kept, '"client":"a",' + kept, kept + ',"version":"3"',
    '"updateTime":1,' + kept + ',"client":"a","version":"3"']) {
    assert.equal(normalizePcbSource('{"type":"DOCHEAD"}||{' + fields + '}|', "pcb-2"),
      '{"type":"DOCHEAD"}||{' + kept + '}|');
  }
});

test("BOM, header formatting and body remain exact", () => {
  const source = '\uFEFF{ "type": "DOCHEAD" }||{ "docType" : "PCB", "client" : "a", "uuid" : "pcb-2" }|\n\nBODY';
  assert.equal(normalizePcbSource(source, "pcb-2"),
    '\uFEFF{ "type": "DOCHEAD" }||{ "docType" : "PCB", "uuid" : "pcb-2" }|\n\nBODY');
});

test("an unknown field remains significant, including raw numeric and escape forms", () => {
  const a = '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"pcb-2","future":1.0}|\n';
  const b = a.replace('"future":1.0', '"future":1.00');
  assert.notEqual(normalizePcbSource(a, "pcb-2"), normalizePcbSource(b, "pcb-2"));
});

test("malformed, duplicate and mismatched identities fail closed", () => {
  for (const source of [
    "not a document",
    '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"pcb-2","client":"a","client":"b"}|\n',
    '{"type":"DOCHEAD"}||{"docType":"SCH","uuid":"pcb-2"}|\n',
    '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"other"}|\n',
  ]) assert.throws(() => normalizePcbSource(source, "pcb-2"), /PCB source/);
});
