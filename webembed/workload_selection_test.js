"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = file => fs.readFileSync(path.join(__dirname, "src/app", file), "utf8");
const state = {
  connections: [{ id: "one", kind: "docker", mode: "direct", access_mode: "manage" }],
  filters: { search: "", connection: [], namespace: [], status: "" },
  selectedWorkloads: new Set(),
  workloadSelectionAnchor: "",
  workloadViewVersion: 0,
};
const notices = [];
const routes = [];
const modals = [];
const actionLimitMessage = "Select 12 or fewer workloads to use bulk actions.";
let handleAction;
const context = vm.createContext({
  state,
  WORKLOAD_SELECTION_LIMIT: 12,
  WORKLOAD_BULK_ACTION_LIMIT_MESSAGE: actionLimitMessage,
  URLSearchParams,
  toast(message) { notices.push(message); },
  navigate(route) { routes.push(route); },
  closeTopologyContextMenu() {},
  filterIncludes(values, value) { return !values.length || values.includes(value); },
  html(value) { return value; },
  modalRoot: { querySelector() { return null; } },
  registerActionHandler(_domain, _actions, handler) { handleAction = handler; },
});
for (const file of ["10-workloads.js", "12-workload-support.js", "20-topology.js", "60-personal-workflows.js", "70-runtime-dialogs.js", "73-workload-actions.js"]) {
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

  assert.equal(showFiltered(), "cfjbdgihk");
  assert.equal(state.workloadExitedItems.map(workload => workload.name).join(""), "ae");
  assert.equal(state.workloads.map(workload => workload.name).join(""), "abcdefghijk");
  state.filters.status = "warn";
  assert.equal(showFiltered(), "cbi");
  state.filters.status = "";
  state.filters.connection = ["one"];
  assert.equal(showFiltered(), "cfbdg");
  state.workloadExitedOpen = true;
  assert.equal(showFiltered(), "cfbdgae");
  select("f", true);
  select("a", true, true);
  assertSelected("abdfg");

  stopped.state = "running";
  stopped.docker.state = "running";
  assert.equal(showFiltered(), "acfbdge");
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

async function run() {
  await checkLifecycleOrder();
  checkExitedDisclosure();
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
  assert.match(selectionBar.markup, /11 selected/);
  console.log("Workload range selection tests passed");
}

run().catch(error => { console.error(error); process.exitCode = 1; });
