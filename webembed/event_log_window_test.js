"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "src", "app", "45-event-log-pivot.js"), "utf8");
const eventLogWindow = vm.runInNewContext(`${source}\neventLogWindow`);
const historyLink = vm.runInNewContext(`${source}\nupdateHistoryLogsLink`, {
  URLSearchParams,
  activityQuery: request => new URLSearchParams(request),
  resourceRelatedRoute: (route, allowed) => allowed.includes(route.split("?")[0]) ? route : "",
});
const originalID = "a".repeat(64), replacementID = "b".repeat(64);
const attempt = { id: "attempt", connection_current: true, connection_id: "docker", workload_name: "app", container_id: originalID, replacement_container_id: replacementID, outcome: "updated", finished_at: "2026-11-29T17:05:00Z" };
const paramsFor = item => new URLSearchParams(historyLink(item, "/workloads?update_history=1").split("?")[1]);
assert.equal(paramsFor(attempt).get("history_uid"), replacementID);
assert.equal(paramsFor({ ...attempt, outcome: "rolled_back" }).get("history_uid"), originalID);
assert.equal(paramsFor(attempt).get("update_attempt"), "attempt");
assert.equal(historyLink({ ...attempt, connection_current: false }), "");
assert.equal(historyLink({ ...attempt, replacement_container_id: "" }), "");
const event = {
  timestamp: "2026-11-29T17:05:00Z",
  _sourceKey: "0:cluster|production|Deployment|my-app",
  runtime_uid: "my-app-pod-uid",
  pod: "my-app-pod",
  container: "app",
  source: "kubernetes-event",
};
const timestamp = seconds => new Date(Date.parse(event.timestamp) + seconds * 1000).toISOString();
const log = (seconds, overrides = {}) => ({ ...event, source: "kubernetes-log", timestamp: timestamp(seconds), type: "log", ...overrides });
const windowFor = (records, pivot = event) => JSON.parse(JSON.stringify(eventLogWindow(records, pivot)));

assert.deepEqual(windowFor([
  log(18),
  log(-11, { _sourceKey: "1:other-cluster|production|Deployment|my-app" }),
  log(-42),
  log(0, { container: "sidecar" }),
  log(4, { runtime_uid: "previous-pod-with-same-name" }),
  log(-7, { type: "event" }),
  log(-18),
  log(-1, { timestamp: "missing" }),
  log(-120),
  log(120),
  log(121),
]), { indexes: [8, 2, 6, 0, 9], nearest: 6, status: "available" });

assert.deepEqual(windowFor([]), { indexes: [], nearest: -1, status: "no-source-logs" });
assert.equal(windowFor([log(0, { runtime_uid: "unrelated" })]).status, "no-source-logs");
assert.equal(windowFor([log(-180), log(-121)]).status, "window-unavailable");
assert.equal(windowFor([log(121), log(180)]).status, "window-unavailable");
assert.equal(windowFor([log(-121), log(121)]).status, "no-window-logs");
assert.equal(windowFor([log(0)], { ...event, timestamp: "0001-01-01T00:00:00Z" }).status, "timestamp-unavailable");
assert.equal(windowFor([log(0)], { ...event, timestamp: "invalid" }).status, "timestamp-unavailable");

const denseWindow = windowFor(Array.from({ length: 241 }, (_, index) => log(index - 120)));
assert.equal(denseWindow.indexes.length, 200);
assert.equal(denseWindow.indexes[0], 21);
assert.equal(denseWindow.indexes.at(-1), 220);
assert.equal(denseWindow.nearest, 120);

const dockerEvent = { ...event, pod: "", container: "before-rename", runtime_uid: "docker-id", source: "docker-event" };
const dockerLog = { ...dockerEvent, type: "log", container: "after-rename", source: "docker-log" };
assert.deepEqual(windowFor([dockerLog, { ...dockerLog, runtime_uid: "recreated" }], dockerEvent), {
  indexes: [0], nearest: 0, status: "available",
});

console.log("event-to-log window tests passed");
