"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

async function run() {
  const group = {
    key: JSON.stringify(["one", "gallery"]), project: "gallery", connectionID: "one", connection: "Lab",
    metricKeys: [], running: 0, stopped: 2, paused: 0, updates: 0, items: [],
    issues: { bad: { count: 0, names: [] }, warn: { count: 0, names: [] } },
  };
  const sleep = { project: "gallery", group: "routebell-gallery", state: "asleep", slept_at: "2026-11-30T00:00:00Z", can_wake: true };
  const connection = { id: "one", kind: "docker", mode: "direct", access_mode: "manage" };
  const state = {
    connections: [connection], route: { path: "/workloads", params: new URLSearchParams() },
    workloadRoutebell: new Map(), workloadRoutebellRequests: new Map(), workloadWakeRequests: new Map(),
    workloadRunningGroups: new Map([[group.key, group]]), workloadCollapsedGroups: new Set([group.key]),
    selectedWorkloads: new Set(["kept"]),
  };
  const notifications = [];
  const apiCalls = [];
  const refreshCalls = [];
  let status = [sleep];
  let statusError;
  let completeWake;
  let rejectWake;
  let handleAction;
  const context = vm.createContext({
    state, URLSearchParams, AuthenticationRequired: class extends Error {},
    html(value) { return value; },
    formatTime(value) { return value; },
    relativeTime() { return "2h ago"; },
    workloadGroupMetricCell() { return ""; },
    composeProjectName(workload) { return workload.docker?.compose_project; },
    toast(message, kind) { notifications.push([message, kind]); },
    registerActionHandler(_domain, _actions, handler) { handleAction = handler; },
    async api(requestPath, options) {
      apiCalls.push([requestPath, options]);
      if (options?.method === "POST") return new Promise((resolve, reject) => { completeWake = resolve; rejectWake = reject; });
      if (statusError) throw statusError;
      return { configured: true, groups: status };
    },
  });
  for (const file of ["10-workloads.js", "73-workload-actions.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "src/app", file), "utf8"), context);
  }
  context.updateWorkloadView = () => {};
  context.refreshWorkloads = (ids, options) => { refreshCalls.push([Array.from(ids), options.afterMutation]); };
  const render = () => context.workloadRunningHeader(group, 0);
  const wake = () => handleAction("wake-workload-project", { target: { dataset: { group: group.key } } });
  const load = () => context.loadWorkloadRoutebellConnection("one");
  const stopped = {
    platform: "docker", connection_id: "one", docker: { compose_project: "gallery", state: "exited", exit_code: 143 },
  };

  assert.doesNotMatch(render(), /Asleep|Wake project/);
  assert.equal(context.workloadLifecycleBucket(stopped), "terminal");
  await load();
  assert.equal(apiCalls[0][0], "/api/v1/connections/one/docker/routebell");
  assert.match(render(), /Asleep.*datetime="2026-11-30T00:00:00Z".*2h ago/);
  assert.equal(context.workloadLifecycleBucket(stopped), "dormant", "verified sleep groups unlabeled normal exits");
  assert.equal(context.workloadLifecycleBucket({ ...stopped, labels: { "com.docker.compose.oneoff": "true" } }), "terminal");
  assert.equal(context.workloadLifecycleBucket({ ...stopped, docker: { ...stopped.docker, exit_code: 1 } }), "terminal");
  assert.match(render(), /aria-expanded="false"[\s\S]*<\/button>\s*<button[^>]*data-action="wake-workload-project"/);
  group.issues.warn = { count: 1, names: ["worker"] };
  assert.match(render(), /data-action="wake-workload-project"[\s\S]*class="workload-group-health warn" title="1 warning · worker"/);
  group.issues.warn = { count: 0, names: [] };
  connection.access_mode = "view";
  assert.match(render(), /Asleep/);
  assert.doesNotMatch(render(), /Wake project/);
  await wake();
  assert.equal(apiCalls.length, 1, "view-only requests never submit");
  connection.access_mode = "manage";

  const waiting = wake();
  await wake();
  assert.equal(apiCalls.length, 2, "pending wake cannot be submitted twice");
  const [requestPath, request] = apiCalls[1];
  assert.equal(requestPath, "/api/v1/connections/one/docker/routebell/wake");
  assert.deepEqual(JSON.parse(request.body), { project: "gallery", group: "routebell-gallery" });
  assert.match(render(), /aria-disabled="true">Waking…/);
  status = [{ ...sleep, state: "starting" }];
  await load();
  assert.match(render(), /Waking…/, "an overlapping status refresh preserves the pending action");
  status = [sleep];
  rejectWake(new Error("Routebell could not be reached"));
  await waiting;
  assert.deepEqual(notifications.pop(), ["Could not wake gallery. Routebell could not be reached", "error"]);
  assert.match(render(), /aria-label="Wake project gallery" aria-disabled="false"><span class="workload-wake-label">Wake project<\/span><span class="workload-wake-compact">Wake<\/span>/);

  const succeeded = wake();
  completeWake({ ...sleep, state: "awake" });
  await succeeded;
  assert.doesNotMatch(render(), /Asleep|Wake project/);
  assert.match(render(), /aria-expanded="false"/);
  assert.deepEqual([...state.selectedWorkloads], ["kept"]);
  assert.deepEqual(refreshCalls, [[["one"], true]]);
  assert.equal(notifications.pop()[0], "gallery is awake.");

  status = [sleep, { ...sleep, group: "second", state: "awake" }];
  await load();
  assert.doesNotMatch(render(), /Asleep|Wake project/, "a shared Compose project has no single Routebell state");
  status = [sleep];
  await load();
  statusError = new Error("unavailable");
  await load();
  assert.doesNotMatch(render(), /Asleep|Wake project/, "status errors clear previous confirmation");
  console.log("Workload Routebell tests passed");
}

run().catch(error => { console.error(error); process.exitCode = 1; });
