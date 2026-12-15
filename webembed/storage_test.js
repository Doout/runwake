"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

let poll, markup, submit, form;
const context = vm.createContext({
  registerActionHandler() {}, modalReturnFocus:null, modalRoot:{querySelector:() => null}, document:{},
  setTimeout(fn, ms) { assert.equal(ms, 3000); poll = fn; },
  formatTime:value => value, html:value => String(value).replaceAll("<", "&lt;"),
});
for (const file of ["18-deployments.js", "18-storage.js", "25-docker-resources.js"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "src", "app", file), "utf8"), context);
}
const volume = {name:"photos", node:"west", state:"ready", port:22050, profile:"nfs", schedule:"daily"};
const backup = {name:"photos", status:"ok", last_backup:"2026-12-15T10:00:00Z", last_verified:"2026-12-15T09:00:00Z", overdue:true};
const now = Date.parse(backup.last_backup);
const hour = 3600000;
assert.equal(context.storageHealth(volume, backup, now + 25 * hour), "Unverified");
assert.match(context.storageHealth(volume, backup, now + 26 * hour), /Overdue/);
assert.match(context.storageHealth({...volume,schedule:"hourly"}, backup, now + 2 * hour), /Overdue/);
assert.match(context.storageHealth({...volume,schedule:"off"}, {...backup,last_verified:backup.last_backup}, now + 48 * hour), /Verified/);
assert.match(context.storageHealth(volume, {...backup,status:"failed"}, now), /Last attempt failed/);
assert.match(context.storageHealth(volume), /No backup recorded/);
const snapshot = {
  nodes:[{id:"west",label:"West",available:2},{id:"east",label:"East",available:0}],
  backups:[backup], volumes:[volume], busy:false,
};
const broken = {...volume,state:"failed",job:{action:"verify",status:"succeeded"}};
assert.match(context.storageTable({...snapshot,volumes:[broken]}), /Mount needs attention/);
assert.match(context.storageTable(snapshot), /Manage photos.*Daily at 02:00 UTC/s);
assert.match(context.storageTable({...snapshot,backups:[{status:"unavailable"}]}), /Unavailable/);
assert.doesNotMatch(context.storageTable({...snapshot,volumes:[]}), /data-volume/);

const name = {
  value:"photos", validity:{},
  setCustomValidity(text) { this.validity.valid = !text; },
  addEventListener(type, handler) { this[type] = handler; },
};
const pathPreview = {}, save = {};
context.deploymentForm = (_, body, action, confirm) => {
  markup = body;
  form = {
    elements:{name,schedule:{value:"daily"}},
    querySelector:selector => ({"#storage-node":{value:"west"},output:pathPreview,'[type="submit"]':save})[selector] || {},
    querySelectorAll:() => [],
  };
  return form;
};
context.deploymentSubmit = (_, busy, handler) => { submit = handler; };
const requests = [];
const send = async (_, payload) => requests.push({...payload});
const tick = () => new Promise(resolve => setImmediate(resolve));

(async () => {
  assert.match(context.storageJob({job:{action:"mount",status:"running"}}), /Mount running/);
  assert.match(context.storageJob({job:{action:"check-mount",status:"failed"}}), /Mount check failed/);
  assert.doesNotMatch(context.deploymentStorageFields(false), /NFS/);
  assert.match(context.deploymentStorageFields(true), /value="none" checked.*value="hourly" checked/s);
  const deploymentSnapshot = {
    nodes:[{id:"west",connection_id:"docker-west",available:1},{id:"east",connection_id:"docker-east",available:0}],
    volumes:[volume, {...volume,name:"attached"}, {...volume,name:"vaultwarden"}, {...volume,name:"protected",profile:"vaultwarden"},
      {...broken,name:"broken"}, {...volume,name:"other",node:"east"}],
  };
  const attached = new Set(["attached"]);
  const options = (node, data = deploymentSnapshot) => context.deploymentStorageOptions(data, node, attached);
  assert.deepEqual(Array.from(options("docker-west").volumes), [volume]);
  assert.equal(options("docker-west").create, true);
  assert.equal(options("docker-east").create, false);
  assert.equal(options("docker-east").volumes[0].name, "other");
  for (const unavailable of [options("west"), options("docker-west", null), options("docker-west", {...deploymentSnapshot,busy:true})]) {
    assert.equal(unavailable.create, false);
    assert.equal(unavailable.volumes.length, 0);
    assert.ok(unavailable.hint);
  }
  const fields = {storage:{value:"none"}, volume_path:{value:" /cache "}, nfs_volume:{...name, value:"cache", closest:() => ({})}, schedule:{value:"daily"}};
  const selected = {value:"photos"};
  const node = {value:"docker-west", addEventListener(type, fn) { this[type] = fn; }};
  const picker = {querySelector:() => selected};
  const controls = {"#deployment-node":node, "#deployment-volume-picker":picker, ".deployment-storage fieldset":{addEventListener() {}}};
  context.api = async () => deploymentSnapshot;
  const payload = context.bindDeploymentStorage({elements:fields, isConnected:true, querySelector:selector => controls[selector] || {}}, attached);
  await tick();
  assert.deepEqual({...payload()}, {});
  fields.storage.value = "local";
  assert.deepEqual({...payload()}, {volume_path:"/cache"});
  fields.storage.value = "new";
  for (fields.schedule.value of ["hourly","daily","off"]) {
    assert.deepEqual({...payload()}, {volume_path:"/cache",nfs_volume:"cache",nfs_create:true,nfs_schedule:fields.schedule.value});
  }
  fields.storage.value = "existing";
  assert.deepEqual({...payload()}, {volume_path:"/cache",nfs_volume:"photos"});
  node.value = "docker-east";
  node.valuechange({detail:node});
  assert.throws(payload, /Choose an available/);
  fields.storage.value = "new";
  assert.throws(payload, /No free slots/);

  context.showStorageCreate(snapshot, send);
  assert.match(markup, /West · 2 free slots/);
  assert.doesNotMatch(markup, /East/);
  for (name.value of ["photos","vaultwarden","photos-tunnel","controller"]) {
    name.input();
    assert.equal(name.validity.valid, false);
  }
  name.value = "docs";
  name.input();
  assert.equal(pathPreview.textContent, "/mnt/runwake/docs/data");
  await submit();
  assert.deepEqual(requests.pop(), {action:"create", name:"docs", node:"west", schedule:"daily"});

  context.showStorageVolume({...volume,state:"failed"}, false, send);
  assert.match(markup, /Verify restore/);
  assert.doesNotMatch(markup, /Back up now|storage-schedule/);
  context.showStorageVolume({...volume,profile:"vaultwarden",name:"vaultwarden"}, false, send);
  assert.match(markup, /vaultwarden\/attachments.*vaultwarden\/sends/);
  context.showStorageVolume(volume, false, send);
  for (const action of ["backup", "verify", "check", "repair"]) {
    form.onclick({target:{dataset:{storage:action}}});
    if (action === "repair") {
      assert.match(markup, /briefly lose access/);
      assert.equal(requests.length, 0);
      await submit();
    }
    await tick();
    assert.deepEqual(requests.pop(), {action, name:"photos"});
  }
  context.showStorageVolume(volume, false, send);
  form.elements.schedule.value = "off";
  form.onchange();
  form.onsubmit({preventDefault() {}});
  assert.deepEqual(requests.pop(), {action:"schedule",name:"photos",schedule:"off"});

  const status = {classList:{add() {}}}, create = {}, results = {firstElementChild:{}};
  const section = {isConnected:true, querySelector:selector => ({button:create,'[role="status"]':status,'.storage-results':results})[selector]};
  const job = {action:"check", status:"running", message:"Checking"};
  let calls = 0;
  context.api = async url => {
    calls++;
    assert.equal(url, "/api/v1/storage");
    return {...snapshot, busy:job.status === "running", volumes:[{...volume,job:{...job}}]};
  };
  context.loadStorage({firstElementChild:section});
  await tick();
  assert.equal(create.disabled, true);
  assert.match(status.textContent, /Mount check running/);
  job.status = "failed";
  job.message = "Mount failed";
  await poll();
  assert.match(status.textContent, /Mount failed/);
  assert.equal(create.disabled, false);
  section.isConnected = false;
  await poll();
  assert.equal(calls, 2);
  console.log("storage workflow passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
