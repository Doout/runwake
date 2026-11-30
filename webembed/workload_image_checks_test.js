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
  const panel = {}, button = {}, status = {}, updateFilter = { setAttribute(key, value) { this[key] = value; } }, menu = {}, reason = {};
  const notices = [];
  const elements = { "workload-image-check": panel, "workload-image-update-filter": updateFilter, "check-workload-images": button, "workload-image-check-status": status, "workload-more-options": menu, "workload-image-check-reason": reason };
  const timers = new Map();
  let timerID = 0;
  let handleAction;
  let clock = Date.parse("2026-11-29T14:00:00Z");
  class TestDate extends Date { static now() { return clock; } }
  const context = vm.createContext({
    state, api, AbortController, setTimeout, clearTimeout, WORKLOAD_STREAM_RENDER_MS: 1,
    Date: TestDate,
    setInterval: callback => { timers.set(++timerID, callback); return timerID; },
    clearInterval: id => timers.delete(id),
    AuthenticationRequired: class extends Error {},
    document: { getElementById: id => elements[id] },
    filterIncludes: (values, value) => !values.length || values.includes(value),
    composeProjectName: () => "", composeServiceName: () => "",
    html: value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
    formatTime: value => value,
    toast: message => notices.push(message),
    registerActionHandler: (_domain, actions, handler) => {
      assert(actions.includes("check-workload-images"));
      handleAction = handler;
    },
  });
  for (const file of ["10-workloads", "11-workload-image-checks", "14-workload-image-updates", "15-workload-auto-updates", "73-workload-actions"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "src/app", file + ".js"), "utf8"), context);
  }
  context.updateWorkloadView = () => {};
  const click = () => handleAction("check-workload-images", {});
  return { context, state, panel, button, status, reason, menu, click, notices, updateFilter, elements, timers,
    advanceClock: ms => { clock += ms; },
    toggleUpdates: () => handleAction("toggle-workload-image-updates", {}),
    toggleSchedule: connection => handleAction("toggle-workload-image-schedule", { target: { dataset: { connection } } }),
  };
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
  const { state, context, button, status, reason, menu, panel, click, updateFilter, toggleUpdates } = setup(all, async (request, options) => {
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
  assert.match(reason.textContent, /one Direct Docker connection/);
  assert.equal(menu.hidden, false);
  assert.equal(panel.hidden, true);
  await click();
  assert.deepEqual(calls, []);
  state.filters.connection = ["local", "agent"];
  state.filters.search = "worker-";
  context.updateWorkloadImageCheckControls();
  assert.equal(button.disabled, false);
  assert.equal(reason.textContent, "");
  assert.deepEqual(calls, []);
  const pending = click();
  assert.equal(button.textContent, "Cancel check");
  await pending;
  assert.equal(button.textContent, "Check images");
  assert.deepEqual(calls, [primary, differentImage, platform, unknownID1, unknownID2].map(item => item.uid));
  assert.match(status.textContent, /Checked 5 of 5 images on local · 3 with updates · 2 unavailable/);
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
  assert.match(updateFilter.textContent, /Updates available \(\d+\)/);
  assert.equal(updateFilter["aria-pressed"], "true");
  const matches = context.filteredWorkloads();
  assert.deepEqual(Array.from(context.workloadImageUpdateView(matches), item => item.uid),
    [primary, duplicate, differentImage, platform].map(item => item.uid));
  assert.equal(context.workloadImageCheckScope(matches).groups.length, 5);
  await toggleUpdates();
  assert.equal(context.workloadImageUpdateView(matches), matches);
  state.workloads = [...state.workloads, container(11)];
  context.updateWorkloadImageCheckControls();
  assert.equal(status.textContent, "");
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
  assert.equal(status.textContent, "");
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

async function checkScheduledResultsAndControls() {
  const item = container(1);
  const stale = container(2);
  const stopped = container(3, { state: "exited" });
  const second = container(4, { connection_id: "remote" });
  const calls = [];
  let enabled = true;
  let heldWrite;
  let heldRead;
  let holdRead = false;
  const nextCheck = "2026-11-29T15:00:00Z";
  let lastCheck = "2026-11-29T14:00:00Z";
  const results = {
    [item.uid]: registry(item, "update_available", { newer_tag: "v4" }),
    [stale.uid]: registry(stale, "update_available", { observed_image_id: digest("d") }),
    [stopped.uid]: registry(stopped, "update_available"),
    [second.uid]: registry(second, "update_available"),
  };
  const { context, state, elements, timers, updateFilter, toggleUpdates, toggleSchedule, click, advanceClock } = setup(
    [item, stale, stopped, second],
    async (request, options) => {
      const method = options.method || "GET";
      calls.push([method, request]);
      if (method === "POST") return registry(item, "current", { checked_at: "2026-11-29T14:05:00Z" });
      if (request.includes("/remote/")) return { enabled: false, results: {} };
      if (method === "PUT") await new Promise(resolve => {
        heldWrite = () => { enabled = JSON.parse(options.body).enabled; resolve(); };
      });
      if (method === "GET" && holdRead) await new Promise(resolve => { heldRead = { resolve, signal: options.signal }; });
      return enabled
        ? { enabled, last_checked_at: lastCheck, next_check_at: nextCheck, results: { ...results } }
        : { enabled, results: {} };
    },
    [connection("local"), connection("remote"), connection("agent", "agent"), { id: "cluster", kind: "kubernetes" }],
  );
  let scheduleScroller = { scrollLeft: 200 };
  const rows = elements["workload-image-schedule-rows"] = {
    dataset: { connection: "local" }, contains: () => false,
    querySelector: () => scheduleScroller,
    set innerHTML(markup) { this.markup = markup; scheduleScroller = { scrollLeft: 0 }; },
    get innerHTML() { return this.markup; },
  };
  context.startWorkloadImageSchedulePolling();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["local", "remote"].map(id => ["GET", `/api/v1/connections/${id}/docker/image-check-schedule`]));
  assert.equal(timers.size, 1);
  assert.equal(scheduleScroller.scrollLeft, 200);
  assert.match(rows.innerHTML, /Turn off hourly image checks for local/);
  assert.match(context.workloadImageScheduleRow(connection("remote")), /Turn on hourly image checks for remote/);
  assert.match(rows.innerHTML, /<th scope="col">Last check<\/th>[\s\S]*<time datetime="2026-11-29T14:00:00Z"/);
  assert.match(rows.innerHTML, /<th scope="col">Next check<\/th>[\s\S]*<time datetime="2026-11-29T15:00:00Z"/);
  assert.equal(context.workloadRegistryImageResult(item).status, "update_available");
  assert.equal(context.workloadRegistryImageResult(stale), null);
  assert.equal(context.workloadRegistryImageResult(stopped), null);
  assert.equal(context.workloadRegistryImageResult(second), null);
  assert.equal(context.workloadRegistryImageResult({ ...item, images: ["nginx:stable"] }), null);
  assert.equal(context.workloadRegistryImageResult(container(5)), null);
  context.updateWorkloadImageCheckControls();
  assert.equal(updateFilter.hidden, false);
  await toggleUpdates();
  assert.deepEqual(Array.from(context.workloadImageUpdateView(context.filteredWorkloads()), item => item.uid), [item.uid]);
  await toggleUpdates();

  state.filters.search = "v4";
  assert.deepEqual(Array.from(context.filteredWorkloads(), item => item.uid), [item.uid]);
  await click();
  assert.equal(context.workloadRegistryImageResult(item).status, "current");
  lastCheck = "2026-11-29T15:00:00Z";
  results[item.uid] = registry(item, "update_available", { checked_at: lastCheck });
  advanceClock(60 * 60 * 1000);
  for (const tick of timers.values()) tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(context.workloadRegistryImageResult(item).status, "update_available");

  state.filters.connection = ["local"];
  context.updateWorkloadImageCheckControls();
  assert.match(rows.innerHTML, />On/);
  assert.doesNotMatch(rows.innerHTML, /remote/);
  const saving = toggleSchedule("local");
  await toggleSchedule("local");
  assert.equal(calls.filter(([method]) => method === "PUT").length, 1);
  assert.match(rows.innerHTML, /aria-disabled="true">Saving…/);
  heldWrite();
  await saving;
  assert.match(rows.innerHTML, />Off/);
  assert.doesNotMatch(rows.innerHTML, /<time datetime=/);
  assert.match(rows.innerHTML, /Turn on hourly image checks for local/);
  assert.equal(context.workloadRegistryImageResult(item).status, "current");

  const enabling = toggleSchedule("local");
  heldWrite();
  await enabling;
  assert.match(rows.innerHTML, />On/);
  assert.equal(context.workloadRegistryImageResult(item).status, "update_available");

  holdRead = true;
  state.connections[0].updated_at = "2026-11-29T16:00:00Z";
  context.startWorkloadImageSchedulePolling();
  assert.equal(context.workloadRegistryImageResult(item).status, "current");
  context.clearWorkloadImageChecks();
  assert.equal(timers.size, 0);
  assert.equal(heldRead.signal.aborted, true);
  heldRead.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(context.workloadRegistryImageResult(item), null);
}

async function checkSchedulePollingCadence() {
  const ids = ["off", "due", "running", "failed", "later", "also-off"];
  const pending = [];
  const calls = [];
  const { context, timers, advanceClock } = setup([], (request, { signal }) => new Promise((resolve, reject) => {
    const id = request.split("/")[4];
    calls.push(id);
    pending.push({ id, resolve, reject, signal });
  }), ids.map(id => connection(id)));
  const statuses = {
    off: { enabled: false },
    due: { enabled: true, next_check_at: "2026-11-29T14:01:00Z" },
    running: { enabled: true, running: true },
    later: { enabled: true, next_check_at: "2026-11-29T15:00:00Z" },
    "also-off": { enabled: false },
  };
  const flush = async () => {
    for (const { id, resolve, reject } of pending.splice(0)) {
      if (statuses[id]) resolve(statuses[id]);
      else reject(new Error("Network error"));
    }
    await new Promise(resolve => setImmediate(resolve));
  };
  const tick = ms => {
    advanceClock(ms);
    for (const callback of timers.values()) callback();
  };
  context.startWorkloadImageSchedulePolling();
  assert.deepEqual(calls, ids.slice(0, 4));
  tick(0);
  assert.equal(calls.length, 4);
  await flush();
  assert.deepEqual(calls, ids);
  await flush();

  tick(30000);
  assert.deepEqual(calls.slice(6), ["running", "failed"]);
  await flush();
  tick(30000);
  assert.deepEqual(calls.slice(8), ["due", "running", "failed"]);
  await flush();
  context.queueWorkloadImageScheduleReads([connection("later")], true);
  assert.deepEqual(calls.slice(11), ["later"]);
  await flush();
  tick(9 * 60 * 1000);
  assert.deepEqual(calls.slice(12), ["off", "due", "running", "failed"]);
  await flush();
  assert.deepEqual(calls.slice(16), ["also-off"]);
  context.stopWorkloadImageSchedulePolling();
  assert.equal(pending[0].signal.aborted, true);
  await flush();
  assert.equal(timers.size, 0);
}

async function run() {
  await checkFilteredQueue();
  await checkBoundsAndCancellation();
  await checkRateLimitAndMismatchedEvidence();
  await checkFilterChangeAndRetention();
  await checkScheduledResultsAndControls();
  await checkSchedulePollingCadence();
  console.log("workload image check queue checks passed");
}

run().catch(error => { console.error(error); process.exitCode = 1; });
