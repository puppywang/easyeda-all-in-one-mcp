import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { makeSchematicUpdater, selectSchematicPcbTarget } from "../src/schematic-update.mjs";
import { makePageJobs } from "../src/page-jobs.mjs";

const project = { uuid: "project-a", data: [1, 2, 3].map(n => ({
  name: "board-" + n,
  pcb: { uuid: "pcb-" + n, parentProjectUuid: "project-a" },
  schematic: { uuid: "sch-" + n, page: [{ uuid: "page-" + n }] },
})) };
const activeSource = { documentType: 2, uuid: "page-3", parentProjectUuid: "project-a" };
const request = { projectUuid: "project-a", pcbUuid: "pcb-3", waitMs: 0, openTimeoutMs: 1000 };
function fixture({ active = activeSource, switchOnOpen = false, switchOnImport = false } = {}) {
  const state = { active: { ...active }, calls: [], clicks: 0 };
  const api = {
    dmt_Project: { getCurrentProjectInfo: async () => project },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ ...state.active }) },
    sch_Document: { save: async () => { state.calls.push(["save-sch", state.active.uuid]); return true; } },
    pcb_Document: {
      importChanges: async () => {
        state.calls.push(["import", state.active.uuid]);
        if (switchOnImport) state.active.uuid = "pcb-1";
        return true;
      },
      save: async () => { state.calls.push(["save-pcb", state.active.uuid]); return true; },
    },
    pcb_PrimitivePad: { getAll: async () => [{ net: "GND" }, { net: "GND" }, { net: "VCC" }] },
    pcb_PrimitiveComponent: { getAll: async () => [{}, {}] },
  };
  const window = { _EXTAPI_ROOT_: api };
  const document = { visibilityState: "visible", querySelectorAll: () => [
    { offsetParent: {}, innerText: "应用修改", click: () => { state.clicks++; } },
  ] };
  const context = vm.createContext({ window, document, JSON, Date, Promise, Math, String });
  const evalFn = async source => vm.runInContext("(" + source + ")()", context);
  const update = makeSchematicUpdater({
    evalFn, pageJobs: makePageJobs(evalFn), sleep: async () => {},
    openDocumentWait: async uuid => {
      state.calls.push(["open", uuid]);
      state.active = { documentType: 3, uuid: switchOnOpen ? "pcb-1" : uuid, parentProjectUuid: "project-a" };
      return { value: true, joined: false, seconds: 0 };
    },
  });
  return { update, state };
}

test("schematic from the third board resolves its paired PCB without a remembered or first PCB", () => {
  assert.equal(selectSchematicPcbTarget(project, activeSource).pcbUuid, "pcb-3");
});

test("exact target saves and imports only the third board in a three-board project", async () => {
  const f = fixture();
  const result = await f.update(request);
  assert.deepEqual(f.state.calls, [
    ["save-sch", "page-3"], ["open", "pcb-3"], ["import", "pcb-3"], ["save-pcb", "pcb-3"],
  ]);
  assert.equal(f.state.clicks, 1);
  assert.equal(result.projectUuid, "project-a");
  assert.equal(result.pcbUuid, "pcb-3");
  assert.equal(result.schematicPageUuid, "page-3");
  assert.equal(result.schematicSaved, true);
  assert.equal(result.totalPads, 3);
});

test("wrong project and a source from a different board stop before any write", async () => {
  for (const options of [{ ...request, projectUuid: "other" }, { ...request, pcbUuid: "pcb-1" }]) {
    const f = fixture();
    await assert.rejects(f.update(options), /projectUuid|another board/);
    assert.deepEqual(f.state.calls, []);
    assert.equal(f.state.clicks, 0);
  }
});

test("a switch while opening the PCB prevents import and modal confirmation", async () => {
  const f = fixture({ switchOnOpen: true });
  await assert.rejects(f.update(request), /Active document changed/);
  assert.deepEqual(f.state.calls, [["save-sch", "page-3"], ["open", "pcb-3"]]);
  assert.equal(f.state.clicks, 0);
});

test("a switch after import starts cannot confirm or save another board", async () => {
  const f = fixture({ switchOnImport: true });
  await assert.rejects(f.update(request), /Active document changed/);
  assert.deepEqual(f.state.calls, [["save-sch", "page-3"], ["open", "pcb-3"], ["import", "pcb-3"]]);
  assert.equal(f.state.clicks, 0);
});

test("already active PCB uses its saved schematic without opening or saving a remembered page", async () => {
  const f = fixture({ active: { documentType: 3, uuid: "pcb-3", parentProjectUuid: "project-a" } });
  const result = await f.update(request);
  assert.deepEqual(f.state.calls, [["open", "pcb-3"], ["import", "pcb-3"], ["save-pcb", "pcb-3"]]);
  assert.equal(result.schematicSaved, false);
  assert.equal(result.schematicPageUuid, null);
});
