"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const source = fs.readFileSync(require("node:path").join(__dirname, "src/app/10-workloads.js"), "utf8");
const imageChecks = fs.readFileSync(require("node:path").join(__dirname, "src/app/11-workload-image-checks.js"), "utf8");

async function run(watchtowerConnectionID, cached = [], params = new URLSearchParams()) {
  const calls = [];
  const state = {
    route: { path: "/workloads", params }, workloadRenderID: 0, workloadCachedConnections: new Set(cached),
    workloadPendingConnections: new Set(), workloadObservedAt: new Map(),
    workloadRoutebell: new Map(),
    workloads: [], metrics: new Map(), watchtowerConnectionID,
    connections: [{ id: "a" }, { id: "b" }, { id: "c" }],
  };
  const context = vm.createContext({ state, AuthenticationRequired: class extends Error {} });
  vm.runInContext(source, context);
  vm.runInContext(imageChecks, context);
  vm.runInContext(fs.readFileSync(require("node:path").join(__dirname, "src/app/15-workload-auto-updates.js"), "utf8"), context);
  Object.assign(context, {
    stopWorkloadStream() {}, async loadConnections() {},
    async loadCachedWorkloads(ids) { calls.push(["cache", ...ids]); },
    drawWorkloads() {}, updateWorkloadView() {},
    startWorkloadStream(_id, _preserve, ids) { calls.push(["stream", ...ids]); },
    loadWorkloadMetrics(_id, ids = []) { calls.push(["metrics", ...ids]); },
  });
  await context.renderWorkloads();
  return calls;
}

(async () => {
  assert.deepEqual(await run("b"), [["cache", "b"], ["stream", "b"]]);
  assert.deepEqual(await run("b", ["b"]), [["metrics", "b"]]);
  assert.deepEqual(await run(""), [["cache", "a", "b", "c"], ["stream", "a", "b", "c"]]);
  assert.deepEqual(await run("missing"), []);
  assert.deepEqual(await run("", [], new URLSearchParams({ update_history: "1" })), [], "history only loads connections");
  const actions = fs.readFileSync(require("node:path").join(__dirname, "src/app/73-workload-actions.js"), "utf8");
  let handler, rerenders = 0;
  const state = { watchtowerConnectionID: "b", filters: {}, workloadBrowseMode: "list" };
  vm.runInNewContext(actions, { state, registerActionHandler(_name, _actions, fn) { handler = fn; },
    async renderWorkloads() { rerenders++; } });
  await handler("clear-filters", {});
  assert.equal(state.watchtowerConnectionID, "");
  assert.equal(rerenders, 1);
  console.log("Workload discovery scope tests passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
