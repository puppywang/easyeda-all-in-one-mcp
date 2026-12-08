#!/usr/bin/env node
// Install a local Freerouting CLI build (e.g. the free-router fork) in place of the pinned release:
//
//   node pcb-flow/install_router.mjs <path to freerouting-cli(.exe)>   install / replace the local build
//   node pcb-flow/install_router.mjs --remove                          go back to the pinned release
//   node pcb-flow/install_router.mjs --status                          show what pcb-flow will run
//
// The build is copied to <routers dir>/freerouting-local/ with its version and SHA256 (local.json).
// FREEROUTING_CLI, when set, still wins over it.
import { installLocal, removeLocal, routerStatus } from "./routers.mjs";

const args = process.argv.slice(2);
const show = (st) => console.log(JSON.stringify(st, null, 2));
try {
  if (args[0] === "--remove") show(removeLocal("freerouting"));
  else if (args[0] === "--status" || args.length === 0) show(routerStatus("freerouting"));
  else show(installLocal("freerouting", args[0]));
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
