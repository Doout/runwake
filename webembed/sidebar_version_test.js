const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require("node:path").join(__dirname, "src/app/00-core.js"), "utf8");
const formatter = source.slice(source.indexOf("  function displayVersion("), source.indexOf("  function shell("));
const context = vm.createContext({});
vm.runInContext(formatter, context);
const sha = "0123456789abcdef0123456789abcdef01234567";
assert.equal(context.displayVersion(sha), "0123456");
assert.equal(context.displayVersion(`commit-${sha}`), "commit-0123456");
assert.equal(context.displayVersion(`main-${sha}`), "main-0123456");
assert.equal(context.displayVersion("1.2.3"), "v1.2.3");
assert.equal(context.displayVersion("v1.2.3"), "v1.2.3");
assert.equal(context.displayVersion("1.2.3-rc.1+build"), "v1.2.3-rc.1+build");
assert.equal(context.displayVersion("custom-long-build-name"), "custom-long-build-name");
assert.equal(context.displayVersion("commit-1234567"), "commit-1234567");
console.log("sidebar version formatting tests passed");

const root = { dataset: { theme: "light" } };
const desktop = {}, mobile = {};
const toggle = button => ({
  addEventListener(type, listener) {
    assert.equal(type, "click");
    button.click = listener;
  },
});
const app = {
  querySelectorAll(selector) {
    assert.equal(selector, "[data-theme-toggle]");
    return [toggle(desktop), toggle(mobile)];
  },
};
Object.assign(context, {
  app,
  document: {
    documentElement: root,
    getElementById: () => ({ addEventListener() {} }),
  },
  window: { setRunwakeTheme(theme) { root.dataset.theme = theme; } },
  state: { meta: { version: sha } },
  activeInvestigation: () => ({ name: "API timeout", evidence: [{}] }),
  investigationsAvailable: () => true,
  html: String,
});
vm.runInContext(source.slice(source.indexOf("  function shell("), source.indexOf("  async function loadMeta(")), context);
context.shell("", "resources");
assert.match(app.innerHTML, /data-nav="\/resources"[^>]+aria-current="page"/);
assert.match(app.innerHTML, /API timeout · 1 pinned/);
assert.match(app.innerHTML, /Runwake 0123456/);
assert.equal(app.innerHTML.match(/data-theme-toggle/g).length, 2);
desktop.click();
assert.equal(root.dataset.theme, "dark");
mobile.click();
assert.equal(root.dataset.theme, "light");
context.investigationsAvailable = () => false;
context.shell("");
assert.doesNotMatch(app.innerHTML, /data-nav="\/investigations"/);
console.log("sidebar navigation tests passed");
