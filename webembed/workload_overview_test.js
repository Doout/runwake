"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const navigation = require("./dist/navigation.js");

const workload = {
  connection_id: "cluster", kind: "Deployment", namespace: "dev", name: "queue",
  images: ["registry/queue:2"], desired: 2, ready: 1, containers: ["queue-worker"],
  labels: { unlisted: "private-value", "homepage.href": "https://kubernetes.example" }, created_at: "0001-01-01T00:00:00Z",
};
const request = { connection_id: "cluster", kind: "Deployment", namespace: "dev", name: "queue", targets: [] };
const state = { settings: {}, connections: [{ id: "cluster" }], metrics: new Map(), selectedWorkloads: new Set(), workloadErrors: {}, workloads: [], route: { path: "/activity" }, activityRenderID: 1 };
const overview = {};
const requests = [];
let dispatchWorkloadAction;
const context = vm.createContext({
  state, navigation, URL, URLSearchParams, AbortController,
  html: value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
  formatTime: value => value,
  AuthenticationRequired: class extends Error {},
  document: { getElementById: id => id === "workload-overview" ? overview : null },
  loadWorkloads: ids => { requests.push([...ids]); state.workloads = [workload]; },
  resourceReturnParams: () => ({}),
  openResourceScope: () => "/resources",
  registerActionHandler(domain, actions, handler) {
    assert.equal(domain, "workloads");
    assert.ok(actions.includes("open-workload-preview"));
    dispatchWorkloadAction = handler;
  },
});
for (const file of ["10-workloads", "11-workload-image-checks", "12-workload-support", "14-workload-image-updates", "15-workload-auto-updates", "16-container-route-links", "20-topology", "39-workload-overview", "40-activity-shell", "73-workload-actions"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "src/app", file + ".js"), "utf8"), context);
}

async function run() {
  await context.hydrateActivityContext(request, 1, "overview");
  assert.deepEqual(requests, [["cluster"]]);
  assert.match(overview.innerHTML, /queue-worker/);
  assert.match(overview.innerHTML, /1 of 2/);
  assert.match(overview.innerHTML, /No resource sample/);
  assert.doesNotMatch(overview.innerHTML, /0001-|private-value|Compose project|Image comparison|kubernetes\.example/);
  const clusterRow = context.workloadRow(workload);
  assert.doesNotMatch(clusterRow, /kubernetes\.example|workload-tree|workload-routes/);
  assert.match(clusterRow, /colspan="3" headers="inventory-location inventory-state"[^>]*>.*Deployment.*dev.*1\/2 ready/);
  assert.match(clusterRow, /data-action="open-workload-preview" aria-haspopup="dialog" aria-label="Preview queue" title="Preview queue"/);
  const quotedRow = context.workloadRow({ ...workload, name: 'queue "worker"' });
  assert.match(quotedRow, /aria-label="Preview queue &quot;worker&quot;" title="Preview queue &quot;worker&quot;"/);
  const trigger = {
    closest(selector) {
      assert.equal(selector, "[data-workload]");
      return { dataset: { workload: clusterRow.match(/ data-workload="([^"]+)"/)[1] } };
    },
  };
  let opened;
  context.openWorkloadPreview = (target, source) => { opened = [target, source]; };
  await dispatchWorkloadAction("open-workload-preview", { target: trigger });
  assert.equal(opened[0].connection_id, "cluster");
  assert.equal(opened[0].kind, "Deployment");
  assert.equal(opened[0].namespace, "dev");
  assert.equal(opened[0].name, "queue");
  assert.equal(opened[1], trigger);

  const stopped = { connection_id: "docker", platform: "docker", kind: "Container", name: "job", docker: { exit_code: 0, finished_at: "2026-10-19T12:00:00Z", mounts: [{ source: "/src", destination: "/data", read_only: true }] } };
  state.metrics.set(context.metricKey(stopped), { cpu_percent: 0, memory_bytes: 1048576 });
  const detail = context.workloadOverview(stopped, stopped);
  assert.match(detail, /Exit code<\/dt><dd><span>0</);
  assert.match(detail, /0.00%/);
  assert.match(detail, /1.00 MiB/);
  assert.match(detail, /\/src → \/data \(read-only\)/);
  assert.match(detail, /Finished/);
  assert.match(detail, /No local image change evidence available/);
  assert.doesNotMatch(context.workloadRow(stopped), /Image differs/);

  const managedStop = {
    ...stopped, state: "exited · unhealthy", severity: "error",
    docker: { ...stopped.docker, state: "exited", exit_code: 143, stop_reason: "runwake", wake_manager: "routebell" },
  };
  context.relativeTime = value => value;
  assert.match(context.workloadRow(managedStop), /workload-state-label other"[^>]*>Stopped<\/span>.*Exit code 143/);
  assert.match(context.workloadRow(managedStop), /Open logs for job/);
  assert.match(context.workloadRow(managedStop), /data-action="open-workload-preview"[^>]*aria-label="Preview job"/);
  assert.match(context.workloadRow(managedStop), /data-workload-metric-inactive="true"/);
  assert.doesNotMatch(context.workloadRow(managedStop), /0\.00%|1\.00 MiB/);
  assert.match(context.activityMetaHTML(managedStop, null, managedStop), /class="status other">Stopped<\/span>/);
  assert.match(context.workloadOverview(managedStop, managedStop), /Stopped by Runwake/);
  assert.match(context.workloadOverview(managedStop, managedStop), /Wake manager<\/dt><dd><span>Routebell/);

  const serviceStop = {
    ...managedStop, docker: { ...managedStop.docker, stop_reason: undefined, restart_policy: "always" },
  };
  assert.match(context.workloadRow(serviceStop), /workload-state-label other"[^>]*>Stopped<\/span>/);
  assert.match(context.workloadOverview(serviceStop, serviceStop), /Restart policy<\/dt><dd><span>always/);
  assert.doesNotMatch(context.workloadOverview(serviceStop, serviceStop), /Stopped by Runwake|Sleeping/);

  const paused = { ...stopped, state: "paused · unhealthy", ready: 1, desired: 1, docker: { state: "paused" } };
  const pausedMeta = context.activityMetaHTML(paused, null, paused);
  assert.match(pausedMeta, /class="status other">Paused<\/span>/);
  assert.doesNotMatch(pausedMeta, /1\/1 ready/);

  const running = {
    ...stopped, name: "queue", connection: "Production", state: "running",
    docker: { state: "running", image_update: {
      source: "local_tag", reference: "registry/queue:stable", running_id: "sha256:running", available_id: "sha256:available",
    } },
  };
  const unhealthy = { ...running, docker: { state: "running", health: "unhealthy" } };
  assert.match(context.workloadRow(unhealthy), /workload-state-label warn"[^>]*>Unhealthy</);
  assert.match(context.workloadRow({ ...running, state: "running · unhealthy" }), />Unhealthy</);
  assert.match(context.workloadRow({ ...running, severity: "warning" }), />Running</);
  const row = context.workloadRow(running);
  assert.match(row, /class="workload-image-update"[^>]*>Local tag differs<\/span>/);
  assert.match(row, /class="workload-scope">Production/);
  const comparison = context.workloadOverview(running, running);
  assert.match(comparison, /At workload discovery, the local tag pointed to a different image on this Docker host/);
  assert.match(comparison, /Local tag<\/dt><dd><span>registry\/queue:stable/);
  assert.match(comparison, /Container image ID<\/dt><dd><span>sha256:running/);
  assert.match(comparison, /Local tag image ID<\/dt><dd><span>sha256:available/);

  const routed = { ...running, labels: {
    "homepage.href": "https://queue.example/dashboard?view=jobs&mode=live",
    "traefik.http.routers.queue-api.rule": "Host(`queue-api.example`) && PathPrefix(`/api`)",
    "traefik.http.routers.queue-api.tls": "true",
  } };
  const routedRow = context.workloadRow(routed);
  assert.match(routedRow, /href="https:\/\/queue\.example\/dashboard\?view=jobs&amp;mode=live"[^>]* target="_blank" rel="noopener noreferrer"><span>queue\.example\/dashboard<\/span>/);
  assert.match(routedRow, /class="workload-more-routes" href="#\/activity\?[^"]*view=overview[^"]*"[^>]*>\+1<\/a>/);
  assert.match(routedRow, /class="workload-select-control".*data-select-workload=/);
  assert.match(routedRow, /class="workload-logs-link"/);
  assert.match(routedRow, /Local tag differs/);
  assert.match(routedRow, /<td class="workload-identity[^>]*">[^]*?<\/td>\s*<td class="workload-state">[^]*?<\/td>\s*<td class="workload-location"[^>]*>[^]*?<\/td>\s*<td class="workload-routes">[^]*?<\/td>\s*<td class="workload-updates">/);
  assert.equal((routedRow.match(/<td\b/g) || []).length, 9);
  assert.doesNotMatch(routedRow, /queue-api\.example/);
  const routesOverview = context.workloadOverview(routed, routed);
  assert.match(routesOverview, /<h2>Routes<\/h2>/);
  assert.match(routesOverview, /href="https:\/\/queue-api\.example\/api"/);
  assert.match(routesOverview, />https:\/\/queue\.example\/dashboard\?view=jobs&amp;mode=live</);
  const unsafeRoute = { ...running, labels: { "homepage.href": "javascript:alert(1)" } };
  assert.doesNotMatch(context.workloadRow(unsafeRoute), /workload-route-link|javascript:/);
  assert.doesNotMatch(context.workloadOverview(unsafeRoute, unsafeRoute), /<h2>Routes<\/h2>|javascript:/);

  const checkedContainer = { ...running, uid: "b".repeat(64), images: ["ghcr.io/app/queue:stable"] };
  state.connections.push({ id: "docker", kind: "docker", mode: "direct" });
  assert.match(context.workloadRow(checkedContainer), /ghcr.io\/app\/queue:stable/);
  assert.match(context.workloadRow(checkedContainer), /Not checked · At discovery/);
  const registryOnly = { ...checkedContainer, docker: { state: "running" } };
  assert.match(context.workloadRow(registryOnly), /class="workload-image-status"[^>]*>Not checked</);
  assert.match(context.workloadOverview(checkedContainer, checkedContainer), />Not checked</);
  const { key } = context.workloadImageCheckIdentity(checkedContainer);
  const registryResult = {
    status: "update_available", source: "registry", registry_host: "ghcr.io",
    reference: "ghcr.io/app/queue:stable", checked_at: "2026-11-29T14:00:00Z",
    running_id: "sha256:one", registry_id: "sha256:two",
  };
  state.workloadImageCheckResults = new Map([[key, { uids: new Set([checkedContainer.uid]), result: registryResult }]]);
  assert.match(context.workloadRow(checkedContainer), />New build<\/span>/);
  assert.doesNotMatch(context.workloadRow({ ...checkedContainer, uid: "c".repeat(64) }), />New build<\/span>/);
  const checkedOverview = context.workloadOverview(checkedContainer, checkedContainer);
  assert.match(checkedOverview, /Registry check<\/dt><dd><span>New build/);
  assert.match(checkedOverview, /Registry source<\/dt><dd><span>ghcr.io/);
  assert.match(checkedOverview, /Registry image config ID<\/dt><dd><span>sha256:two/);
  assert.match(checkedOverview, /On this Docker host|on this Docker host/);
  registryResult.status = "current";
  registryResult.newer_tag = "v3";
  assert.match(context.workloadRow(checkedContainer), /stable → v3 · Tag current/);
  assert.match(context.workloadRow(checkedContainer), />↑ v3</);
  assert.match(context.workloadOverview(checkedContainer, checkedContainer), /Newer published tag<\/dt><dd><span>v3</);
  delete registryResult.newer_tag;
  assert.match(context.workloadRow(registryOnly), />Current</);
  registryResult.status = "unknown";
  registryResult.detail = "Registry check unavailable for this tag.";
  assert.doesNotMatch(context.workloadRow(checkedContainer), />New build<\/span>/);
  assert.match(context.workloadOverview(checkedContainer, checkedContainer), /Registry check unavailable/);

  const scheduledContainer = { ...checkedContainer, docker: { ...checkedContainer.docker, image_id: "sha256:scheduled" } };
  const dockerRequest = { ...scheduledContainer, targets: [] };
  const scheduleCalls = [];
  state.workloads = [];
  state.connections = [];
  context.loadWorkloads = async ids => {
    assert.deepEqual([...ids], ["docker"]);
    state.workloads = [scheduledContainer];
  };
  context.loadConnections = async () => {
    state.connections = [{ id: "docker", kind: "docker", mode: "direct" }, { id: "other", kind: "docker", mode: "direct" }];
  };
  context.api = async (path, options) => {
    scheduleCalls.push(path);
    assert.equal(options.method ?? "GET", "GET");
    return { enabled: true, results: { [scheduledContainer.uid]: {
      ...registryResult, status: "update_available", newer_tag: "v4", observed_image_id: "sha256:scheduled",
    } } };
  };
  await context.hydrateActivityContext(dockerRequest, 1, "overview");
  assert.deepEqual(scheduleCalls, ["/api/v1/connections/docker/docker/image-check-schedule"]);
  assert.match(overview.innerHTML, /Registry check<\/dt><dd><span>New build/);
  assert.match(overview.innerHTML, /Newer published tag<\/dt><dd><span>v4/);
  await context.hydrateActivityContext(dockerRequest, 1, "overview");
  assert.equal(scheduleCalls.length, 1);

  assert.match(context.workloadOverview(request, null), /not found/);
  assert.match(context.workloadOverview(request, null, true), /Looking up/);
  state.workloadErrors.cluster = "discovery <unavailable>";
  assert.match(context.workloadOverview(request, null), /discovery &lt;unavailable/);
  for (const view of ["overview", "activity", "metrics"]) {
    const header = context.workloadViewHeader(request, view, workload, state.connections[0], 'Queue <dev> "1"', "", "");
    assert.match(header, /data-action="back-workloads"[^>]*aria-label="Back to workloads"/);
    assert.match(header, /title="Queue &lt;dev> &quot;1&quot;"/);
    assert.equal(header.match(/aria-current="page"/g).length, 1);
    assert.match(header, /id="workload-view-tabs"[^]*<\/header>/);
    assert.match(header, /data-namespace="dev"/);
  }
  const merged = context.workloadViewTabs({ ...request, targets: [request, stopped] }, "activity");
  assert.doesNotMatch(merged, />Overview<|>Metrics</);
  assert.match(merged, />Logs</);
  for (const [query, expected] of [["", "activity"], ["view=overview", "overview"], ["view=metrics", "metrics"], ["view=other", "activity"]]) {
    assert.equal(context.activityView(new URLSearchParams(query)), expected);
  }
  console.log("workload overview checks passed");
}
run().catch(error => { console.error(error); process.exitCode = 1; });
