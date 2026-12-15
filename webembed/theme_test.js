const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const asset = name => fs.readFileSync(path.join(__dirname, "dist", name), "utf8");
const index = asset("index.html");
const source = asset("theme.js");
const themeScript = index.match(/<script src="\/theme\.js\?v=([a-f0-9]+)"><\/script>/);
assert.ok(themeScript, "the theme script is versioned and runs synchronously");
assert.ok(themeScript.index < index.indexOf('<link rel="stylesheet"'), "theme is resolved before loading styles");
assert.ok(index.includes(`/styles.css?v=${themeScript[1]}`), "script and stylesheet share an asset version");

function load({ saved, dark, storageBlocked } = {}) {
  const root = { dataset: {} };
  const themeColor = {};
  const events = [];
  const media = {
    matches: dark,
    addEventListener(type, listener) {
      assert.equal(type, "change");
      this.listener = listener;
    },
  };
  const localStorage = {
    getItem(key) {
      assert.equal(key, "runwake.theme");
      if (storageBlocked) throw new Error("storage is blocked");
      return saved;
    },
    setItem(key, value) {
      assert.equal(key, "runwake.theme");
      if (storageBlocked) throw new Error("storage is blocked");
      saved = value;
    },
  };
  const window = {
    matchMedia: dark === undefined ? undefined : query => {
      assert.equal(query, "(prefers-color-scheme: dark)");
      return media;
    },
    localStorage,
    dispatchEvent: event => events.push(event.type),
  };
  const document = { documentElement: root, querySelector: () => themeColor };
  vm.runInNewContext(source, { window, document, Event });
  return {
    root,
    events,
    themeColor,
    setTheme: window.setRunwakeTheme,
    savedTheme: () => saved,
    changeSystem(dark) {
      media.matches = dark;
      media.listener();
    },
  };
}

assert.equal(load().root.dataset.theme, "light");
assert.equal(load({ saved: "invalid", dark: true }).root.dataset.theme, "dark");
assert.equal(load({ saved: "light", dark: true }).root.dataset.theme, "light");

const system = load({ dark: true });
assert.equal(system.root.dataset.theme, "dark");
assert.equal(system.themeColor.content, "#10192b");
system.changeSystem(false);
assert.equal(system.root.dataset.theme, "light");
assert.equal(system.themeColor.content, "#f2f5fa");
assert.equal(system.savedTheme(), undefined);
assert.deepEqual(system.events, ["runwake-themechange", "runwake-themechange"]);
system.setTheme("dark");
assert.equal(system.savedTheme(), "dark");
assert.equal(load({ saved: system.savedTheme(), dark: false }).root.dataset.theme, "dark");
system.setTheme("invalid");
system.changeSystem(false);
assert.equal(system.root.dataset.theme, "dark");
assert.equal(system.savedTheme(), "dark");

const blocked = load({ dark: false, storageBlocked: true });
blocked.setTheme("dark");
assert.equal(blocked.root.dataset.theme, "dark");
assert.equal(blocked.savedTheme(), undefined);

console.log("embedded startup theme tests passed");
