"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const connection = (id, mode = "direct") => ({ id, name: id, kind: "docker", mode });
const filters = () => ({ search: "", connection: [], namespace: [], status: "" });
const digest = value => "sha256:" + value.repeat(64);
const container = (index, options = {}) => ({
  platform: "docker", kind: "Container", connection_id: "local", name: `worker-${index}`,
  uid: index.toString(16).padStart(64, "0"), state: "running", images: ["ghcr.io/app/worker:stable"],
  docker: { image_id: digest("a") }, ...options,
});
const registry = (item, status, options = {}) => ({
  status, source: "registry", reference: item.images[0], observed_image_id: item.docker.image_id,
  running_id: digest("a"), registry_id: status === "current" ? digest("a") : digest("b"),
  checked_at: "2026-11-29T14:00:00Z", ...options,
});

function setup(workloads, api, connections = [connection("local")]) {
  const state = {
    workloads, connections, filters: filters(), route: { path: "/workloads" },
    workloadImageCheckResults: new Map(), workloadImageCheck: null, workloadImageCheckSummary: null,
    selectedWorkloads: new Set(["existing-selection"]), workloadCollapsedGroups: new Set(["local|workers"]),
  };
  const panel = {}, button = {}, status = {}, updateFilter = {};
  const notices = [];
  const elements = { "workload-image-check": panel, "workload-image-update-filter": updateFilter, "check-workload-images": button, "workload-image-check-status": status };
  let handleAction;
  const context = vm.createContext({
    state, api, AbortController, setTimeout, clearTimeout, WORKLOAD_STREAM_RENDER_MS: 1,
    AuthenticationRequired: class extends Error {},
    document: { getElementById: id => elements[id] },
    filterIncludes: (values, value) => !values.length || values.includes(value),
    composeProjectName: () => "", composeServiceName: () => "",
    toast: message => notices.push(message),
    registerActionHandler: (_domain, actions, handler) => {
      assert(actions.includes("check-workload-images"));
      handleAction = handler;
    },
  });
  for (const file of ["10-workloads", "11-workload-image-checks", "73-workload-actions"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "src/app", file + ".js"), "utf8"), context);
  }
  context.updateWorkloadView = () => {};
  const click = () => handleAction("check-workload-images", {});
  return { context, state, panel, button, status, click, notices, updateFilter, toggleUpdates: () => handleAction("toggle-workload-image-updates", {}) };
}

async function checkFilteredQueue() {
  const primary = container(1);
  const duplicate = container(2);
  const differentImage = container(3, { docker: { image_id: digest("b") } });
  const platform = container(4, { docker: { image_id: digest("a"), image_manifest_id: digest("c") } });
  const stopped = container(5, { state: "exited" });
  const other = container(6, { connection_id: "remote" });
  const agent = container(7, { connection_id: "agent" });
  const unknownID1 = container(8, { docker: {} });
  const unknownID2 = container(9, { docker: {} });
  const ignored = container(10, { name: "database", images: ["postgres:17"] });
  const all = [primary, duplicate, differentImage, platform, stopped, other, agent, unknownID1, unknownID2, ignored];
  const calls = [];
  const { state, context, button, status, click, updateFilter, toggleUpdates } = setup(all, async (request, options) => {
    assert.equal(options.method, "POST");
    assert(options.signal instanceof AbortSignal);
    const item = all.find(item => request.endsWith(`/${item.uid}/check-image`));
    assert(item);
    calls.push(item.uid);
    if (item === unknownID1) return registry(item, "unknown", { detail: "This tag could not be checked." });
    if (item === unknownID2) throw new Error("Offline");
    if (item === differentImage) return registry(item, "current", { newer_tag: "v3" });
    return registry(item, "update_available");
  }, [connection("local"), connection("remote"), connection("agent", "agent")]);
  context.updateWorkloadImageCheckControls();
  assert.equal(button.disabled, true);
  assert.equal(updateFilter.hidden, true);
  assert.match(status.textContent, /one Direct Docker connection/);
  await click();
  assert.deepEqual(calls, []);
  state.filters.connection = ["local", "agent"];
  state.filters.search = "worker-";
  context.updateWorkloadImageCheckControls();
  assert.equal(button.disabled, false);
  assert.match(status.textContent, /Anonymous checks for public tags on Docker Hub and GitHub Container Registry \(GHCR\)/);
  assert.deepEqual(calls, []);
  const pending = click();
  assert.equal(button.textContent, "Cancel check");
  await pending;
  assert.equal(button.textContent, "Check images");
  assert.deepEqual(calls, [primary, differentImage, platform, unknownID1, unknownID2].map(item => item.uid));
  assert.match(status.textContent, /Checked 5 of 5 images on local · 3 with updates · 2 unavailable/);
  assert.match(status.textContent, /Anonymous checks for public tags on Docker Hub and GitHub Container Registry \(GHCR\)/);
  assert.equal(context.workloadRegistryImageResult(duplicate).status, "update_available");
  assert.equal(context.workloadRegistryImageResult(differentImage).status, "current");
  assert.equal(context.workloadRegistryImageResult(unknownID1).detail, "This tag could not be checked.");
  assert.equal(context.workloadRegistryImageResult(unknownID2).status, "unknown");
  assert.equal(context.workloadRegistryImageResult(container(11)), null);
  assert.equal(context.workloadRegistryImageResult({ ...primary, docker: { image_id: digest("d") } }), null);
  assert.equal(context.workloadRegistryImageResult({ ...primary, state: "exited" }), null);
  assert.deepEqual([...state.selectedWorkloads], ["existing-selection"]);
  assert.deepEqual([...state.workloadCollapsedGroups], ["local|workers"]);
  assert.equal(updateFilter.hidden, false);
  await toggleUpdates();
  context.updateWorkloadImageCheckControls();
  assert.equal(updateFilter.textContent, "Show all workloads");
  const matches = context.filteredWorkloads();
  assert.deepEqual(Array.from(context.workloadImageUpdateView(matches), item => item.uid),
    [primary, duplicate, differentImage, platform].map(item => item.uid));
  assert.equal(context.workloadImageCheckScope(matches).groups.length, 5);
  await toggleUpdates();
  assert.equal(context.workloadImageUpdateView(matches), matches);
  state.workloads = [...state.workloads, container(11)];
  context.updateWorkloadImageCheckControls();
  assert.match(status.textContent, /Compare 5 images on local/);
}

async function checkBoundsAndCancellation() {
  const all = Array.from({ length: 25 }, (_, index) => container(index + 1, { images: [`nginx:${index}`] }));
  let requests = 0;
  let active = 0;
  let peak = 0;
  let hold = false;
  const held = [];
  const { state, context, status, click } = setup(all, async (request, { signal }) => {
    requests++;
    peak = Math.max(peak, ++active);
    if (hold) await new Promise(resolve => held.push({ resolve, signal }));
    else await Promise.resolve();
    active--;
    return registry(all.find(item => request.endsWith(`/${item.uid}/check-image`)), "current");
  });
  await click();
  assert.equal(requests, 25);
  assert.equal(peak, 2);
  assert.match(status.textContent, /Checked 25 of 25/);
  hold = true;
  state.workloadImageCheckResults.clear();
  const pending = click();
  assert.equal(held.length, 2);
  await click();
  assert(held.every(({ signal }) => signal.aborted));
  for (const { resolve } of held.splice(0)) resolve();
  await pending;
  assert.equal(requests, 27);
  assert.equal(state.workloadImageCheckResults.size, 0);
  assert.match(status.textContent, /Check canceled/);

  const pendingBeforeRouteChange = click();
  context.stopWorkloadImageCheck();
  state.route = { path: "/activity" };
  for (const { resolve } of held) resolve();
  await pendingBeforeRouteChange;
  assert.equal(state.workloadImageCheckResults.size, 0);
}

async function checkRateLimitAndMismatchedEvidence() {
  const item = container(1);
  const errors = [];
  let result = registry(item, "update_available", { observed_image_id: digest("d") });
  let requests = 0;
  const { context, status, click } = setup([item], async () => {
    requests++;
    if (errors.length) throw Object.assign(new Error("Rate limited"), { status: 429, retryAfter: errors.shift() });
    return result;
  });
  errors.push("0");
  await click();
  assert.equal(requests, 2);
  assert.equal(context.workloadRegistryImageResult(item).status, "unknown");

  errors.push("60");
  await click();
  assert.equal(requests, 3);
  assert.match(status.textContent, /Checked 0 of 1 image.*rate limit reached/);

  result = registry(item, "update_available", { running_id: digest("d") });
  await click();
  assert.equal(context.workloadRegistryImageResult(item).status, "update_available");
}

async function checkFilterChangeAndRetention() {
  const kept = container(1);
  const sameImage = container(2);
  const pending = container(3, { images: ["nginx:stable"] });
  const held = [];
  const { state, context, button, status, click, notices } = setup([kept, sameImage, pending], (request, { signal }) => {
    if (request.endsWith(`/${kept.uid}/check-image`)) return Promise.resolve(registry(kept, "update_available"));
    return new Promise(resolve => held.push({ resolve, signal }));
  });
  let paints = 0;
  context.updateWorkloadView = () => { paints++; };
  const initial = click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(context.workloadRegistryImageResult(kept).status, "update_available");
  await new Promise(resolve => setTimeout(resolve, 5));
  assert(paints > 0, "completed checks paint while another request is pending");
  assert.equal(held.length, 1);
  state.filters.search = "worker-1";
  context.updateWorkloadImageCheckControls();
  assert(held[0].signal.aborted);
  assert.equal(button.textContent, "Check images");
  assert.match(status.textContent, /Compare 1 image on local/);
  assert.match(notices[0], /canceled after the workload filters changed/);
  held[0].resolve(registry(pending, "update_available"));
  await initial;
  assert.equal(context.workloadRegistryImageResult(pending), null);
  assert.equal(context.workloadRegistryImageResult(sameImage).status, "update_available");
  state.workloads = [kept, container(4)];
  context.pruneWorkloadImageCheckResults();
  assert.equal(context.workloadRegistryImageResult(kept).status, "update_available");
  assert.equal(context.workloadRegistryImageResult(sameImage), null);
  assert.equal(context.workloadRegistryImageResult(container(4)), null);
  state.workloads = [container(4)];
  context.pruneWorkloadImageCheckResults();
  assert.equal(state.workloadImageCheckResults.size, 0);

  state.workloads = [kept];
  await click();
  assert(state.workloadImageCheckSummary);
  assert.equal(state.workloadImageCheckResults.size, 1);
  context.clearWorkloadImageChecks();
  assert.equal(state.workloadImageCheckResults.size, 0);
  assert.equal(state.workloadImageCheckSummary, null);
}

async function run() {
  await checkFilteredQueue();
  await checkBoundsAndCancellation();
  await checkRateLimitAndMismatchedEvidence();
  await checkFilterChangeAndRetention();
  console.log("workload image check queue checks passed");
}

run().catch(error => { console.error(error); process.exitCode = 1; });
