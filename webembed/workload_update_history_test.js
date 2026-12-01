"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const state = {
  route: { params: new URLSearchParams() },
  connections: [{ id: "edge", name: "Edge", kind: "docker" }, { id: "cluster", name: "Cluster", kind: "kubernetes" }],
};
const location = { hash: "#/workloads" };
const requests = [];
let elements, dialogMarkup;

function element(properties = {}) {
  return {
    addEventListener(type, listener) { this[type] = listener; },
    setAttribute(key, value) { this[key] = value; },
    classList: { toggle() {} },
    focus() {},
    ...properties,
  };
}

function fixtures() {
  const list = element({ parentElement: {}, innerHTML: "",
    insertAdjacentHTML(_position, markup) { this.innerHTML += markup; },
  });
  const controls = new Map([
    [".update-history-list", list],
    [".update-history-results", list.parentElement],
    ["[data-update-history-failures]", element()],
    ["[data-update-history-notice]", element()],
    ["[data-update-history-refresh]", element()],
    ["[data-update-history-more]", element()],
  ]);
  elements = new Map([
    ["workload-update-history", element({ isConnected: true, querySelector: selector => controls.get(selector) })],
    ["update-history-connection", element()],
    ["update-history-trigger", element()],
  ]);
  return { list, controls, section: elements.get("workload-update-history") };
}

const context = vm.createContext({
  state, location, URLSearchParams, AbortController,
  showModal(content) { dialogMarkup = content; },
  AuthenticationRequired: class extends Error {},
  history: { replaceState(_state, _title, hash) { location.hash = hash; } },
  document: { getElementById: id => elements.get(id) },
  directDockerConnection: item => item.kind === "docker",
  resourcePicker: (id, label, _placeholder, options, selected) => `<div id="${id}" aria-label="${label}" data-selected="${selected}">${options.flat().join(" ")}</div>`,
  resourceRelatedRoute: pathname => pathname,
  activityQuery: values => new URLSearchParams(values).toString(),
  formatTime: (timestamp, includeDate) => includeDate ? "Nov 29, 2026, 11:01:02 PM" : "11:01:02 PM",
  html: value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
  api: (url, options) => new Promise((resolve, reject) => {
    requests.push({ query: new URLSearchParams(url.split("?")[1]), signal: options.signal, resolve, reject });
  }),
});

for (const file of ["17-workload-update-history.js", "45-event-log-pivot.js"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "src", "app", file), "utf8"), context);
}

const digest = "sha256:" + "a".repeat(64);
const attempt = { id: "attempt-1", workload_name: "api<primary>", container_id: "a".repeat(64), connection_id: "edge",
  connection_name: "Edge", connection_current: true, compose_project: "production", reference: "nginx:stable",
  previous_digest: digest, previous_digest_type: "docker_image_id", attempted_digest: "sha256:" + "b".repeat(64),
  attempted_digest_type: "oci_config_digest", started_at: "2026-11-30T04:01:02Z", outcome: "rolled_back",
  detail: "Readiness check failed <timeout>", trigger: "automatic",
};

const settle = () => new Promise(resolve => setImmediate(resolve));

async function test() {
  const markup = context.workloadUpdateHistoryView();
  assert.match(markup, /All connections.*Edge/);
  assert.match(markup, /id="update-history-trigger" aria-label="Trigger" data-selected="all">.*All triggers.*Manual.*Automatic/);
  assert.doesNotMatch(markup, /Cluster/);
  state.route.params = new URLSearchParams({ update_history: "1" });
  location.hash = "#/workloads?update_history=1";
  const first = fixtures();
  context.bindWorkloadUpdateHistory();
  assert.equal(requests[0].query.has("connection_id"), false);
  assert.equal(requests[0].query.has("trigger"), false);
  assert.equal(first.controls.get("[data-update-history-notice]").textContent, "Loading update history…");
  requests[0].resolve({ attempts: [attempt], next_cursor: "older-1" });
  await settle();
  assert.match(first.list.innerHTML, /api&lt;primary>.*[\s\S]*Rolled back/);
  assert.match(first.list.innerHTML, /Nov 29, 2026, 11:01:02 PM/);
  assert.match(markup, /<table[\s\S]*<th scope="col">Time<\/th>[\s\S]*<th scope="col">Actions<\/th>/);
  assert.doesNotMatch(first.list.innerHTML, /<details|Readiness check failed|Previous Docker image ID/);
  const openDetails = (page, id) => page.section.click({ target: { closest: () => ({ focus() {}, dataset: { historyDetails: id } }) } });
  openDetails(first, attempt.id);
  assert.match(dialogMarkup, /Compose project<\/dt><dd>production/);
  assert.match(dialogMarkup, /Readiness check failed &lt;timeout>/);
  assert.match(dialogMarkup, /Previous Docker image ID/);
  assert.match(dialogMarkup, new RegExp(digest));
  assert.match(first.list.innerHTML, /history_return=%2Fworkloads%3Fupdate_history%3D1/);

  const more = first.controls.get("[data-update-history-more]");
  more.click();
  more.click();
  assert.equal(requests.length, 2, "ignore duplicate load more while a page is pending");
  assert.equal(requests[1].query.get("cursor"), "older-1");
  requests[1].reject(new Error("network error"));
  await settle();
  assert.match(first.controls.get("[data-update-history-notice]").textContent, /Could not load more/);
  assert.match(first.list.innerHTML, /api&lt;primary>/);
  more.click();
  requests[2].resolve({ attempts: [attempt, { ...attempt, id: "attempt-2", workload_name: "retired", connection_current: false, outcome: "interrupted" }] });
  await settle();
  assert.equal(first.list.innerHTML.match(/class="update-history-attempt"/g).length, 2, "append unseen attempts, without duplicating a retained page boundary");
  assert.match(first.list.innerHTML, /Logs unavailable/);
  openDetails(first, "attempt-2");
  assert.match(dialogMarkup, /Connection no longer current/);
  assert.equal(more.hidden, true);

  state.route.restoreUpdateHistory = true;
  const returning = fixtures();
  context.bindWorkloadUpdateHistory();
  assert.equal(requests.length, 3, "returning from logs restores the loaded history page");
  assert.match(returning.list.innerHTML, /retired/);
  elements.get("update-history-connection").valuechange({ detail: { value: "connection:edge" } });
  assert.equal(requests[3].query.get("connection_id"), "edge");
  returning.controls.get("[data-update-history-failures]").change({ target: { checked: true } });
  assert.equal(requests[3].signal.aborted, true);
  assert.equal(requests[4].query.get("failures_only"), "true");
  assert.equal(location.hash, "#/workloads?update_history=1&history_connection=edge&history_failures=1");
  requests[3].resolve({ attempts: [attempt] });
  requests[4].resolve({ attempts: [] });
  await settle();
  assert.equal(returning.list.parentElement.hidden, true);
  assert.equal(returning.controls.get("[data-update-history-notice]").textContent, "No failed update attempts for this connection.");

  returning.controls.get("[data-update-history-refresh]").click();
  requests[5].resolve({ attempts: [attempt] });
  await settle();
  assert.match(returning.list.innerHTML, /history_return=%2Fworkloads%3Fupdate_history%3D1%26history_connection%3Dedge%26history_failures%3D1/);
  returning.controls.get("[data-update-history-refresh]").click();
  requests[6].reject(new Error("network error"));
  await settle();
  assert.match(returning.list.innerHTML, /api&lt;primary>/, "retain the last successful results if a refresh fails");
  assert.match(returning.controls.get("[data-update-history-notice]").textContent, /Use Refresh history to try again/);
  assert.match(first.list.innerHTML, /Automatic/);
  assert.equal((first.list.innerHTML.match(/class="history-day"/g) || []).length, 1, "append keeps a single day heading across a page boundary");
  state.route.restoreUpdateHistory = false;
  const reopened = fixtures();
  context.bindWorkloadUpdateHistory();
  requests[7].resolve({ attempts: [{ ...attempt, trigger: "manual", outcome: "failed", detail: "Manual pull failed" }] });
  await settle();
  openDetails(reopened, attempt.id);
  assert.match(dialogMarkup, /Manual pull failed/, "opening the tab again sees newly recorded failures");

  const selectTrigger = value => elements.get("update-history-trigger").valuechange({ detail: { value } });
  selectTrigger("automatic");
  const automaticPath = "/workloads?update_history=1&history_connection=edge&history_failures=1&history_trigger=automatic";
  assert.equal(location.hash, `#${automaticPath}`);
  assert.equal(requests[8].query.toString(), "limit=25&connection_id=edge&failures_only=true&trigger=automatic");
  requests[8].resolve({ attempts: [] });
  await settle();
  assert.equal(reopened.controls.get("[data-update-history-notice]").textContent, "No failed automatic update attempts for this connection.");

  reopened.controls.get("[data-update-history-refresh]").click();
  assert.equal(requests[9].query.get("trigger"), "automatic");
  requests[9].resolve({ attempts: [attempt], next_cursor: "older-automatic" });
  await settle();
  reopened.controls.get("[data-update-history-more]").click();
  assert.equal(requests[10].query.toString(), "limit=25&connection_id=edge&failures_only=true&trigger=automatic&cursor=older-automatic");
  requests[10].resolve({ attempts: [{ ...attempt, id: "older", workload_name: "older" }] });
  await settle();
  assert.ok(reopened.list.innerHTML.includes(`history_return=${encodeURIComponent(automaticPath)}`));

  state.route.restoreUpdateHistory = true;
  const filteredReturn = fixtures();
  context.bindWorkloadUpdateHistory();
  assert.equal(requests.length, 11, "returning from filtered logs reuses the loaded pages");
  assert.match(filteredReturn.list.innerHTML, /older/);
  selectTrigger("manual");
  assert.equal(requests[11].query.get("trigger"), "manual");
  assert.equal(requests[11].query.has("cursor"), false, "changing trigger starts a new result set");
  selectTrigger("all");
  assert.equal(requests[11].signal.aborted, true);
  assert.equal(requests[12].query.toString(), "limit=25&connection_id=edge&failures_only=true");
  assert.doesNotMatch(location.hash, /history_trigger/);
  requests[12].resolve({ attempts: [attempt] });
  await settle();

  state.route = { params: new URLSearchParams({ update_history: "1", history_trigger: "manual" }) };
  assert.match(context.workloadUpdateHistoryView(), /id="update-history-trigger"[^>]*data-selected="manual"/);
  fixtures();
  context.bindWorkloadUpdateHistory();
  assert.equal(requests[13].query.get("trigger"), "manual", "deep links restore the trigger filter");
  requests[13].resolve({ attempts: [] });
  await settle();
  state.route.params.set("history_trigger", "unknown");
  assert.match(context.workloadUpdateHistoryView(), /id="update-history-trigger"[^>]*data-selected="all"/);
  fixtures();
  context.bindWorkloadUpdateHistory();
  assert.equal(requests[14].query.has("trigger"), false, "unknown deep-link values fall back to all triggers");
  requests[14].resolve({ attempts: [] });
  await settle();

  const manual = context.updateHistoryAttemptRow({ ...attempt, trigger: "manual", attempted_reference: "nginx:1.28" }, "/workloads?update_history=1");
  assert.match(manual, /Manual/);
  assert.match(manual, /nginx:[\s\S]*stable → 1.28/);
  context.showUpdateHistoryDetails({ ...attempt, attempted_reference: "nginx:1.28" });
  assert.match(dialogMarkup, /nginx:stable[\s\S]*nginx:1.28/);
  console.log("Workload update history checks passed");
}

test().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
