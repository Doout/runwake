"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const navigation = require("./dist/navigation.js");

const request = { connection_id: "host", name: "api", kind: "Container", topology_project: "project" };
const container = {
  ...request, connection: "Host", platform: "docker", state: "running", docker: { state: "running", health: "healthy" },
  images: ["registry/api:v1"], labels: { secret: "private-value", "homepage.href": "https://api.example" },
};
const state = { route: { path: "/workloads" }, workloads: [container], metrics: new Map() };
const context = vm.createContext({
  state, URL, URLSearchParams, navigation,
  html: value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
  formatTime: value => value,
});
for (const file of ["10-workloads", "11-workload-image-checks", "12-workload-support", "16-container-route-links", "19-workload-preview", "40-activity-shell"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "src/app", file + ".js"), "utf8"), context);
}

state.metrics.set(context.metricKey(container), { cpu_percent: 3.14, memory_bytes: 1048576 });
const preview = context.workloadPreviewMarkup(request, container);
assert.match(preview, /<ui-dialog-title>api<\/ui-dialog-title>/);
assert.match(preview, /Container \/ Host \/ project/);
assert.match(preview, /running · healthy/);
assert.match(preview, /registry\/api:v1/);
assert.match(preview, /3\.14%/);
assert.match(preview, /1\.00 MiB/);
assert.match(preview, /https:\/\/api.example\//);
assert.match(preview, /view=overview">Overview/);
assert.match(preview, /topology_project=project">Full logs/);
assert.doesNotMatch(preview, /private-value|data-action/);

const stopped = context.workloadPreviewFacts({
  ...container, state: "exited", docker: { state: "exited", oom_killed: true, exit_code: 137 }, restarts: 3,
  labels: { "homepage.href": "javascript:alert(1)" },
});
assert.match(stopped, /OOM killed · Exit code 137/);
assert.match(stopped, /Restarts<\/dt><dd>3/);
assert.doesNotMatch(stopped, /javascript:|3\.14%|1\.00 MiB/);
const pod = context.workloadPreviewFacts({ kind: "Pod", name: "worker", desired: 2, ready: 1, images: ["<img>", "worker:v2"] });
assert.match(pod, /1\/2 ready/);
assert.match(pod, /&lt;img>.*worker:v2/);

function element() {
  return { dataset: {}, children: [], append(...items) { this.children.push(...items); } };
}
context.document = { createElement: element };
const output = element();
const message = element();
const count = element();
const dialog = { querySelector: key => ({ ".preview-lines": output, ".preview-message": message, ".preview-count": count })[key] };
context.renderWorkloadPreviewLogs(dialog, { status: "ready", lines: [] });
assert.match(message.textContent, /No recent/);
context.renderWorkloadPreviewLogs(dialog, { status: "unavailable", lines: [] });
assert.match(message.textContent, /full logs/);
context.renderWorkloadPreviewLogs(dialog, { status: "unavailable", lines: [{ source: "<pod>", text: "<script>", level: "error" }] });
assert.equal(count.textContent, "Partial output");
assert.equal(output.children[0].dataset.level, "error");
const entry = output.children[0].children[1];
assert.equal(entry.children[0].textContent, "<pod>");
assert.equal(entry.children.at(-1), "<script>");
