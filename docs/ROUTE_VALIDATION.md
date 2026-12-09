# USB endpoint-path validation before route import

This is an optional acceptance policy for the five-channel USB hub used to exercise the routing integration. It supplements process completion, zero unrouted connections, the DSN/SES-bound physical-violation difference, and the unchanged live-PCB guard. It does not replace any of those gates or final native editor DRC.

Existing calls and immutable jobs without this policy retain their previous behavior. A completed legacy job cannot acquire a policy by supplying a new sidecar.

## Declare the policy before starting the job

Add this to the new work directory's floorplan, before calling pcb_flow_autoroute:

~~~json
{
  "route_validation": {
    "schema": "usb3-route-validation-policy/v1",
    "required": true,
    "mappingPath": "/private/final-differential-pair-map.json",
    "boardThicknessMm": 1.6,
    "minTraceWidthMil": 5,
    "widthToleranceMil": 0.01,
    "usb2MaxSkewMm": 0.254,
    "superSpeedMaxSkewMm": 0.127,
    "txChannelMaxSkewMm": 0.127
  }
}
~~~

The mapping must contain exactly 20 unique pair groups, 40 distinct nets, and the expected five channels: two TX segments, one RX pair, and one USB2 pair per channel. HSD0 has separate A and B connector destinations, producing 21 endpoint comparisons. Every endpoint ref/pin/net must match the current board snapshot. Each frozen differential rule must match its USB2 or SuperSpeed budget. Before/after TX segments must meet opposite pins of one AC capacitor per polarity.

These acceptance limits are fixed by this version of the profile; a different value is rejected. The 0.01 mil width tolerance preserves the existing independent copper-audit convention. Board thickness is an explicit geometric barrel length.

Call autoroute with doImport:false. After DSN preparation and before starting the router, the MCP captures board.json, sch.json, floorplan.json and the mapping bytes. Saving the new job writes these and the exact prepared DSN into a separate validation directory using exclusive creation. The original job records the normalized policy and its SHA.

A required policy blocks automatic import even if ordinary routing gates pass. The result has:

- importGate.pass:false and reason code INDEPENDENT_VALIDATION_REQUIRED.
- job.file and job.sha256: the original immutable routing request.
- job.validation.workDir and job.validation.inputs: frozen auditor inputs.
- validation.required:true and the policy SHA.

A timeout, abnormal kernel state, physical-evidence failure or unrouted count still fails independently.

## Generate independent reports from frozen inputs

The layered report schema is private-usb-hub-layered-paths-v1. It binds board, DSN, schematic, floorplan, SES and mapping SHA-256 hashes. The copper report schema is private-usb-hub-route-audit-v1 and binds board, DSN, schematic, floorplan and SES hashes.

For the private USB-hub auditors, pass the original job's validation.workDir as --work, artifacts.sesPath as --ses, and validation.inputs.mapping.file as the layered auditor's --mapping. Choose new output names outside the immutable job directory. Neither the original live work directory nor a later prepared DSN is an acceptable substitute.

The importer rechecks each report file SHA, all input hashes, the mapping identity and coverage, and the actual data:

- Every path starts and ends at the mapped ref/pin on the expected landing layer and at the frozen native pin position, on the correct net.
- Nodes and edges form one connected chain. Layer changes must identify an ordinary via or the same plated component pin. Each barrel length must match the frozen board thickness.
- Planar length, barrel length, total length, ordinary-via count and plated-pin count are recomputed from the path edges and cross-checked against reported totals and transition details.
- Each USB2 P/N path has at most 0.254 mm geometric skew; each SuperSpeed P/N path has at most 0.127 mm. Their ordinary-via and plated-pin barrel counts must match separately.
- HSD0 A and B are checked independently. There is no additional A-versus-B absolute-length or four-path-spread constraint.
- The two actual TX segments are summed for each of the five channels. Each full channel must remain within 0.127 mm, with matching transition types.
- Global copper must have no unrouted entries, no thin-trace entries, and a finite minimum width meeting the frozen width limit/tolerance.

The gate does not treat external pass/checks booleans as authority. Total-net copper skew is not used as a substitute for endpoint paths, particularly on branched HSD0.

This validates the independent graph's geometric measurements and their artifact bindings. The graph uses copper contact tolerances and pad bounds; it is not an electromagnetic solver. Equal AC-capacitor package delay is an existing board-design assumption verified separately. Exact physical violation evidence and the final native DRC remain required.

## Bind the reports to the original job

The sidecar has this structure:

~~~json
{
  "schema": "usb3-route-validation/v1",
  "jobSha256": "original-job-sha",
  "policySha256": "frozen-policy-sha",
  "target": {
    "projectUuid": "original-project",
    "documentUuid": "original-pcb"
  },
  "sourceFingerprint": {
    "strategy": "easyeda-pcb-dochead-v1",
    "sha256": "original-design-fingerprint"
  },
  "inputDsnSha256": "original-dsn-sha",
  "outputSesSha256": "original-ses-sha",
  "reports": {
    "layered": { "path": "/private/layered-report.json", "sha256": "report-sha" },
    "copper": { "path": "/private/copper-report.json", "sha256": "report-sha" }
  }
}
~~~

The private build-route-validation.mjs helper loads the original job using its returned SHA, verifies both reports and all numeric gates, verifies the ordinary router gate, then writes one new sidecar with wx. It never edits the job or connects a browser. Failed reports produce no sidecar.

After reviewing the concrete measurements, invoke the existing import tool:

~~~json
{
  "jobPath": "/private/original/route-job.json",
  "jobSha256": "original-returned-job-sha",
  "validationPath": "/private/reviewed-route-validation.json",
  "validationSha256": "original-reviewed-sidecar-sha",
  "keepExisting": false
}
~~~

Only the two validation fields are added to pcb_flow_import_routing. The importer re-reads the frozen inputs, original routing files, sidecar and both reports before any SDK operation. The subsequent SES proof also carries the validated policy/report hashes. The original project, document and full source fingerprint are checked again before clearing/importing copper.

The result includes imported.validation with the bound report paths/hashes, recomputed pair/channel measurements and copper result. A changed report, job, input, sidecar or live PCB is rejected; it is never repaired or upgraded automatically.

## Focused verification

~~~text
node --v8-pool-size=1 --test --test-concurrency=1 test/route-validation.test.mjs test/route-job.test.mjs test/route-evidence.test.mjs test/router-completion.test.mjs test/routing-safety.test.mjs
~~~

The tests include independent A/B lengths, the observed HSD0/HSD1/SSRX2 failure magnitudes, two individually passing AC segments whose total TX skew fails, spoofed booleans/counts, missing endpoints, changed hashes, rejected dispatch and legacy behavior.

The private test-route-validation-existing.mjs helper reads full-route-01's original job/reports, constructs a temporary fixture with a nonexistent project/PCB identity, and checks the known physical-path rejection. It changes only fixture copies of the policy-bearing floorplan hash; all physical measurements remain unchanged. It confirms original file hashes, deletes the temporary fixture, and cannot make the historical job importable.
