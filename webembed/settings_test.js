"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const state = { settings: { kubectl_path: "/custom/kubectl", exec_plugin_policy: "deny", exec_plugin_allowlist: ["custom-helper"], default_tail_lines: 200, overview_metrics_interval_seconds: 30, selected_metrics_interval_seconds: 2 } };
const form = { addEventListener() {} };
const button = {};
let markup, request;
const context = vm.createContext({
  state,
  loadingPage() {}, loadSettings() {}, loadSSHProfiles() {},
  shell: value => { markup = value; },
  html: value => String(value ?? ""), displayVersion: value => value,
  document: { getElementById: id => id === "settings-form" ? form : button },
  FormData: class { get(name) { return { default_tail_lines: "400", overview_metrics_interval_seconds: "60", selected_metrics_interval_seconds: "5" }[name] ?? null; } },
  api: async (url, options) => { request = { url, ...options }; return { ...state.settings, ...JSON.parse(options.body) }; },
  toast() {},
});
vm.runInContext(fs.readFileSync(path.join(__dirname, "src/app/30-connections-settings.js"), "utf8"), context);

async function run() {
  await context.renderSettings();
  assert.doesNotMatch(markup, /Legacy Kubernetes over SSH|name="(?:kubectl_path|exec_plugin_policy|exec_plugin_allowlist)"/);
  assert.match(markup, /name="default_tail_lines"/);
  await context.saveSettings({ currentTarget: form, preventDefault() {} });
  assert.equal(request.url, "/api/v1/settings");
  assert.equal(request.method, "PUT");
  assert.deepEqual(JSON.parse(request.body), { default_tail_lines: 400, overview_metrics_interval_seconds: 60, selected_metrics_interval_seconds: 5 });
  assert.equal(state.settings.kubectl_path, "/custom/kubectl");
  assert.equal(state.settings.exec_plugin_policy, "deny");
  assert.deepEqual(state.settings.exec_plugin_allowlist, ["custom-helper"]);
  assert.equal(button.textContent, "Saved");
}

run().catch(error => { console.error(error); process.exitCode = 1; });
