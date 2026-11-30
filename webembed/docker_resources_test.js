"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const navigation = require("./dist/navigation.js");

const origin = "/topology?connection_id=one&project=backend&focus=backend-api-1";
const connection = { id: "one", name: "Docker", kind: "docker", mode: "direct" };
const workload = { connection_id: "one", kind: "Container", name: "backend-api-1" };
const results = { addEventListener() {}, setAttribute() {}, removeAttribute() {} };
let markup = "", active = "", hash = "";
const context = vm.createContext({
  navigation, URLSearchParams, AbortController,
  state: { connections: [connection], workloads: [workload], workloadCachedConnections: new Set(["one"]), route: {} },
  location: { hash: `#${origin}` },
  history: { state: null, replaceState(_state, _title, value) { hash = value; } },
  document: { getElementById(id) { return id === "resource-results" ? results : null; }, querySelector() { return null; } },
  html: value => String(value ?? "").replaceAll("&", "&amp;").replaceAll('"', "&quot;"),
  shell(content, section) { markup = content; active = section; },
  workloadViewHeader(request, view, _workload, _connection, title, back) { return `<header>${back}<h1>${title}</h1><nav>${view}</nav></header>`; },
  matchesWorkloadRequest(item, request) { return item.name === request.name && item.connection_id === request.connection_id; },
  registerActionHandler() {}, formatTime: value => value, formatBytes: value => `${value} B`,
  api: async () => ({ observed_at: "now", images: { status: "complete", items: [
    { id: "mine", name: "my-image", usage: "referenced", reference_count: 1, references: [{ name: "backend-api-1", state: "running", compose_project: "backend", compose_service: "api" }] },
    { id: "other", name: "other-image", usage: "referenced", references: [{ name: "other-1" }] },
  ] } }),
  AuthenticationRequired: class extends Error {},
});
vm.runInContext(fs.readFileSync(path.join(__dirname, "src/app/25-docker-resources.js"), "utf8"), context);

async function run() {
  const route = context.openResourceScope("one", { workload: "backend-api-1", project: "backend" });
  const params = new URL(route, "http://localhost").searchParams;
  assert.equal(params.get("from"), origin);
  context.routeInfo = () => ({ params });
  await context.renderDockerResources(params);
  assert.equal(active, "workloads");
  assert.match(markup, /backend-api-1/);
  assert.match(markup, /← Compose topology/);
  assert.match(markup, /focus=backend-api-1/);
  assert.doesNotMatch(markup, /id="resource-connection"|Clear resource scope/);
  assert.match(results.innerHTML, /my-image/);
  assert.doesNotMatch(results.innerHTML, /other-image/);

  params.set("resource", "other");
  context.drawResourceResults(context.resourceRouteState(params));
  assert.doesNotMatch(results.innerHTML, /other-image/);
  params.delete("resource");
  params.set("q", "missing");
  context.drawResourceResults(context.resourceRouteState(params));
  assert.match(results.innerHTML, /Clear filters/);
  assert.match(results.innerHTML, /workload=backend-api-1/);
  assert.match(results.innerHTML, /project=backend/);

  const global = new URLSearchParams("connection_id=one");
  context.routeInfo = () => ({ params: global });
  await context.renderDockerResources(global);
  assert.equal(active, "resources");
  assert.match(markup, /id="resource-connection"/);
  assert.match(results.innerHTML, /my-image/);
  assert.match(results.innerHTML, /other-image/);
  assert.match(results.innerHTML, /role="region" aria-label="Images inventory" tabindex="0"/);
  assert.match(results.innerHTML, />my-image<\/a> <small>· mine<\/small>/);
  assert.match(results.innerHTML, />Referenced<\/span> <small>· 1 container<\/small>/);

  global.set("resource", "mine");
  context.drawResourceResults(context.resourceRouteState(global));
  assert.match(results.innerHTML, /id="resource-row-0"[^>]+aria-current="true"/);
  assert.match(results.innerHTML, /data-resource-focus="resource-row-0"[^>]+aria-label="Close resource details"/);
  assert.match(results.innerHTML, /role="region" aria-label="Container references" tabindex="0"/);
  assert.match(results.innerHTML, /<th scope="row"><a href="[^"]+">backend-api-1<\/a><\/th><td>running<\/td>\s*<td><a href="[^"]+">backend \/ api<\/a><\/td>/);
  console.log("Docker resource context checks passed");
}
run().catch(error => { console.error(error); process.exitCode = 1; });
