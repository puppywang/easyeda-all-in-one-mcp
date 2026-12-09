# Complete schematic snapshots for PCB analysis

`pcb_flow_analyze(refresh:true)` reads the schematic group belonging to the active/explicit PCB. It does not select the first project board.

The reader resolves `project.data[].pcb.uuid` and that board's complete `schematic.page[]`, opens each exact page through the existing bounded document helper, and verifies project/page identity. Native source COMPONENT IDs must match both public component enumeration and ID enumeration, including non-part primitives; this catches a page whose canvas has not finished loading. It then collects actual part pins, rechecks the page's components and source, rechecks group/page metadata, and restores the original document.

Only a complete result reaches the same-directory temporary-file/rename commit for `work/sch.json`. Its format remains an array. Each part adds a nonempty `pageUuid`; part and pin coordinates retain their original page-local values. Duplicate designators currently fail explicitly instead of silently collapsing multi-unit parts. No primitives, saves, PCB imports, floorplan changes, or router job artifacts are written.

Each part preserves its authored `name` and also exports `value`. An explicit scalar value takes priority. A complete `={key}` template is resolved only by an own scalar `otherProperty[key]` or the known `Manufacturer Part` → `manufacturerId` mapping; unresolved templates retain the authored name. Embedded templates, object values, inherited properties, and expressions are never evaluated. This lets consumers distinguish actual capacitance/part values from display templates.

`work/sch.snapshot.json` records the exact project, PCB, group, all page UUIDs/counts, page source hashes, and the resulting schematic-file SHA. Page source comparison retains all records and unknown fields except the three DOCHEAD export-session values; it is identified separately as `easyeda-schematic-records-v1` and does not change the PCB import fingerprint policy.

Missing pages, incomplete pins, identity changes, source changes, or failed document restoration return `ok:false, complete:false`, with explicit page coverage and whether the old file was preserved. Analysis exposes `schSnapshot`, `schematicComplete`, and a warning instead of calling that refresh complete. An I/O error after a complete data-file replacement explicitly reports `fileUpdated:true`; it never claims that the old file was retained in that case.

Public API reference: [SCH_PrimitiveComponent.getAll](https://prodocs.lceda.cn/cn/api/reference/pro-api.sch_primitivecomponent.getall.html). Its `allSchematicPages:true` flag only covers already loaded pages, so it is not used as evidence that the full group was read.

Targeted regression: `node --v8-pool-size=1 --test --test-concurrency=1 test/schematic-snapshot.test.mjs`.
