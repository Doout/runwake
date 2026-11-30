"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const metricTable = {};
const context = vm.createContext({
  document: { getElementById: id => id === "metric-container-table" ? metricTable : null },
  html: value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
  formatCPU: item => `${item.cpu_percent}%`,
  formatMemory: item => `${item.memory_bytes} B`,
  formatBytes: value => `${value} B`,
  registerActionHandler() {},
});

for (const name of ["20-topology", "42-activity-streams", "77-compose-operations"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "src/app", `${name}.js`), "utf8"), context);
}

const container = `container-${"x".repeat(72)}`;
context.renderContainerMetrics({ name: "queue", containers: [{
  container, pod: "queue-0", cpu_percent: 10, memory_bytes: 1024, network_receive_bytes: 12, network_transmit_bytes: 34,
}] });
assert.match(metricTable.innerHTML, /<th scope="col">CPU<\/th>.*<th scope="col">Network<\/th>/);
assert.ok(metricTable.innerHTML.includes(`<th scope="row">${container} <small>· queue-0</small></th>`));
assert.match(metricTable.innerHTML, /<td>10%<\/td><td>1024 B<\/td><td>12 B in · 34 B out<\/td>/);
context.renderContainerMetrics({ containers: [] });
assert.match(metricTable.innerHTML, /No container-level samples/);

const attachment = { container, service: "queue", containerNumber: 2, address: "172.17.0.10", aliases: ["queue", "queue<compat"] };
const network = context.topologyNetworkNode({ name: "project_default", nodeID: "network", attachments: [attachment] }, "project");
assert.match(network, /role="region" aria-label="default network attachments" tabindex="0"/);
assert.match(network, /<th scope="col">Aliases<\/th>/);
assert.match(network, /<th scope="row">queue #2<\/th><td><code>172\.17\.0\.10<\/code><\/td>/);
assert.ok(network.includes(`<td>${container}</td>`));
assert.match(network, /<td>queue, queue&lt;compat<\/td>/);

const destination = `/data/${"dir/".repeat(30)}mount`;
const storage = context.topologyStorageNode({ kind: "bind", nodeID: "storage", name: "/srv/data", attachments: [{ ...attachment, destination, readOnly: true }] });
assert.match(storage, /<th scope="col">Destination<\/th>/);
assert.match(storage, /Docker host path<\/span><code>\/srv\/data<\/code>/);
assert.ok(storage.includes(`<code>${destination} · read-only</code>`));
assert.doesNotMatch(storage, /<th scope="col">Aliases<\/th>/);

const id = "f".repeat(64);
const operation = context.composeOperationTargets([{ name: container, service: "queue", state: "exited", status: "failed", id, detail: "Docker returned <error>" }]);
assert.match(operation, /role="region" aria-label="Operation targets" tabindex="0"/);
assert.ok(operation.includes(`<th scope="row">${container}</th><td>failed</td><td>queue</td><td>exited</td>`));
assert.ok(operation.includes(`<code>${id}</code>`));
assert.match(operation, /Docker returned &lt;error>/);

console.log("inspection table checks passed");
