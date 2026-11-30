"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const navigation = require("./dist/navigation.js");

const workload = {
  connection_id: "cluster", kind: "Deployment", namespace: "dev", name: "queue",
  images: ["registry/queue:2"], desired: 2, ready: 1, containers: ["queue-worker"],
  labels: { unlisted: "private-value" }, created_at: "0001-01-01T00:00:00Z",
};
const request = { connection_id: "cluster", kind: "Deployment", namespace: "dev", name: "queue", targets: [] };
const state = { settings: {}, connections: [{ id: "cluster" }], metrics: new Map(), workloadErrors: {}, workloads: [], route: { path: "/activity" }, activityRenderID: 1 };
const overview = {};
const requests = [];
const context = vm.createContext({
  state, navigation, URLSearchParams,
  html: value => String(value ?? "").replaceAll("<", "&lt;"),
  formatTime: value => value,
  AuthenticationRequired: class extends Error {},
  document: { getElementById: id => id === "workload-overview" ? overview : null },
  loadWorkloads: ids => { requests.push([...ids]); state.workloads = [workload]; },
  resourceReturnParams: () => ({}),
  openResourceScope: () => "/resources",
});
for (const file of ["12-workload-support", "20-topology", "39-workload-overview", "40-activity-shell"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "src/app", file + ".js"), "utf8"), context);
}

async function run() {
  await context.hydrateActivityContext(request, 1, "overview");
  assert.deepEqual(requests, [["cluster"]]);
  assert.match(overview.innerHTML, /queue-worker/);
  assert.match(overview.innerHTML, /1 of 2/);
  assert.match(overview.innerHTML, /No resource sample/);
  assert.doesNotMatch(overview.innerHTML, /0001-|private-value|Compose project/);

  const stopped = { connection_id: "docker", kind: "Container", name: "job", docker: { exit_code: 0, finished_at: "2026-10-19T12:00:00Z", mounts: [{ source: "/src", destination: "/data", read_only: true }] } };
  state.metrics.set(context.metricKey(stopped), { cpu_percent: 0, memory_bytes: 1048576 });
  const detail = context.workloadOverview(stopped, stopped);
  assert.match(detail, /Exit code<\/dt><dd><span>0</);
  assert.match(detail, /0.00%/);
  assert.match(detail, /1.00 MiB/);
  assert.match(detail, /\/src → \/data \(read-only\)/);
  assert.match(detail, /Finished/);

  assert.match(context.workloadOverview(request, null), /not found/);
  assert.match(context.workloadOverview(request, null, true), /Looking up/);
  state.workloadErrors.cluster = "discovery <unavailable>";
  assert.match(context.workloadOverview(request, null), /discovery &lt;unavailable/);
  const merged = context.workloadViewTabs({ ...request, targets: [request, stopped] }, "activity");
  assert.doesNotMatch(merged, />Overview<|>Metrics</);
  assert.match(merged, />Logs</);
  for (const [query, expected] of [["", "activity"], ["view=overview", "overview"], ["view=metrics", "metrics"], ["view=other", "activity"]]) {
    assert.equal(context.activityView(new URLSearchParams(query)), expected);
  }
  console.log("workload overview checks passed");
}
run().catch(error => { console.error(error); process.exitCode = 1; });
