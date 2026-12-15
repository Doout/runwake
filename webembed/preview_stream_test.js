"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const terminal = require("./dist/terminal-text.js");

const source = fs.readFileSync(path.join(__dirname, "src", "app", "19-preview-stream.js"), "utf8");
const streams = [];
const timers = new Map();
let timerID = 0;

class FakeEventSource {
  constructor(url) {
    this.url = new URL(url, "https://runwake.test");
    this.listeners = new Map();
    this.closeCount = 0;
    streams.push(this);
  }

  addEventListener(type, fn) { this.listeners.set(type, fn); }
  emit(type, data) { this.listeners.get(type)?.({ data }); }
  record(message, other = {}) { this.emit("activity", JSON.stringify({ type: "log", message, ...other })); }
  close() { this.closeCount += 1; }
}

const openInspectionLogPreview = vm.runInNewContext(`${source}\nopenInspectionLogPreview`, {
  EventSource: FakeEventSource,
  terminalLogText: terminal.render,
  URLSearchParams,
  setTimeout(fn, delay) {
    const id = ++timerID;
    timers.set(id, { fn, delay });
    return id;
  },
  clearTimeout(id) { timers.delete(id); },
});

function expire(delay) {
  const timer = [...timers.values()].find(timer => timer.delay === delay);
  assert.ok(timer, `expected pending ${delay}ms timer`);
  timer.fn();
}

const docker = { connection_id: "docker & dev", kind: "Container", name: "web" };
const kube = { connection_id: "kube", kind: "Deployment", namespace: "payments", name: "checkout", pod: "checkout-abc", container: "backend" };
const updates = [];
const receive = update => updates.push(JSON.parse(JSON.stringify(update)));
const latest = () => streams.at(-1);

const cancel = openInspectionLogPreview({ ...docker, events: true, tail_lines: 200, update_attempt: "old" }, receive);
const dockerPreview = latest();
assert.equal(dockerPreview.url.pathname, "/api/v1/activity/stream");
assert.deepEqual(Object.fromEntries(dockerPreview.url.searchParams), {
  connection_id: "docker & dev", kind: "Container", name: "web",
  tail_lines: "50", events: "false", previous: "false",
});
dockerPreview.emit("activity", "malformed");
dockerPreview.emit("activity", "null");
dockerPreview.record("state ignored", { type: "state" });
dockerPreview.record("oversized".repeat(9000));
dockerPreview.record("\x1b[31m<script>\x1b[0m\nprogress 1%\rprogress 100%", { timestamp: "2026-12-14T12:00:00Z", container: "web", level: "stdout" });
dockerPreview.emit("activity-end");
assert.deepEqual(updates.pop(), { status: "ready", lines: [
  { text: "<script>", timestamp: "2026-12-14T12:00:00Z" },
  { text: "progress 100%", timestamp: "" },
] });
assert.equal(timers.size, 0);
cancel();
assert.equal(dockerPreview.closeCount, 1);

openInspectionLogPreview(kube, receive);
const kubePreview = latest();
for (const [field, value] of Object.entries(kube)) assert.equal(kubePreview.url.searchParams.get(field), value);
kubePreview.emit("open");
for (let index = 59; index >= 0; index -= 1) {
  kubePreview.record(`line ${index}`, { timestamp: `2026-12-14T12:00:${String(index).padStart(2, "0")}Z` });
}
assert.equal(updates.length, 0);
assert.equal(timers.size, 2);
expire(800);
assert.deepEqual(updates.pop().lines.map(line => line.text), Array.from({ length: 50 }, (_, index) => `line ${index + 10}`));
assert.equal(kubePreview.closeCount, 1);
assert.equal(timers.size, 0);

openInspectionLogPreview(kube, receive);
latest().record("warning", { pod: "checkout\x1b-abc", container: "backend", level: "WARN" });
latest().record("fatal", { pod: "z".repeat(130), level: "critical" });
latest().record("ordinary", { level: "constructor" });
latest().emit("activity-end");
assert.deepEqual(updates.pop().lines, [
  { text: "warning", timestamp: "", source: "checkout-abc/backend", level: "warning" },
  { text: "fatal", timestamp: "", source: "z".repeat(128), level: "error" },
  { text: "ordinary", timestamp: "" },
]);

openInspectionLogPreview(docker, receive);
latest().record(`\x1b[99999999;99999999H\x1b[99999999C${"a".repeat(12000)}`, { timestamp: "invalid" });
latest().record("provider error", { type: "error" });
latest().emit("error");
const interrupted = updates.pop();
assert.equal(interrupted.status, "unavailable");
assert.deepEqual(interrupted.lines, [{ text: `${"a".repeat(2047)}…`, timestamp: "" }]);
assert.equal(latest().closeCount, 1);
assert.equal(timers.size, 0);

const closeWhileLoading = openInspectionLogPreview(docker, receive);
latest().record("discarded");
closeWhileLoading();
latest().emit("activity-end");
latest().emit("error");
assert.equal(updates.length, 0);
assert.equal(latest().closeCount, 1);
assert.equal(timers.size, 0);

openInspectionLogPreview(docker, receive);
latest().emit("error");
assert.deepEqual(updates.pop(), { status: "unavailable", lines: [] });
assert.equal(latest().closeCount, 1);
assert.equal(timers.size, 0);

openInspectionLogPreview(docker, receive);
expire(8000);
assert.deepEqual(updates.pop(), { status: "unavailable", lines: [] });
assert.equal(latest().closeCount, 1);
assert.equal(timers.size, 0);

openInspectionLogPreview(kube, receive);
latest().emit("open");
expire(8000);
assert.deepEqual(updates.pop(), { status: "ready", lines: [] });
assert.equal(latest().closeCount, 1);
assert.equal(timers.size, 0);

openInspectionLogPreview(docker, receive);
const noisy = latest();
for (let index = 0; index < 520; index += 1) noisy.record(`record ${index}`);
assert.equal(noisy.closeCount, 1);
assert.equal(timers.size, 0);
assert.equal(updates.pop().lines.at(-1).text, "record 511");

const previousCount = streams.length;
openInspectionLogPreview({ ...kube, namespace: undefined }, receive);
assert.equal(streams.length, previousCount);
expire(0);
assert.deepEqual(updates.pop(), { status: "unavailable", lines: [] });
assert.equal(timers.size, 0);

const cancelInvalid = openInspectionLogPreview({ connection_id: "docker", kind: "Container" }, receive);
cancelInvalid();
assert.equal(streams.length, previousCount);
assert.equal(updates.length, 0);
assert.equal(timers.size, 0);

console.log("preview stream tests passed");
