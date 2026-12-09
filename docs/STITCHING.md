# Connected return vias: plan, apply, observe, and roll back

`pcb_flow_stitch` now plans against the current editor PCB and defaults to **`dryRun: true`**. A plan never creates copper or rebuilds pours. Applying a plan is a separate explicit tool call, which an authorized composite workflow can perform without another user confirmation.

This replaces the old `stitch.py` count/`x_range` implementation. A via placed near a surface pad may still be electrically disconnected when only the inner layers contain GND copper. The new tool can create a short, checked surface connection from the specified GND pad to its new through via.

## Floorplan specification

All positions, dimensions, widths, clearances, and search distances are in **mil** in the actual editor coordinate system. The real source outline is authoritative. A supplied `board_center_x/y` or `board_half_x/y` must agree with that outline.

The following example uses the USB hub's actual CV ground-pin convention; other boards must provide their own verified pin numbers.

```json
{
  "stitch": {
    "net": "GND",
    "planeLayers": [15, 16],
    "viaDiameter": 18,
    "holeDiameter": 8,
    "traceWidth": 10,
    "clearance": 6.05,
    "maxDistance": 60,
    "grid": 2,
    "targets": [
      { "id": "CV1-return", "ref": "CV1", "pad": "1", "connectPad": true },
      { "id": "CV2-return", "ref": "CV2", "pad": "1", "connectPad": true }
    ]
  }
}
```

The current pad must belong to `stitch.net`; a wrong, missing, or ambiguous pad stops planning. Pads are identified by both reference and pin number. Repeated shield pin numbers cannot be selected ambiguously.

Each target may override `traceWidth` and `maxDistance`, or supply `candidates: [{"x": ..., "y": ...}]`. Candidate coordinates remain bounded by the chosen actual pad or signal-via anchor. They are checked against the current geometry. Without explicit candidates, the tool searches a bounded local grid and tries a straight or one-bend connection.

Surface-pad targets require `connectPad: true`. A return via next to a differential signal layer transition can instead use:

```json
{
  "id": "signal-transition-return",
  "nearViaId": "CURRENT_SOURCE_VIA_ID",
  "connectPad": false,
  "maxDistance": 60
}
```

That ID must identify an existing via in the current PCB source. A return-via target still requires real filled contact to the requested GND plane layers.

Default connection width is at least **10 mil** and at least the current native track minimum or configured net width. Narrower widths require an explicit `traceWidth` and must satisfy native limits. The search never shrinks an entire batch to the manufacturing minimum. Via/drill defaults and min/max limits come from the active native via rule. Copper object clearances and the separate hole-to-hole clearance are both enforced in their own rule units. A missing native hole-to-hole rule requires an explicit `stitch.holeClearance`.

Optional `bodyClearance` adds spacing around physical component bodies; `edgeClearance` can increase the board-edge clearance. Neither option lowers a native constraint. Through vias are the only newly created via type. Ordinary targets cannot enter pads or component bodies. Buried vias and arbitrary unanchored via grids are outside this tool's contract. A reviewed GND exposed-pad connection can use the narrowly scoped target permission below; it does not enable a general thermal-via array.

## Explicit permission to share a GND exposed-pad via

A surface GND capacitor can use a newly created via inside one specifically named GND exposed pad when that point has been reviewed. Add the following field to that capacitor target and provide its explicit numeric `candidates`:

```json
{
  "id": "CV3-return",
  "ref": "CV3",
  "pad": "1",
  "connectPad": true,
  "traceWidth": 10,
  "throughPad": {
    "ref": "U1",
    "pad": "77",
    "allowComponentBody": true
  }
}
```

This permission requires `net: "GND"`, an unambiguous current SMD pad with no drill, and an explicit nonempty candidate list. The complete via copper circle, a 0.25 mil coordinate allowance and the curve approximation allowance must lie inside that exact pad's current copper shape. A centre point inside the pad is insufficient.

Only the via collision against that exact pad is exempted. `allowComponentBody: true` separately permits the via to occupy the body of that pad's actual owner. The permission does not exempt any other pad, body, hole, trace, via, region, or keepout, including other pads on the same component or the same GND net. Stub-line collision checks remain unchanged.

The plan's `throughPadProof` records the pad and component IDs, net/layer, footprint UUID, current pose and pad-geometry hash. Apply recollects and validates these through the complete source and geometry binding. A new via can serve both the capacitor return and the exposed pad; do not also create another thermal via at that position. Reusing a separately existing via is not implemented by this permission.

## Tool calls

First plan:

```json
{ "workDir": "E:/HomeProject/free-router/runs/usb3-hub-20261209/after-compact", "dryRun": true }
```

The result has `state: "planned"`, `executed: false`, `pass`, per-target diagnostics, `planPath`, and `planSha256`. `pass: true` means every requested target has a legal planned operation; it does not mean any operation was executed. A partial plan is retained for diagnosis and cannot be applied.

Apply the returned immutable plan and its hash:

```json
{
  "workDir": "E:/HomeProject/free-router/runs/usb3-hub-20261209/after-compact",
  "dryRun": false,
  "planPath": "RETURNED_PLAN_PATH",
  "planSha256": "RETURNED_64_CHARACTER_SHA256"
}
```

Before writing, the tool exports a new complete source backup, recollects current pads, footprints, rules and filled copper, regenerates the plan, and compares the design fingerprint and geometry hashes. A changed board, active PCB, component, footprint, rule, target specification, or poured result requires a new plan.

Keep the same MCP process open through apply and polling so the target-local focus-emulation lease stays active. An apply call can return a still-running transaction. Observe that same transaction:

```json
{
  "workDir": "E:/HomeProject/free-router/runs/usb3-hub-20261209/after-compact",
  "transactionId": "RETURNED_TRANSACTION_ID"
}
```

Only `state: "applied"` with `pass: true` is successful execution. `applying`, `rolling_back`, `dispatch_unknown`, and `status_unknown` are not completion. Do not submit another apply while a write outcome is uncertain. Polling reads the existing ledger and never creates another set of vias.

To explicitly undo a successful, unchanged transaction:

```json
{
  "workDir": "E:/HomeProject/free-router/runs/usb3-hub-20261209/after-compact",
  "transactionId": "RETURNED_TRANSACTION_ID",
  "planSha256": "ORIGINAL_PLAN_SHA256",
  "rollback": true
}
```

The tool checks the full post-apply source fingerprint before starting explicit rollback. A later user edit blocks that rollback; it is not discarded. A page reload loses the in-page transaction ledger. The durable intent, backup and receipt remain available for reconciliation, and the tool will not replay an uncertain operation to recreate a missing ledger.

## Geometry and validation

- PCB identity is the exact project UUID and PCB document UUID. There is no first-board fallback.
- Full raw source and its raw SHA are preserved. Design comparison uses `easyeda-pcb-dochead-v1`, excluding only the confirmed export-changing DOCHEAD `client`, `updateTime`, and `version`.
- Pads use current global SDK positions and rotations. Referenced footprint sources are collected through public APIs. An empty `getDocumentFootprintSources()` result triggers per-footprint public project-library exports, not an assumption that the board has no footprints.
- Named `.elibu` records and the checked PAD/POLY/FILL subset of native positional `.efoo` 1.8 records are supported. Footprint transforms must match every actual pad one-to-one by pin number and coordinate. Primitive IDs can be renumbered during export. Unproved transforms stop planning.
- The planner checks the actual outline, drilled holes, both-side body shapes, pads, existing lines/arcs, via diameters, copper fills/polylines, and copper keepouts. Unsupported copper text/image/teardrop geometry and unsupported physical source forms stop planning. Existing same-net traces are also protected from intersections that could cause the editor to split their IDs.
- Arc/Bezier curves have a 0.025 mil approximation allowance. SDK pad and verified footprint-transform uncertainty adds a conservative 0.25 mil obstacle allowance. SDK slot holes use an enclosing circle with offset allowance until their exact orientation is proven. Footprint mechanical FILL holes use their verified physical paths.
- Public filled-plane paths currently use 10 mil coordinates. The adapter converts them to mil and cross-checks them against the actual outline and their source POUR boundary. It uses filled copper, including its holes, rather than assuming that the POUR bounding rectangle is conductive.
- Before writing, native geometric DRC must be zero. Afterwards it must remain zero; no new connectivity error identity is accepted, even if the overall error count is unchanged. Specified pads and new vias must not remain in native connectivity errors.
- Every successful create records its own returned primitive ID immediately. The source check protects all previous records except export fields, ticket renumbering and derived POURED data. An unrelated copper or component edit is a failure.
- On failure, the tool deletes only its recorded, geometry-matching new line/via IDs, rebuilds planes and verifies the protected source and native DRC baseline. Unknown create outcomes or altered old copper produce `rollback_incomplete`; the tool never claims full recovery from an ID-only deletion.

The local search is deliberately bounded. It can report no legal site even when a larger reroute might create one. Failed targets include rejection reasons so a caller can supply reviewed candidate points, a suitable per-target width, or a separate layout change.

## Files and composite workflows

Source backups, captured geometry and immutable plans are written below `work/backups/<unique-id>/`. Transaction intents and the latest receipts are written atomically below `work/stitch-transactions/`.

Rebuild pours after importing the final routed SES, then create a fresh stitch plan. Importing another route replaces old standalone vias and lines, including earlier stitching; never reuse their plan afterwards.

The RC4 composite example now takes an optional `PCB_STITCH_CONFIG` JSON file containing this explicit `stitch` object. It plans only after route import, checks every target, applies the returned plan and polls to a verified terminal result. Without such a configuration it reports stitching as skipped. It never treats a dry-run as executed.

Public SDK references: [Via.create](https://prodocs.lceda.cn/en/api/reference/pro-api.pcb_primitivevia.create.html), [Line.create](https://prodocs.lceda.cn/en/api/reference/pro-api.pcb_primitiveline.create.html), [poured fills](https://prodocs.lceda.cn/en/api/reference/pro-api.ipcb_primitivepoured.getstate_pourfills.html), and [shape/source format](https://prodocs.lceda.cn/en/format/pcb/shape/).
