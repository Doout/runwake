"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { activityQuery } = require("./dist/navigation.js");

const state = { connections: [
  { id: "east", kind: "docker", mode: "direct", access_mode: "manage" },
  { id: "west", kind: "docker", mode: "direct", access_mode: "manage" },
  { id: "readonly", kind: "docker", mode: "direct", access_mode: "read_only" },
  { id: "agent", kind: "docker", mode: "agent", access_mode: "manage" },
] };
let timer, disconnected;
const context = vm.createContext({
  AbortController, AuthenticationRequired: class extends Error {},
  setTimeout(fn, ms) { assert.equal(ms, 4000); timer = fn; return 1; },
  clearTimeout() { timer = null; },
  MutationObserver: class { constructor(fn) { disconnected = fn; } observe() {} disconnect() {} },
  window: {addEventListener() {}, removeEventListener() {}}, toast() {},
  state, activityQuery, URLSearchParams, connectionName: id => id,
  formatTime: (value, includeDate) => { assert.equal(includeDate, true); return new Date(value).toISOString(); },
  html: value => String(value ?? "").replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
});
for (const file of ["10-workloads.js", "11-workload-image-checks.js", "18-deployments.js"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "src", "app", file), "utf8"), context);
}
const item = { id: "app-1", name: "<store>", status: "running", generation: 2, connection_id: "east", container_name: "runwake-test", container_id: "a".repeat(64), image: "nginx:alpine", volume_path: "/data" };
const plan = { token: "approval", source_connection_id: "east", target_connection_id: "west", image_digest: "sha256:test", volume_path: "/data" };
assert.equal(context.workloadArea(new URLSearchParams("view=deployments")), "deployments");
assert.match(context.workloadAreaNavigation("deployments"), /view=deployments" aria-current="page"/);
assert.deepEqual(Array.from(context.deploymentNodes("east"), node => node.id), ["west"]);
assert.match(context.deploymentTable([item]), /name=runwake-test/);
assert.doesNotMatch(context.deploymentTable([item]), /<store>/);
assert.equal(context.deploymentBackups(undefined), "");
assert.match(context.deploymentBackups([{status:"unavailable"}]), /Backup status unavailable/);
const volume = {name:"vaultwarden", node:"node1", last_backup:"2026-12-15T11:00:00Z", last_verified:"2026-12-15T08:00:00Z", status:"ok"};
const storage = context.deploymentBackups([volume]);
for (const label of ["Storage &amp; backups", "Operator-managed volumes", "vaultwarden", "node1", "Hourly", "Last verified restore", "Up to date"]) {
  assert.ok(storage.includes(label));
}
assert.match(storage, /<time datetime="2026-12-15T08:00:00Z">/);
assert.doesNotMatch(storage, /<button|data-deployment|<a\s/);
assert.match(context.deploymentBackups([{...volume, status:"failed", overdue:true}]), /Backup failed.*Overdue/);
assert.doesNotMatch(context.deploymentBackups([{...volume, overdue:true}]), /Up to date/);
assert.match(context.deploymentBackups([{name:"vaultwarden", status:"unavailable"}]), /vaultwarden.*Unavailable/s);
assert.equal(context.deploymentCanMove({...item, status:"interrupted"}), false);
assert.equal(context.deploymentCanRetire({...item, pending:{connection_id:"west"}}), false);
const missing = {...item, status:"failed", container_id:""};
assert.equal(context.deploymentCanRetire(missing), true);
assert.doesNotMatch(context.deploymentTable([missing]), /#\/activity/);
context.modalRoot = {querySelectorAll: () => [], querySelector: () => null};
let details;
context.showModal = markup => { details = markup; };
context.showDeploymentDetails(missing);
assert.match(details, /Remove application/);
assert.doesNotMatch(details, /Open logs|Open workload|<dt>Container<\/dt>/);
context.showDeploymentDetails({...item, retained:[{connection_id:"west",volume_name:"retained-data"}]});
assert.match(details, /west · Volume retained-data/);
assert.match(details, /Open workload/);
assert.match(details, /Open logs/);
const nfs = {...item, nfs_volume:"photos"};
let start;
context.modalRoot.querySelector = selector => selector === "#detail-start" ? {addEventListener(_, handler) { start = handler; }} : null;
context.showDeploymentDetails(nfs);
assert.match(details, /NFS volume.*photos/s);
assert.match(details, /Start if stopped/);
assert.doesNotMatch(details, /Move application/);
assert.equal(context.deploymentCanMove(nfs), false);
assert.doesNotMatch(context.deploymentTable([nfs]), /data-move/);
context.showDeploymentDetails({...nfs, status:"failed"});
assert.match(details, /release the volume/);
assert.doesNotMatch(details, /Start if stopped/);
context.showDeploymentDetails({...nfs, pending:{connection_id:"west"}});
assert.doesNotMatch(details, /Start if stopped/);
const route = {hostname:"rw-store.apps.test", status:"active"};
const routed = {...item, route, host_port:8100};
assert.equal(context.deploymentCanMove(routed), false);
state.deploymentRouting = {connection_ids:["east", "west"], port_min:8000, port_max:8200};
assert.equal(context.deploymentCanMove(routed), true);
assert.equal(context.deploymentCanMove({...routed, host_port:9000}), false);
assert.equal(context.deploymentCanMove({...routed, route:{...route, status:"unavailable"}}), false);
state.deploymentRouting.connection_ids = ["east"];
assert.equal(context.deploymentCanMove(routed), false);
state.deploymentRouting.connection_ids.push("west");
assert.match(context.deploymentTable([routed]), /href="https:\/\/rw-store.apps.test"/);
assert.doesNotMatch(context.deploymentTable([item]), /Stable URL/);
assert.equal(context.deploymentRouteLink({...route, status:"unavailable"}), "https://rw-store.apps.test");
let retry;
context.modalRoot.querySelector = selector => selector === "#detail-retry-route" ? {addEventListener(_, handler) { retry = handler; }} : null;
context.showDeploymentDetails({...routed, status:"route_pending"});
assert.match(details, /Retry route/);
assert.match(details, /Remove application/);
for (const [status, label] of [["reserving", "Reserving URL"], ["suspending", "Draining requests"], ["route_pending", "Route pending"]]) {
  const record = {...routed, status};
  assert.ok(context.deploymentTable([record]).includes(label));
  context.showDeploymentDetails(record);
  assert.ok(details.includes(label));
}
const requests = [];
const refreshDeploymentList = context.refreshDeploymentList;
let submit, rendered, updated;
const moveStatus = {}, moveButton = {}, controls = {'[role="status"]':moveStatus, '[type="submit"]':moveButton};
const form = { isConnected: true, querySelector: selector => controls[selector] || {value:"west"} };
context.deploymentForm = (title, body, action, confirm) => { rendered = {title,body,action,confirm}; return form; };
context.deploymentPicker = () => "Choose a node";
context.deploymentSubmit = (_form, _busy, handler) => { submit = handler; };
context.refreshDeploymentList = () => {};
context.showDeploymentDetails = value => { updated = value; };
context.api = async (url, options) => {
  requests.push({url, body: JSON.parse(options.body)});
  return url.endsWith("/preview") ? plan : {...item, connection_id:"west"};
};

(async () => {
  const deploymentResults = {isConnected:true, dataset:{}};
  const backupResults = {};
  const elements = {"deployment-results":deploymentResults, "refresh-deployments":{}, "deployment-backups":backupResults};
  context.document = {getElementById: id => elements[id]};
  const request = context.api;
  context.api = async url => {
    assert.equal(url, "/api/v1/deployments");
    return {deployments:[], backups:[volume]};
  };
  await refreshDeploymentList();
  assert.match(deploymentResults.innerHTML, /No deployments yet/);
  assert.match(backupResults.innerHTML, /vaultwarden/);
  context.api = async () => ({deployments:[item]});
  await refreshDeploymentList();
  assert.match(deploymentResults.innerHTML, /&lt;store>/);
  assert.equal(backupResults.innerHTML, "");
  context.api = async () => ({storage_enabled:true, deployments:[nfs, {...nfs, nfs_volume:"docs", status:"failed"}, {...nfs, nfs_volume:"archive", status:"retired"}]});
  context.loadStorage = () => {};
  await refreshDeploymentList();
  assert.deepEqual(Array.from(state.deploymentNFS), ["photos","docs"]);
  const startButton = {isConnected:true, nextElementSibling:{}};
  for (const started of [true, false]) {
    context.api = async (url, options) => {
      assert.equal(url, "/api/v1/deployments/app-1/start");
      assert.equal(options.method, "POST");
      assert.deepEqual(JSON.parse(options.body), {generation:2, container_id:item.container_id});
      return {started};
    };
    await start({currentTarget:startButton});
    assert.match(startButton.nextElementSibling.textContent, started ? /Started/ : /already running/);
  }
  context.api = async () => { throw new Error("Mount unavailable"); };
  await start({currentTarget:startButton});
  assert.equal(startButton.nextElementSibling.textContent, "Mount unavailable");
  assert.equal(startButton.disabled, false);
  context.api = request;
  context.showDeploymentMove(item);
  assert.equal(rendered.action, "Preview move");
  await submit();
  assert.deepEqual(requests, [{url:"/api/v1/deployments/app-1/move/preview", body:{connection_id:"west"}}]);
  assert.equal(rendered.confirm, true);
  for (const label of ["Downtime", "Storage", "/data", "Traffic", "firewall"]) assert.ok(rendered.body.includes(label));
  await submit();
  assert.deepEqual(requests[1], {url:"/api/v1/deployments/app-1/move", body:{token:"approval"}});
  assert.equal(updated.connection_id, "west");
  await retry({currentTarget:{isConnected:true, nextElementSibling:{}}});
  assert.deepEqual(requests.at(-1), {url:"/api/v1/deployments/app-1/route/retry", body:{generation:2}});
  context.confirmDeploymentMove(routed, {...plan,route});
  assert.match(rendered.body, /temporary maintenance response/);
  assert.doesNotMatch(rendered.body, /Update DNS/);
  // The proxy can disconnect while the server continues copying.
  let phase = {...item, status:"copying", pending:{connection_id:"west"}};
  let postCount = 0;
  let listed;
  context.refreshDeploymentList = () => { listed = phase; };
  context.api = async (_url, options) => {
    if (options.method === "POST") { postCount++; throw Object.assign(new Error("timeout"), {status:504}); }
    return {deployments:[phase]};
  };
  await context.runDeploymentMove(form, item, plan);
  assert.match(moveStatus.textContent, /Copying volume data/);
  assert.equal(listed.connection_id, "east");
  assert.equal(listed.status, "copying");
  assert.ok(timer);
  phase = {...item, generation:item.generation + 1, connection_id:"west"};
  await timer();
  assert.equal(updated.generation, phase.generation);
  assert.equal(listed.connection_id, "west");
  assert.equal(listed.status, "running");
  assert.equal(timer, null);
  assert.equal(postCount, 1);

  phase = {...routed, status:"route_pending", generation:3, connection_id:"west"};
  await context.runDeploymentMove(form, routed, plan);
  assert.equal(updated.status, "route_pending");
  assert.equal(timer, null);

  phase = item;
  await context.runDeploymentMove(form, item, plan);
  assert.match(moveStatus.textContent, /outcome unconfirmed/);
  assert.equal(timer, null);
  await moveButton.onclick();
  assert.equal(postCount, 3);
  phase = {...item, status:"rolling_back", pending:{connection_id:"west"}};
  await moveButton.onclick();
  assert.match(moveStatus.textContent, /Restoring the source/);
  form.isConnected = false;
  disconnected();
  assert.equal(timer, null);
  form.isConnected = true;
  // The controller has closed the source to new traffic, but the move POST is still open.
  let rejectMove;
  phase = {...routed, status:"suspending", pending:{connection_id:"west"}};
  context.api = async (_url, options) => {
    if (options.method === "POST") return new Promise((_resolve, reject) => { rejectMove = reject; });
    return {deployments:[phase]};
  };
  const pendingMove = context.runDeploymentMove(form, routed, plan);
  await timer();
  assert.match(moveStatus.textContent, /waiting for existing requests to finish/i);
  phase = {...routed, generation:3, connection_id:"west", status:"route_pending"};
  await timer();
  assert.match(moveStatus.textContent, /Waiting for Routebell to confirm the stable URL on west/);
  assert.ok(timer);
  updated = null;
  rejectMove(Object.assign(new Error("publication timeout"), {status:502}));
  await pendingMove;
  assert.equal(updated, phase);
  assert.equal(timer, null);

  const confirmation = { value:"", addEventListener(type, fn) { this[type] = fn; } };
  const button = {};
  form.querySelector = () => button;
  form.elements = { confirmation };
  context.api = async (url, options) => {
    requests.push({url, body:JSON.parse(options.body)});
    return {retained_volumes:[{connection_id:"east", volume_name:"retained-volume"}]};
  };
  context.showModal = body => { rendered = {body}; };
  context.showDeploymentRetire(item);
  assert.equal(button.disabled, true);
  confirmation.value = "other";
  confirmation.input();
  assert.equal(button.disabled, true);
  confirmation.value = item.name;
  confirmation.input();
  assert.equal(button.disabled, false);
  await submit();
  assert.deepEqual(requests.at(-1), {url:"/api/v1/deployments/app-1/retire", body:{name:item.name,generation:2}});
  assert.match(rendered.body, /retained-volume/);

  context.showDeploymentRetire(nfs);
  assert.match(rendered.body, /NFS volume.*photos.*retained/s);
  confirmation.input();
  await submit();
  assert.match(rendered.body, /Retained NFS volume.*photos/s);

  const variable = (name, value) => ({querySelector: selector => ({value: selector.includes("key") ? name : value})});
  const envForm = {querySelectorAll: () => [variable("COLOR", "blue")]};
  assert.equal(context.deploymentEnvironment(envForm).COLOR, "blue");
  envForm.querySelectorAll = () => [variable("COLOR","secret-a"),variable("COLOR","secret-b")];
  assert.throws(() => context.deploymentEnvironment(envForm), /^Error: Use a unique name for each environment variable\.$/);
  const placement = { platform:"docker", name:"runwake-test", labels:{"io.runwake.deployment":"app-1","io.runwake.placement":"place","io.runwake.deployment.name":"store"} };
  assert.equal(context.workloadDisplayName(placement, ""), "store");
  const actions = context.workloadActionCell(placement, {name:"runwake-test", kind:"Container", connection_id:"east"});
  assert.match(actions, /view=deployments.*app=app-1/);
  assert.match(actions, /href="#\/activity\?[^"]*name=runwake-test[^"]*" aria-label="Open logs for runwake-test"/);
  assert.doesNotMatch(actions, /Runtime actions/);
  console.log("deployment workflow passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
