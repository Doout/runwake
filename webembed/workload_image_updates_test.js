"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const digest = character => `sha256:${character.repeat(64)}`;
const item = {
  platform: "docker", connection_id: "host", uid: "a".repeat(64), name: "operator<app>",
  images: ["ghcr.io/team/app:v1"], docker: { state: "running", image_id: digest("1") },
};
const other = { ...item, uid: "b".repeat(64), name: "another-container" };
const finding = {
  source: "registry", status: "update_available", reference: item.images[0], observed_image_id: item.docker.image_id,
  running_id: digest("1"), registry_id: digest("2"), newer_tag: "v2", newer_tag_image_id: digest("3"),
};
const connection = { id: "host", name: "Production", kind: "docker", mode: "direct", access_mode: "manage" };
const state = {
  connections: [connection], workloads: [item, other], authenticated: true,
  workloadImageCheckResults: new Map(), workloadCachedConnections: new Set(["host"]), workloadPendingConnections: new Set(),
};
const requests = [];
const refreshes = [];
const toasts = [];
let modal;
let markup;
const context = vm.createContext({
  state, AuthenticationRequired: class extends Error {},
  html: value => String(value ?? "").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
  workloadLifecycleBucket: () => "running",
  composeProjectName: () => "compose-project",
  composeServiceName: () => "app",
  showModal: content => {
    markup = content;
    const nodes = new Map();
    modal = {
      setAttribute() {},
      querySelector(selector) {
        if (selector === "fieldset" && !content.includes("<fieldset")) return null;
        if (selector === "[data-update-submit]" && !content.includes("data-update-submit")) return null;
        if (!nodes.has(selector)) nodes.set(selector, { focus() {}, scrollIntoView() {}, addEventListener(type, listener) { this[type] = listener; } });
        return nodes.get(selector);
      },
    };
  },
  modalRoot: { querySelector: () => modal, contains: dialog => dialog === modal },
  closeModal: () => { modal = undefined; },
  routeInfo: () => ({ path: "/workloads" }),
  toast: message => toasts.push(message),
});
for (const file of ["10-workloads", "11-workload-image-checks", "14-workload-image-updates", "15-workload-auto-updates"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "src/app", file + ".js"), "utf8"), context);
}
context.updateWorkloadView = () => {};
context.refreshWorkloads = ids => refreshes.push([...ids]);
const key = context.workloadImageCheckIdentity(item).key;
const trigger = { dataset: { connection: "host", container: item.uid } };
const setFinding = result => state.workloadImageCheckResults.set(key, { uids: new Set([item.uid, other.uid]), result });

async function run() {
  setFinding(finding);
  const options = context.dockerImageUpdateOptions(item);
  assert.deepEqual(Array.from(options, option => option.targetReference), ["ghcr.io/team/app:v1", "ghcr.io/team/app:v2"]);
  assert.match(context.dockerImageUpdateButton(item, finding), /aria-label="Update operator&lt;app&gt;"/);
  const automation = vm.runInContext("workloadAutoUpdates", context);
  automation.set(connection.id, { status: { available: true, schedule_enabled: true, enrolled: { [item.uid]: {} } } });
  const cell = context.workloadUpdateContent(item, "v1");
  assert.match(cell, /Auto-update on.*>Auto<.*data-action="update-docker-container".*>Update</);
  assert.match(cell, /title="v1 → v2 · New build"/);
  assert.doesNotMatch(cell, /class="workload-image-update"/, "manual action replaces the redundant visible finding");
  automation.clear();
  connection.access_mode = "read_only";
  assert.equal(context.dockerImageUpdateButton(item, finding), "");
  assert.match(context.workloadUpdateContent(item, "v1"), />↑ v2</);
  connection.access_mode = "manage";
  assert.equal(context.dockerImageUpdateOptions({ ...item, docker: { ...item.docker, state: "paused" } }).length, 0);
  assert.equal(context.dockerImageUpdateOptions({ ...item, labels: { "com.docker.swarm.service.id": "swarm" } }, finding).length, 0);

  const local = {
    ...item, images: ["localhost:5000/team/app"],
    docker: { ...item.docker, image_update: {
      source: "local_tag", reference: "localhost:5000/team/app", running_id: digest("1"), available_id: digest("4"),
    } },
  };
  assert.equal(context.dockerImageUpdateOptions(local, null)[0].targetReference, "localhost:5000/team/app:latest");
  assert.equal(context.dockerImageUpdateOptions(local, null)[0].source, "local_tag");

  const oldFinding = { ...finding, status: "current", newer_tag_image_id: undefined };
  setFinding(oldFinding);
  context.api = async (endpoint, request) => {
    requests.push([endpoint, request]);
    assert.equal(request.method, "POST");
    return oldFinding;
  };
  await context.showDockerImageUpdateConfirmation(trigger);
  assert.match(requests[0][0], /\/check-image$/);
  assert.match(markup, /Could not verify ghcr.io\/team\/app:v2/);
  assert.doesNotMatch(markup, /data-update-submit/);

  context.api = async (endpoint, request) => {
    requests.push([endpoint, request]);
    return finding;
  };
  await context.showDockerImageUpdateConfirmation(trigger);
  assert.equal(requests.length, 2);
  assert.match(markup, /operator&lt;app&gt;/);
  assert.match(markup, /Production · compose-project \/ app/);
  assert.match(markup, /service interruption/);
  assert.match(markup, /Docker reuses mounted data/);
  assert.match(markup, /value="0" checked/);
  assert.match(markup, /Compose still owns the service’s image tag/);
  modal.querySelector("fieldset").change({ target: { value: "1" } });
  assert.equal(modal.querySelector("[data-update-target]").textContent, "ghcr.io/team/app:v2");
  assert.equal(modal.querySelector("[data-update-compose]").hidden, false);

  setFinding(finding);
  let finish;
  context.api = (endpoint, request) => {
    requests.push([endpoint, request]);
    return new Promise(resolve => { finish = resolve; });
  };
  const activeModal = modal;
  const update = context.performDockerImageUpdate(item, options[1], modal);
  await context.performDockerImageUpdate(item, options[1], modal);
  assert.equal(requests.length, 3);
  const endpoint = `/api/v1/connections/host/docker/containers/${item.uid}/update`;
  assert.equal(requests[2][0], endpoint);
  assert.deepEqual(JSON.parse(requests[2][1].body), {
    confirmed: true, source: "registry", reference: item.images[0], observed_image_id: digest("1"),
    target_tag: "v2", target_image_id: digest("3"),
  });
  assert.equal(activeModal.querySelector("[data-update-submit]").disabled, true);
  finish({ warning: "Check service health." });
  await update;
  assert.equal(modal, undefined);
  assert.match(toasts[0], /operator<app> updated · Check service health/);
  assert.deepEqual(refreshes, [["host"]]);
  assert.equal(context.dockerImageUpdateOptions(item).length, 0);
  assert.equal(context.dockerImageUpdateOptions(other).length, 2);

  setFinding({ ...finding, checked_at: "2026-11-29T12:00:00Z" });
  await context.showDockerImageUpdateConfirmation(trigger);
  context.api = async () => { throw Object.assign(new Error("The target moved."), { status: 409 }); };
  await context.performDockerImageUpdate(item, context.dockerImageUpdateOptions(item)[0], modal);
  assert.match(modal.querySelector("[data-update-error]").textContent, /The target moved\. Refresh workloads and check images again/);
  assert.equal(modal.querySelector("[data-update-submit]").disabled, true);
  assert.equal(context.dockerImageUpdateOptions(item).length, 1);
  assert.equal(context.dockerImageUpdateOptions(other).length, 2);
  assert.deepEqual(refreshes, [["host"], ["host"]]);

  await context.showDockerImageUpdateConfirmation(trigger);
  context.api = async () => { throw Object.assign(new Error("A Docker operation is running on this connection"), { status: 423 }); };
  await context.performDockerImageUpdate(item, context.dockerImageUpdateOptions(item)[0], modal);
  assert.match(modal.querySelector("[data-update-error]").textContent, /A Docker operation is running/);
  assert.equal(modal.querySelector("[data-update-submit]").disabled, false);
  assert.equal(context.dockerImageUpdateOptions(item).length, 1);
}

run().catch(error => { console.error(error); process.exitCode = 1; });
