"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const context = vm.createContext({ URL });
vm.runInContext(fs.readFileSync(path.join(__dirname, "src/app/16-container-route-links.js"), "utf8"), context);

function links(labels) {
  return Array.from(context.getContainerRouteLinks(labels), ({ url, source }) => ({ url, source }));
}

function routerLabels(name, rule, settings = { tls: "true" }) {
  const prefix = `traefik.http.routers.${name}`;
  return Object.fromEntries(Object.entries({ rule, ...settings }).map(([key, value]) => [`${prefix}.${key}`, value]));
}

function traefik(url) {
  return { url, source: "traefik" };
}

const backendRoute = routerLabels("backend", 'Host(`App.Example.com`) && PathPrefix("/api/")', { tls: "true", entrypoints: "websecure" });
assert.deepEqual(links(backendRoute), [traefik("https://app.example.com/api/")]);
assert.deepEqual(links({
  ...backendRoute,
  ...routerLabels("frontend", "Host(`app.example.com`)"),
  "homepage.href": "https://app.example.com/",
}), [{ url: "https://app.example.com/", source: "homepage" }, traefik("https://app.example.com/api/")]);

assert.deepEqual(links(routerLabels("shared", 'Path("/console") && (Host(`one.example.com`) || Host("two.example.com"))')), [
  traefik("https://one.example.com/console"),
  traefik("https://two.example.com/console"),
]);
assert.deepEqual(links(routerLabels("shared", "Host(`one.example.com`) || Host(`two.example.com`) && PathPrefix(`/console`)")), [
  traefik("https://one.example.com/"),
  traefik("https://two.example.com/console"),
]);
assert.deepEqual(links(routerLabels("shared", "(Host(`one.example.com`) && Path(`/one`)) || (Host(`two.example.com`) && Path(`/two`))")), [
  traefik("https://one.example.com/one"),
  traefik("https://two.example.com/two"),
]);

const hostRule = "Host(`app.example.com`)";
for (const [settings, expected] of [
  [{ tls: "true" }, "https"],
  [{ tls: "FALSE" }, "http"],
  [{ entrypoints: "websecure" }, "https"],
  [{ entrypoints: "https" }, "https"],
  [{ entrypoints: "web,http" }, "http"],
  [{ tls: "true", entrypoints: "web,websecure" }, "https"],
  [{ tls: "true", entrypoints: "custom" }, "https"],
]) {
  assert.deepEqual(links(routerLabels("app", hostRule, settings)), [traefik(`${expected}://app.example.com/`)]);
}
assert.deepEqual(links({
  "Traefik.Enable": "True",
  "Traefik.HTTP.Routers.APP.Rule": hostRule,
  "traefik.http.routers.app.tls": "true",
}), [traefik("https://app.example.com/")]);
for (const settings of [
  {},
  { entrypoints: "custom" },
  { entrypoints: "web,websecure" },
  { tls: "none", entrypoints: "websecure" },
  { tls: "true", entrypoints: "web" },
  { tls: "false", entrypoints: "websecure" },
  { "tls.domains[0].main": "other.example.com" },
]) {
  assert.deepEqual(links(routerLabels("app", hostRule, settings)), [], JSON.stringify(settings));
}

for (const rule of [
  "HostRegexp(`.*\\.example.com`)",
  "Host(`*.example.com`)",
  "Host(`**.example.com`)",
  "Host(`user@app.example.com`)",
  "Host(`app.example.com:8443`)",
  "Host(`app.example.com/other`)",
  "Host(`0177.0.0.1`)",
  "Host('app.example.com')",
  "Host(`app.example.com`) && !Path(`/hidden`)",
  'Host(`app.example.com`) && Header("User-Agent", "curl")',
  'Host(`app.example.com`) && Method("POST")',
  'Host(`app.example.com`) && Query("key", "value")',
  "Host(`app.example.com`) && PathRegexp(`/api.*`)",
  "Host(`app.example.com`) && PathPrefix(`/user/{name}`)",
  "Host(`app.example.com`) && Path(`/path/../changed`)",
  "Host(`app.example.com`) && Path(`/path?q=changed`)",
  "Host(`app.example.com`) && Path(`/path#fragment`)",
  "Host(`app.example.com`) && Path(`//other.example.com`)",
  "Host(`app.example.com`) && Host(`other.example.com`)",
  "Host(`app.example.com`) || PathPrefix(`/api`)",
  "Host(`app.example.com`) ||",
  "Host(`app.example.com`) + Path(`/api`)",
  "(Host(`app.example.com`)",
]) {
  assert.deepEqual(links(routerLabels("app", rule)), [], rule);
}

assert.deepEqual(links({
  ...backendRoute,
  "traefik.enable": "false",
  "homepage.href": "http://localhost:8080/login?from=runwake#start",
}), [{ url: "http://localhost:8080/login?from=runwake#start", source: "homepage" }]);
assert.deepEqual(links({ "homepage.href": "http://[::1]:8080/" }), [{ url: "http://[::1]:8080/", source: "homepage" }]);
for (const href of [
  "//app.example.com/",
  "https:/app.example.com/",
  "https:////app.example.com/",
  "https:///app.example.com/",
  "mailto:user@app.example.com",
  "javascript:alert(1)",
  "http://user:password@app.example.com/",
  "http://@app.example.com/",
  "http://app.example.com\\@other.example.com/",
  "http://app.example.com:99999/",
  "https://*.example.com/",
  "https://{{app}}.example.com/",
  "https://%7Bapp%7D.example.com/",
  "https://$HOST/",
  "https://app.example.com/\nconsole",
  "\u0000https://app.example.com/",
  "https://app.example.com/\u0085console",
]) {
  assert.deepEqual(links({ "homepage.href": href, ...backendRoute }), [traefik("https://app.example.com/api/")], href);
}

assert.deepEqual(links({
  "org.opencontainers.image.url": "https://registry.example.com/project",
  "homepage.widget.url": "https://app.example.com/api",
  "homepage.widget.key": "widget-key",
  "traefik.http.middlewares.auth.basicauth.users": "user:hash",
  "traefik.tcp.routers.app.rule": "HostSNI(`tcp.example.com`)",
  "traefik.tcp.routers.app.tls": "true",
}), []);
assert.deepEqual(links(undefined), []);
console.log("container route link checks passed");
