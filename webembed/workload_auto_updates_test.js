"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const connection = { id: "edge", name: "Edge", kind: "docker", mode: "direct", access_mode: "manage" };
const app = { connection_id: "edge", platform: "docker", uid: "a".repeat(64), name: "app", docker: { state: "running" }, images: ["nginx:stable"] };
const database = { ...app, uid: "b".repeat(64), name: "db<primary>", images: ["postgres:17"] };
const orphan = "c".repeat(64);
const state = {
  connections: [connection], workloads: [app, database], filters: { connection: [] }, route: { path: "/workloads" },
  selectedWorkloads: new Set([app, database].map(item => item.uid)),
};
let markup, dialog, controls;
const requests = [];
const context = vm.createContext({
  state, AbortController, WORKLOAD_SELECTION_LIMIT: 12,
  html: value => String(value ?? "").replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
  metricKey: item => item.uid,
  formatTime: value => value,
  filterIncludes: () => true,
  document: { getElementById: () => null },
  showModal(content) {
    markup = content;
    controls = new Map();
    dialog = {
      setAttribute() {},
      querySelector(selector) {
        if (selector.startsWith("[data-auto-update-") && !markup.includes(selector.slice(1, -1))) return null;
        if (!controls.has(selector)) controls.set(selector, {
          focus() {}, scrollIntoView() {}, addEventListener(type, listener) { this[type] = listener; },
        });
        return controls.get(selector);
      },
      querySelectorAll() {
        return ["[data-auto-update-enable]", "[data-auto-update-disable]"].map(selector => this.querySelector(selector)).filter(Boolean);
      },
    };
  },
  modalRoot: { querySelector() { return dialog; }, contains() { return true; } },
  closeModal() {},
  scheduleWorkloadView() {},
  toast() {},
  AuthenticationRequired: class extends Error {},
});
for (const file of ["10-workloads", "11-workload-image-checks", "14-workload-image-updates", "15-workload-auto-updates"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "src/app", file + ".js"), "utf8"), context);
}
context.scheduleWorkloadView = () => {};
const entries = vm.runInContext("workloadAutoUpdates", context);
const entry = { status: {
  available: true, schedule_enabled: false,
  enrolled: {
    [app.uid]: { name: app.name, reference: app.images[0] },
    [orphan]: { name: "retired", reference: "redis:7", status: "failed", detail: "Rolled back.", last_attempt_at: "2026-11-29T17:00:00Z" },
  },
} };
entries.set(connection.id, entry);
context.api = async (endpoint, options) => {
  const body = JSON.parse(options.body);
  requests.push({ endpoint, method: options.method, body });
  const enrolled = { ...entry.status.enrolled };
  for (const uid of body.container_ids) {
    const item = state.workloads.find(item => item.uid === uid);
    if (body.enabled) enrolled[uid] = { name: item.name, reference: item.images[0] };
    else delete enrolled[uid];
  }
  return { ...entry.status, enrolled };
};

const trigger = (uid = "") => ({ dataset: { connection: connection.id, container: uid }, closest: () => null, focus() {} });
const open = (action, uid) => context.showWorkloadAutoUpdateConfirmation(action, trigger(uid));
const click = async selector => {
  controls.get(selector).click();
  await new Promise(resolve => setImmediate(resolve));
};

async function test() {
  assert.match(context.workloadAutoUpdateMarker(app), /Auto-update paused/);
  assert.equal(context.workloadAutoUpdateMarker(database), "");
  assert.match(context.workloadAutoUpdateRowAction(app), /Manage auto-updates/);
  assert.match(context.workloadAutoUpdateSelectionAction([app, database], ""), /manage-selected-auto-updates/);
  assert.equal(context.workloadAutoUpdateSelectionAction([app, { ...database, connection_id: "elsewhere" }], ""), "");
  assert.match(context.workloadAutoUpdateList(connection), /Outside current inventory.*\n.*redis:7/);
  assert.match(context.workloadAutoUpdateList(connection), /<th scope="col">Last attempt<\/th>/);
  assert.match(context.workloadAutoUpdateList(connection), /Update failed<\/td><td><time/);
  open("manage-enrolled-auto-update", orphan);
  assert.match(markup, /Update failed.*Rolled back/);
  open("manage-selected-auto-updates");
  assert.equal(requests.length, 0);
  assert.match(markup, /Hourly checks are off/);
  assert.match(markup, /Auto-updates off.*db&lt;primary>/);
  assert.match(markup, /Auto-updates paused.*>app</);
  assert.match(markup, /Manage hourly checks/);
  await click("[data-auto-update-enable]");
  assert.deepEqual(requests[0], {
    endpoint: "/api/v1/connections/edge/docker/auto-updates",
    method: "PUT",
    body: { container_ids: [database.uid], enabled: true },
  });
  assert.match(context.workloadAutoUpdateMarker(database), /Auto-update paused/);

  entry.status = { ...entry.status, available: false, reason: "Read only" };
  connection.access_mode = "read";
  open("manage-enrolled-auto-update", orphan);
  assert.match(markup, /retired/);
  assert.doesNotMatch(markup, /data-auto-update-enable/);
  await click("[data-auto-update-disable]");
  assert.deepEqual(requests[1].body, { container_ids: [orphan], enabled: false });
  assert.doesNotMatch(context.workloadAutoUpdateList(connection), /retired/);

  connection.access_mode = "manage";
  entry.status = { available: true, schedule_enabled: false, enrolled: {} };
  open("manage-container-auto-updates", app.uid);
  entry.status = { ...entry.status, schedule_enabled: true };
  await click("[data-auto-update-enable]");
  assert.equal(requests.length, 2, "changing the hourly setting requires reviewing the confirmation");
  assert.match(controls.get("[data-auto-update-error]").textContent, /settings or container state changed/);

  state.workloads.push({ ...app, uid: orphan, images: ["nickfedor/watchtower:latest"] });
  open("manage-container-auto-updates", app.uid);
  assert.match(markup, /An external Watchtower worker is active/);
  assert.doesNotMatch(markup, /data-auto-update-enable/);
  state.workloads.pop();

  const replacement = "d".repeat(64);
  entry.status = { available: true, schedule_enabled: true, enrolled: { [app.uid]: { reference: app.images[0], name: app.name } } };
  const calls = [];
  context.api = async (_endpoint, options) => {
    calls.push(options.method || "GET");
    if (options.method === "PUT") throw Object.assign(new Error("Enrollment changed."), { status: 409 });
    return { ...entry.status, enrolled: { [replacement]: {
      reference: app.images[0], name: app.name, status: "updated", last_attempt_at: "2026-11-29T18:00:00Z",
    } } };
  };
  const refreshed = [];
  context.refreshWorkloads = ids => refreshed.push(...ids);
  open("manage-container-auto-updates", app.uid);
  await click("[data-auto-update-disable]");
  assert.deepEqual(calls, ["PUT", "GET"]);
  assert.deepEqual(refreshed, ["edge"]);
  assert.match(controls.get("[data-auto-update-error]").textContent, /review current enrollment/);
  assert.match(context.workloadAutoUpdateList(connection), new RegExp(replacement));
  console.log("Workload auto-update enrollment checks passed");
}

test().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
