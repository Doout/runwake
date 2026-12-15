"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const navigation = require("./dist/navigation.js");

const read = file => fs.readFileSync(path.join(__dirname, "src/app", file), "utf8");
const state = {
  connections: [{ id: "one", kind: "docker", mode: "direct", access_mode: "manage" }],
  filters: { search: "", connection: [], namespace: [], status: "" },
  selectedWorkloads: new Set(),
  workloadSelectionAnchor: "",
  workloadViewVersion: 0,
  workloadRoutebell: new Map(),
  metrics: new Map(),
  metricErrors: {},
};
const notices = [];
const routes = [];
const modals = [];
const actionLimitMessage = "Select 12 or fewer workloads to use bulk actions.";
let handleAction;
const context = vm.createContext({
  state,
  navigation,
  WORKLOAD_SELECTION_LIMIT: 12,
  WORKLOAD_GROUP_HEIGHT: 36,
  WORKLOAD_ROW_HEIGHT: 40,
  WORKLOAD_BULK_ACTION_LIMIT_MESSAGE: actionLimitMessage,
  URLSearchParams,
  toast(message) { notices.push(message); },
  navigate(route) { routes.push(route); },
  closeTopologyContextMenu() {},
  filterValues(values) { return values; },
  filterIncludes(values, value) { return !values.length || values.includes(value); },
  formatTime(value) { return new Date(value).toISOString(); },
  html(value) { return value; },
  modalRoot: { querySelector() { return null; } },
  registerActionHandler(_domain, _actions, handler) { handleAction = handler; },
});
for (const file of ["10-workloads.js", "11-workload-image-checks.js", "12-workload-support.js", "14-workload-image-updates.js", "15-workload-auto-updates.js", "20-topology.js", "30-connections-settings.js", "40-activity-shell.js", "60-personal-workflows.js", "70-runtime-dialogs.js", "73-workload-actions.js"]) {
  vm.runInContext(read(file), context);
}
context.showModal = markup => { modals.push(markup); };
context.closeModal = () => {};

const checkbox = { dataset: {}, checked: false };
context.document = {
  getElementById() { return null; },
  querySelectorAll() { return [checkbox]; },
};
const item = name => ({ connection_id: "one", name, platform: "docker", uid: name });
const key = name => context.metricKey(item(name));
const show = names => context.setWorkloadViewItems([...names].map(item));
const select = (name, checked, extend = false) => {
  checkbox.dataset.selectWorkload = key(name);
  checkbox.checked = checked;
  context.setWorkloadSelection(key(name), checked, extend);
};
const assertSelected = names => assert.deepEqual([...state.selectedWorkloads].sort(), [...names].sort().map(key));

async function checkLifecycleOrder() {
  const stopped = { ...item("a"), state: "exited", docker: { state: "exited" } };
  const recovering = { ...item("b"), state: "restarting" };
  const unhealthy = { ...item("c"), state: "running · unhealthy", docker: { state: "running" } };
  const paused = { ...item("d"), state: "paused" };
  const dead = { ...item("e"), state: "dead", severity: "error" };
  const healthy = { ...item("f"), state: "running · healthy" };
  const created = { ...item("g"), state: "created" };
  const pod = (name, phase) => ({ connection_id: "cluster", kind: "Pod", platform: "kubernetes", namespace: "dev", name, state: phase });
  state.workloads = [stopped, recovering, unhealthy, paused, dead, healthy, created,
    pod("h", "Failed"), pod("i", "Pending"), pod("j", "Running"), pod("k", "Succeeded")];
  const showFiltered = () => {
    context.setWorkloadViewItems(context.filteredWorkloads());
    return Array.from(state.workloadViewItems, workload => workload.name).join("");
  };

  assert.equal(showFiltered(), "cfdjbgihk");
  assert.equal(state.workloadExitedItems.map(workload => workload.name).join(""), "ae");
  assert.equal(state.workloads.map(workload => workload.name).join(""), "abcdefghijk");
  state.filters.status = "warn";
  assert.equal(showFiltered(), "cbi");
  state.filters.status = "";
  state.filters.connection = ["one"];
  assert.equal(showFiltered(), "cfdbg");
  state.workloadExitedOpen = true;
  assert.equal(showFiltered(), "cfdbgae");
  select("f", true);
  select("a", true, true);
  assertSelected("abdfg");

  stopped.state = "running";
  stopped.docker.state = "running";
  assert.equal(showFiltered(), "acfdbge");
  await handleAction("clear-workload-selection", {});
  state.filters.connection = [];
}

function checkExitedDisclosure() {
  const running = { ...item("running"), state: "running", docker: { state: "running" } };
  const exited = { ...item("exited"), state: "exited", docker: { state: "exited", exit_code: 0 } };
  const dead = { ...item("dead"), state: "dead", docker: { state: "dead" } };
  const pod = { connection_id: "cluster", name: "completed-pod", platform: "kubernetes", kind: "Pod", state: "Succeeded" };
  state.filters = { search: "", connection: [], namespace: [], status: "" };
  state.workloadExitedScope = "";
  state.selectedWorkloads.clear();
  const refresh = () => context.setWorkloadViewItems([running, exited, dead, pod]);
  const names = items => Array.from(items, workload => workload.name);
  refresh();
  assert.equal(state.workloadExitedOpen, false);
  assert.deepEqual(names(state.workloadViewItems), ["running", "completed-pod"]);
  assert.deepEqual(names(state.workloadExitedItems), ["exited", "dead"]);
  assert.equal(state.workloadMainCount, 2);

  state.workloadExitedOpen = true;
  refresh();
  assert.deepEqual(names(state.workloadViewItems), ["running", "completed-pod", "exited", "dead"]);
  state.selectedWorkloads.add(context.metricKey(exited));
  state.workloadSelectionAnchor = context.metricKey(exited);
  state.workloadExitedOpen = false;
  refresh();
  assert.equal(state.workloadSelectionAnchor, "", "a hidden row cannot anchor a visible range");
  assert.equal(state.selectedWorkloads.has(context.metricKey(exited)), true, "collapsing preserves selection");
  refresh();
  assert.equal(state.workloadExitedOpen, false, "refresh preserves the manual choice");

  state.filters.search = "exited";
  refresh();
  assert.equal(state.workloadExitedOpen, true, "search reveals matching exited workloads");
  state.workloadExitedOpen = false;
  refresh();
  assert.equal(state.workloadExitedOpen, false, "refresh preserves a manual collapse during search");
  state.filters.search = "";
  state.filters.status = "bad";
  refresh();
  assert.equal(state.workloadExitedOpen, true, "failed filter reveals exited workloads");
  state.filters.status = "other";
  refresh();
  assert.equal(state.workloadExitedOpen, true, "other filter reveals exited workloads");
  state.filters.status = "";
  refresh();
  assert.equal(state.workloadExitedOpen, false, "returning to the default scope collapses the group");
  state.selectedWorkloads.clear();
}

function checkGroupedSelectionAndOffsets() {
  state.filters = { search: "", connection: [], namespace: [], status: "" };
  state.workloadExitedScope = "";
  state.selectedWorkloads.clear();
  const container = (name, project, connection = "one", lifecycle = "running") => ({
    ...item(name), connection_id: connection, connection, state: lifecycle,
    docker: { state: lifecycle, compose_project: project },
  });
  const a = container("a", "alpha");
  const b = container("b", "beta");
  const c = container("c", "beta");
  const d = container("d", "gamma");
  const standalone = container("standalone", "");
  const otherConnection = container("other", "alpha", "two");
  const stopped = container("stopped", "alpha", "one", "exited");
  const pod = { connection_id: "cluster", platform: "kubernetes", kind: "Pod", name: "pod", state: "Running" };
  const items = [a, b, c, d, standalone, otherConnection, pod, stopped];
  state.workloads = items;
  const names = () => Array.from(state.workloadViewItems, workload => workload.name);
  context.setWorkloadViewItems(items);
  assert.equal(state.workloadRunningGroups.size, 5, "projects are scoped to connections and standalone containers form a group");
  assert.deepEqual(names(), ["a", "b", "c", "d", "standalone", "other", "pod"]);
  assert.deepEqual(Array.from(state.workloadExitedItems, workload => workload.name), ["stopped"]);
  assert.equal(state.workloadMainCount, 7);
  assert.equal(state.workloadMainRowCount, 12);
  const heading = context.workloadAreaNavigation("inventory");
  assert.match(heading, /<h1 class="page-title">Workloads<\/h1>/);
  assert.match(heading, /href="#\/workloads" aria-current="page">.*Inventory<\/a>/);
  assert.match(heading, /data-state="good"[^>]*><strong>7<\/strong> ready/);
  assert.match(heading, /data-state="other"[^>]*><strong>1<\/strong> exited/);
  state.filters.status = "good";
  context.setWorkloadViewItems([a]);
  assert.match(context.workloadResultState(), /data-state="" title="Clear state filter"><strong>1<\/strong> ready/);
  assert.doesNotMatch(context.workloadResultState(), /other/);
  state.filters.status = "";
  context.setWorkloadViewItems(items);

  state.workloadImageCheckResults = new Map();
  b.docker.image_update = { source: "local_tag" };
  const record = (workload, status) => {
    const identity = context.workloadImageCheckIdentity(workload);
    state.workloadImageCheckResults.set(identity.key, { uids: new Set([identity.uid]), result: { status, source: "registry" } });
  };
  record(a, "unknown");
  record(c, "update_available");
  record(d, "current");
  context.setWorkloadViewItems(items);
  const header = project => context.workloadRunningHeader(state.workloadRunningGroups.get(JSON.stringify(["one", project])), 0);
  assert.match(header("beta"), /1 update</);
  assert.doesNotMatch(header("alpha") + header("gamma"), /workload-image-update/);


  state.selectedWorkloads.add(context.metricKey(b));
  state.workloadSelectionAnchor = context.metricKey(b);
  state.workloadCollapsedGroups.add(JSON.stringify(["one", "beta"]));
  context.setWorkloadViewItems(items);
  assert.match(header("beta"), /1 update</, "collapsed groups retain confirmed updates");
  assert.equal(state.workloadSelectionAnchor, "", "collapsing a group clears its hidden anchor");
  assert.equal(state.selectedWorkloads.has(context.metricKey(b)), true, "collapsing preserves selection");
  assert.match(context.workloadSelectionBar(), />1 selected · 1 hidden</);
  assert.deepEqual(names(), ["a", "d", "standalone", "other", "pod"]);
  select("a", true);
  select("d", true, true);
  assert.equal(state.selectedWorkloads.has(context.metricKey(c)), false, "range selection skips collapsed rows");
  assert.equal(state.selectedWorkloads.has(context.metricKey(d)), true);

  assert.equal(context.workloadPixelOffset(1, 40), 36);
  for (const height of [40]) {
    for (let row = 0; row <= state.workloadRows.length; row++) {
      const offset = context.workloadPixelOffset(row, height);
      assert.equal(context.workloadRowAtOffset(offset, height), row, `virtual row ${row} at height ${height}`);
      if (row < state.workloadRows.length) assert.equal(context.workloadRowAtOffset(context.workloadPixelOffset(row + 1, height) - 1, height), row);
    }
  }
  state.workloadExitedOpen = true;
  context.setWorkloadViewItems(items);
  assert.equal(names().at(-1), "stopped");
  assert.equal(state.workloadCollapsedGroups.has(JSON.stringify(["one", "beta"])), true, "refresh preserves group disclosure");
  state.filters.search = "alpha";
  context.setWorkloadViewItems(items);
  assert.equal(state.workloadCollapsedGroups.size, 0, "a new filter scope reveals matching rows");
  state.filters.search = "";
  const large = Array.from({ length: 1200 }, (_, index) => container(`large-${index}`, `project-${Math.floor(index / 200)}`));
  context.setWorkloadViewItems(large);
  assert.equal(state.workloadRows.length, 1206);
  for (const height of [40]) {
    for (const row of [0, 1, 200, 201, 500, 1000, 1205, 1206]) {
      assert.equal(context.workloadRowAtOffset(context.workloadPixelOffset(row, height), height), row, `large inventory row ${row}`);
    }
  }
  state.selectedWorkloads.clear();
}

function checkGroupMetrics() {
  const container = (name, connection = "one", lifecycle = "running") => ({
    ...item(name), connection_id: connection, state: lifecycle,
    docker: { compose_project: "test-app" },
  });
  const web = container("web");
  const worker = container("worker");
  const database = container("database");
  const stopped = container("stopped", "one", "exited");
  const remote = container("remote", "two");
  const firstTimestamp = "2026-11-30T10:00:01.000Z";
  const lastTimestamp = "2026-11-30T10:00:02.000Z";
  const sample = (workload, metric) => state.metrics.set(context.metricKey(workload), { timestamp: firstTimestamp, ...metric });
  state.workloads = [web, worker, database, stopped, remote];
  state.filters.search = "web";
  sample(web, { cpu_percent: 150, memory_bytes: 128 * 1024 * 1024 });
  sample(worker, { cpu_cores: 0.25, source: "docker-stats", timestamp: lastTimestamp });
  sample(database, { cpu_percent: 0, memory_bytes: null, timestamp: lastTimestamp });
  sample(stopped, { cpu_percent: 50, memory_bytes: 512 * 1024 * 1024 });
  sample(remote, { cpu_percent: 25, memory_bytes: 512 * 1024 * 1024 });
  context.setWorkloadViewItems(context.filteredWorkloads());

  const groupKey = JSON.stringify(["one", "test-app"]);
  const project = () => state.workloadRunningGroups.get(groupKey);
  const header = () => context.workloadRunningHeader(project(), 0);
  assert.equal(project().items.length, 1);
  assert.equal(project().metrics.cpu.total, 175);
  assert.equal(project().metrics.cpu.samples, 3);
  assert.equal(project().metrics.memory.total, 128 * 1024 * 1024);
  assert.equal(project().metrics.memory.samples, 2);
  assert.match(header(), /175\.0%/);
  assert.match(header(), /1 of 3 running</);
  assert.match(header(), /128 MiB/);
  assert.match(header(), /2 of 3 running containers sampled · Latest sample 2026-11-30T10:00:02\.000Z/);
  assert.match(header(), /class="workload-group-measure-partial"[^>]*>Partial</);
  state.workloadCollapsedGroups.add(groupKey);
  context.setWorkloadViewItems(context.filteredWorkloads());
  assert.equal(state.workloadViewItems.length, 0);
  assert.match(header(), /175\.0%/, "collapsed and filtered groups retain the full project total");

  const cells = { ".workload-group-cpu": {}, ".workload-group-memory": {} };
  const querySelectorAll = context.document.querySelectorAll;
  context.document.querySelectorAll = selector => selector === "[data-running-group]"
    ? [{ dataset: { runningGroup: groupKey }, querySelector: cell => cells[cell] }]
    : [];
  state.metrics.clear();
  sample(web, { cpu_percent: 0, memory_bytes: 0 });
  sample(worker, { error: "stats request failed", cpu_percent: 100, memory_bytes: 1 });
  context.refreshWorkloadMetrics();
  assert.match(cells[".workload-group-cpu"].innerHTML, /0\.00%/);
  assert.match(cells[".workload-group-memory"].innerHTML, /0 B/);
  assert.match(cells[".workload-group-memory"].innerHTML, /1 of 3 running containers sampled/);
  assert.match(header(), /0\.00%/, "a newly rendered window uses the refreshed totals");

  state.metricErrors.one = "Metrics request failed";
  context.refreshWorkloadMetrics();
  assert.match(cells[".workload-group-cpu"].innerHTML, /unavailable\. Metrics request failed/);
  assert.doesNotMatch(header(), /0 B/, "failed connections do not show old samples as current");
  state.metricErrors = {};
  state.metrics.clear();
  context.document.querySelectorAll = querySelectorAll;
  state.filters.search = "";
}

function checkDormantProjects() {
  const container = (name, project, runtime, details = {}, severity = "muted") => ({
    ...item(name), connection: "Docker host", state: runtime, severity,
    docker: { state: runtime, compose_project: project, ...details },
  });
  const paused = container("a-paused", "archive", "paused", {}, "warning");
  const stopped = container("b-stopped", "gallery", "exited", { exit_code: 143, stop_reason: "runwake" }, "error");
  const completed = container("c-completed", "gallery", "exited", { exit_code: 0 });
  const failed = container("d-failed", "gallery", "exited", { exit_code: 1 }, "error");
  const running = container("e-running", "gallery", "running", {});
  const oom = container("f-oom", "gallery", "exited", { exit_code: 137, oom_killed: true, stop_reason: "runwake" }, "error");
  const staleStop = container("g-started-again", "gallery", "running", { stop_reason: "runwake" });
  const standalone = container("h-paused-standalone", "", "paused");
  stopped.state = "exited · unhealthy";
  state.workloads = [paused, stopped, completed, failed, running, oom, staleStop, standalone];
  state.workloadImageCheckResults = new Map();
  state.filters = { search: "", connection: [], namespace: [], status: "" };
  const refresh = () => context.setWorkloadViewItems(context.filteredWorkloads());
  const names = items => Array.from(items, workload => workload.name);
  const project = name => state.workloadRunningGroups.get(JSON.stringify(["one", name]));
  const header = name => context.workloadRunningHeader(project(name), 0);
  refresh();

  assert.equal(state.workloadExitedOpen, false);
  assert.deepEqual(names(state.workloadViewItems), [
    "e-running", "g-started-again", "b-stopped", "a-paused", "h-paused-standalone",
  ], "running projects come first and dormant members stay in their groups");
  assert.deepEqual(names(state.workloadExitedItems), ["c-completed", "d-failed", "f-oom"]);
  assert.match(header("gallery"), /2 running · 1 stopped/);
  assert.match(header("gallery"), /Open gallery topology/);
  assert.match(header("archive"), /1 paused/);
  assert.match(header("archive"), /No running containers/);
  assert.doesNotMatch(header("archive") + header(""), /\d running/);
  assert.equal(project("gallery").metricKeys.length, 2);
  assert.equal(context.workloadStateText(stopped), "Stopped");
  assert.equal(context.statusBucket(stopped), "other", "a confirmed stop ignores last-run health and the termination code");
  assert.equal(context.workloadStateText(paused), "Paused");
  assert.equal(context.statusBucket(paused), "other");
  assert.match(context.workloadResultState(), /data-state="other"[^>]*title="Show matching workloads · 1 stopped · 2 paused · 1 exited"[^>]*><strong>4<\/strong> inactive/);
  context.setWorkloadViewItems([...context.filteredWorkloads(), { name: "job", platform: "kubernetes", kind: "Pod", state: "Succeeded" }]);
  assert.match(context.workloadResultState(), /data-state="other"[^>]*><strong>5<\/strong> other/);
  refresh();
  const overview = context.workloadOverviewModel(context.filteredWorkloads());
  assert.equal(overview.groups[0].label, "gallery");
  const archive = overview.groups.find(group => group.label === "archive");
  assert.match(context.workloadOverviewRow(archive), /1 paused/);
  assert.doesNotMatch(context.workloadOverviewRow(archive), /ready/);

  select(running.name, true);
  select(paused.name, true, true);
  assertSelected([running.name, staleStop.name, stopped.name, paused.name]);
  state.selectedWorkloads.clear();
  state.workloadSelectionAnchor = "";

  state.filters.search = "stopped";
  refresh();
  assert.deepEqual(names(state.workloadViewItems), ["b-stopped"]);
  assert.match(header("gallery"), /1 stopped/);
  assert.equal(project("gallery").metricKeys.length, 2, "filtering retains all running members in project totals");
  state.filters.search = "";
  state.filters.status = "bad";
  refresh();
  assert.deepEqual(names(state.workloadViewItems), ["d-failed", "f-oom"]);
  state.filters.status = "";
  refresh();
  assert.equal(state.workloadExitedOpen, false);
}

async function checkCollapsedGroupHealth() {
  const container = (name, state = "running", severity = "") => ({
    ...item(name), state, severity, docker: { state: "running", compose_project: "gallery" },
  });
  const ready = container("ready");
  const warnings = ["web", "cache", "search", "queue"].map(name => container(name, "running · unhealthy"));
  const failed = container("database", "running", "error");
  state.workloads = [ready, ...warnings, failed];
  state.filters = { search: "", connection: [], namespace: [], status: "" };
  const refresh = () => context.setWorkloadViewItems(context.filteredWorkloads());
  refresh();
  const groupKey = JSON.stringify(["one", "gallery"]);
  const render = () => context.workloadRunningHeader(state.workloadRunningGroups.get(groupKey), 0);
  assert.doesNotMatch(render(), /workload-group-health/);
  state.workloadCollapsedGroups.add(groupKey);
  refresh();
  assert.match(render(), /class="workload-group-health bad" title="1 failed · database"/);
  assert.match(render(), /class="workload-group-health warn" title="4 warnings · web, cache, search and 1 more"/);
  assert.match(render(), /sr-only">4 warnings · web, cache, search and 1 more/);
  assert.equal(state.workloadViewItems.length, 0);

  const updateWorkloadView = context.updateWorkloadView;
  context.updateWorkloadView = refresh;
  context.document.querySelector = () => null;
  context.CSS = { escape: value => value };
  try {
    await handleAction("filter-workload-state", { target: { dataset: { state: "warn" } } });
    assert.match(render(), /aria-expanded="true"/);
    assert.deepEqual(Array.from(state.workloadViewItems, workload => workload.name), warnings.map(workload => workload.name));
  } finally {
    context.updateWorkloadView = updateWorkloadView;
    delete context.document.querySelector;
    delete context.CSS;
  }
}

function checkStoppedServices() {
  const container = (name, runtime, details = {}, labels = {}) => ({
    ...item(name), state: runtime,
    severity: details.exit_code ? "error" : "muted", labels,
    docker: { state: runtime, compose_project: "gallery", ...details },
  });
  const normalStop = { exit_code: 143, restart_policy: "always" };
  const cases = [
    container("web", "exited", { ...normalStop, wake_manager: "routebell" }),
    container("worker", "exited", normalStop),
    container("ml", "exited", normalStop),
    container("database", "paused", { restart_policy: "always" }),
    container("redis", "paused", { restart_policy: "always" }),
    container("receipts", "exited", { exit_code: 0, restart_policy: "unless-stopped", compose_project: "receipts" }),
    container("routebell-only", "exited", { exit_code: 0, wake_manager: "routebell", compose_project: "standalone" }),
    container("completed-job", "exited", { exit_code: 0, restart_policy: "no" }),
    container("old-inventory", "exited", { exit_code: 0 }),
    container("one-off", "exited", { exit_code: 0, restart_policy: "always" }, { "com.docker.compose.oneoff": "True" }),
    container("oom", "exited", { exit_code: 137, restart_policy: "always", oom_killed: true }),
    container("killed", "exited", { exit_code: 137, restart_policy: "always" }),
    container("failed", "exited", { exit_code: 1, restart_policy: "always", wake_manager: "routebell" }),
    container("engine-error", "exited", { ...normalStop, state_error: true }),
    container("dead", "exited", { ...normalStop, dead: true }),
    container("unknown-exit", "exited", { restart_policy: "always" }),
  ];
  state.workloads = cases;
  state.filters = { search: "", connection: [], namespace: [], status: "" };
  context.setWorkloadViewItems(context.filteredWorkloads());
  const names = items => Array.from(items, workload => workload.name);
  const gallery = state.workloadRunningGroups.get(JSON.stringify(["one", "gallery"]));
  assert.deepEqual(names(gallery.items), ["web", "worker", "ml", "database", "redis"]);
  assert.match(context.workloadRunningHeader(gallery, 0), /3 stopped · 2 paused/);
  assert.deepEqual(names(state.workloadViewItems), [
    "web", "worker", "ml", "database", "redis", "receipts", "routebell-only",
  ]);
  assert.deepEqual(names(state.workloadExitedItems), [
    "completed-job", "old-inventory", "one-off", "oom", "killed", "failed", "engine-error", "dead", "unknown-exit",
  ]);
  assert.equal(state.workloadExitedOpen, false);
  assert.equal(context.statusBucket(cases[0]), "other");
  const engineError = cases.find(workload => workload.name === "engine-error");
  assert.equal(context.workloadStateText(engineError), "exited");
  assert.equal(context.statusBucket(engineError), "bad");
}

function checkOpenRuntimeMenuDuringScroll() {
  let scroll;
  let visible = true;
  const trigger = { getBoundingClientRect: () => ({ top: 50, bottom: 82, left: 330, right: 362 }) };
  const menu = { parentElement: trigger, style: {}, getBoundingClientRect: () => ({ width: 160, height: 120 }) };
  const viewport = {
    dataset: {},
    addEventListener(event, handler) { if (event === "scroll") scroll = handler; },
    getBoundingClientRect: () => ({ left: 0, right: 400, bottom: 300 }),
    querySelector: selector => selector === "thead" ? { getBoundingClientRect: () => ({ bottom: visible ? 30 : 90 }) } : menu,
  };
  const original = {
    document: context.document, updateWorkloadWindow: context.updateWorkloadWindow,
    closeConnectionMenus: context.closeConnectionMenus,
  };
  let closed = false;
  Object.assign(context, {
    document: { getElementById: () => viewport },
    window: { innerWidth: 400, innerHeight: 300 },
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame() { return 1; },
    updateWorkloadWindow() {},
    closeConnectionMenus() { closed = true; },
  });
  context.bindWorkloadViewport();
  scroll();
  assert.deepEqual(menu.style, { left: "202px", top: "88px" }, "an open menu follows its trigger on scroll");
  visible = false;
  scroll();
  assert.equal(closed, true, "the menu closes when its trigger passes under the header");
  Object.assign(context, original);
}

async function checkSelectionMenu() {
  const managed = { ...item("managed"), kind: "Container" };
  const viewOnly = { ...item("view-only"), connection_id: "two" };
  const pod = { ...item("pod"), platform: "kubernetes", kind: "Pod" };
  const missingID = { ...item("missing-id"), uid: "" };
  const connection = { id: "two", kind: "docker", mode: "direct", access_mode: "view" };
  state.connections.push(connection);
  state.workloads = [managed, viewOnly, pod, missingID];
  context.setWorkloadViewItems(state.workloads);
  const choose = (...workloads) => {
    state.selectedWorkloads = new Set(workloads.map(context.metricKey));
    return context.workloadSelectionBar();
  };
  const actionIDs = markup => Array.from(markup.matchAll(/data-action="([^"]+)"/g), match => match[1]);
  const selectionActions = ["toggle-log-menu", "open-selected-logs", "clear-workload-selection"];

  assert.equal(choose(), "");
  const single = choose(managed);
  assert.match(single, /aria-label="1 workload selected"/);
  assert.match(single, /aria-controls="workload-selection-menu"[^>]*aria-expanded="false"/);
  assert.match(single, /id="workload-selection-menu"[^>]*role="dialog"[^>]*hidden/);
  assert.match(single, /View logs/);
  assert.match(single, /Restart container…/);
  assert.match(single, /Delete container…/);
  assert.match(single, /Clear selection/);
  assert.deepEqual(actionIDs(single), [
    "toggle-log-menu", "open-selected-logs", "restart-selected-containers",
    "clear-workload-selection", "delete-selected-containers",
  ]);

  const mixed = choose(managed, pod);
  assert.match(mixed, /aria-label="2 workloads selected"/);
  assert.match(mixed, /Open merged logs/);
  assert.deepEqual(actionIDs(mixed), selectionActions, "a mixed selection cannot use Docker runtime actions");
  assert.deepEqual(actionIDs(choose(viewOnly)), selectionActions, "view-only connections cannot use runtime actions");
  assert.deepEqual(actionIDs(choose(missingID)), selectionActions, "runtime actions require a container ID");
  assert.deepEqual(actionIDs(choose(pod)), selectionActions, "Kubernetes selections offer logs and clearing");
  assert.deepEqual(actionIDs(choose(managed, item("gone"))), selectionActions, "stale selections cannot use runtime actions");
  connection.access_mode = "manage";
  const manageablePair = choose(managed, viewOnly);
  assert.match(manageablePair, /Restart containers…/);
  assert.match(manageablePair, /Delete containers…/);
  context.setWorkloadViewItems([pod]);
  const hiddenPair = context.workloadSelectionBar();
  assert.match(hiddenPair, />2 selected · 2 hidden</);
  assert.match(hiddenPair, /aria-label="2 workloads selected · 2 hidden"/);
  assert.match(hiddenPair, /class="workload-selection-heading">2 workloads selected · 2 hidden</);
  assert.deepEqual(actionIDs(hiddenPair), actionIDs(manageablePair), "filtering preserves actions for the selection");
  context.setWorkloadViewItems(state.workloads);
  connection.mode = "agent";
  assert.deepEqual(actionIDs(choose(viewOnly)), selectionActions, "indirect connections cannot use runtime actions");

  choose(managed);
  await handleAction("open-selected-logs", {});
  const logsRoute = new URL(routes.pop(), "http://localhost");
  assert.equal(logsRoute.pathname, "/activity");
  assert.equal(logsRoute.searchParams.has("targets"), false);
  assert.equal(logsRoute.searchParams.get("connection_id"), managed.connection_id);
  assert.equal(logsRoute.searchParams.get("kind"), managed.kind);
  assert.equal(logsRoute.searchParams.get("name"), managed.name);

  await handleAction("delete-selected-containers", {});
  assert.match(modals.pop(), /Delete 1 container\?/);
  assert.equal(state.selectedWorkloads.size, 1, "opening the delete confirmation preserves selection");

  let focused = false;
  const announcement = {};
  context.document.getElementById = id => {
    if (id === "workload-search") return { focus(options) { focused = options.preventScroll; } };
    if (id === "workload-selection-announcement") return announcement;
    return null;
  };
  await handleAction("clear-workload-selection", {});
  assert.equal(state.selectedWorkloads.size, 0);
  assert.equal(announcement.textContent, "0 workloads selected");
  assert.equal(focused, true, "clearing the selection returns focus to search without scrolling");
  assert.deepEqual(modals, [], "clearing selection does not show a runtime confirmation");
  context.document.getElementById = () => null;
  state.connections.pop();
}

async function run() {
  await checkLifecycleOrder();
  checkExitedDisclosure();
  checkGroupedSelectionAndOffsets();
  checkGroupMetrics();
  checkDormantProjects();
  await checkCollapsedGroupHealth();
  checkStoppedServices();
  checkOpenRuntimeMenuDuringScroll();
  await checkSelectionMenu();
  show("abcde");
  select("e", true);
  select("a", true);
  select("c", true, true);
  assertSelected("abce");
  assert.equal(state.workloadSelectionAnchor, key("a"));
  select("c", false, true);
  assertSelected("e");

  select("a", true);
  show("acdb");
  select("b", true, true);
  assertSelected("abcde");
  select("b", true);
  show("adce");
  assert.equal(state.workloadSelectionAnchor, "");
  show("bdcxe");
  select("x", true, true);
  assertSelected("abcdex");
  assert.equal(state.workloadSelectionAnchor, key("x"));

  await handleAction("clear-workload-selection", {});
  assertSelected("");
  assert.equal(state.workloadSelectionAnchor, "");
  assert.equal(checkbox.checked, false);
  select("d", true, true);
  assertSelected("d");
  select("b", true);
  select("e", true);
  select("b", false, true);
  assertSelected("");

  const inventory = "abcdefghijklmnop";
  state.workloads = [...inventory].map(item);
  show(inventory.slice(0, -1));
  select("o", true);
  select("a", true);
  select("m", true, true);
  assertSelected("abcdefghijklmo");
  assert.equal(checkbox.checked, true);
  assert.equal(state.workloadSelectionAnchor, key("a"));

  const overLimitMenu = context.workloadSelectionBar();
  assert.match(overLimitMenu, /Select 12 or fewer workloads to use bulk actions/);
  for (const action of ["open-selected-logs", "restart-selected-containers", "delete-selected-containers"]) {
    assert.match(overLimitMenu, new RegExp(`data-action="${action}"[^>]*\\bdisabled\\b`));
  }
  assert.doesNotMatch(overLimitMenu, /data-action="clear-workload-selection"[^>]*\bdisabled\b/);

  await handleAction("open-selected-logs", {});
  await handleAction("restart-selected-containers", {});
  await handleAction("delete-selected-containers", {});
  await handleAction("confirm-restart-selected-containers", { target: {} });
  await handleAction("confirm-delete-selected-containers", { target: {} });
  assert.deepEqual(notices, Array(5).fill(actionLimitMessage));
  assert.deepEqual(routes, []);
  assert.deepEqual(modals, []);

  select("m", false, true);
  assertSelected("o");
  assert.equal(checkbox.checked, false);
  select("k", true, true);
  const narrowed = "abcdefghijko";
  assertSelected(narrowed);
  await handleAction("open-selected-logs", {});
  const logsRoute = new URL(routes[0], "http://localhost");
  assert.equal(logsRoute.pathname, "/activity");
  assert.equal(JSON.parse(logsRoute.searchParams.get("targets")).map(target => target.name).join(""), narrowed);
  await handleAction("restart-selected-containers", {});
  await handleAction("delete-selected-containers", {});
  assert.match(modals[0], /Restart 12 containers\?/);
  assert.match(modals[1], /Delete 12 containers\?/);
  let renders = 0;
  const selectionBar = {
    dataset: {},
    contains() { return false; },
    querySelector() { return null; },
    set innerHTML(value) { this.markup = value; renders++; },
  };
  context.document.getElementById = id => id === "workload-selection-bar" ? selectionBar : null;
  context.rememberWorkloadSelectionMarkup();
  context.updateWorkloadSelectionBar({ announce: false });
  assert.equal(renders, 0, "unchanged refresh must retain the selection controls");
  state.connections[0].access_mode = "view";
  context.updateWorkloadSelectionBar({ announce: false });
  assert.equal(renders, 1, "permission changes refresh the selection controls");
  assert.doesNotMatch(selectionBar.markup, /restart-selected-containers/);
  state.workloads = state.workloads.filter(workload => workload.name !== "o");
  context.updateWorkloadSelectionBar({ announce: false });
  assert.equal(renders, 2, "removed inventory updates the selected count");
  assert.match(selectionBar.markup, /11 workloads selected/);
  console.log("Workload range selection tests passed");
}

run().catch(error => { console.error(error); process.exitCode = 1; });
