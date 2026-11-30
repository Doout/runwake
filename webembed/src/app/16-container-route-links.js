  function getContainerRouteLinks(labels) {
    if (!labels || typeof labels !== "object") return [];

    const links = new Map();
    const homepage = parseContainerRouteURL(labels["homepage.href"]);
    if (homepage) links.set(homepage.href, { url: homepage.href, source: "homepage" });

    const traefik = new Map();
    for (const [key, value] of Object.entries(labels)) {
      const name = key.toLowerCase();
      if (name === "traefik.enable" || /^traefik\.http\.routers\.[^.]+\.(rule|tls|entrypoints)$/.test(name)) {
        traefik.set(name, value);
      }
    }
    if (traefik.has("traefik.enable") && !containerRouteBoolean(traefik.get("traefik.enable"))) {
      return [...links.values()];
    }

    for (const key of [...traefik.keys()].sort()) {
      if (!key.endsWith(".rule")) continue;
      const router = key.slice(0, -".rule".length);
      const scheme = traefikContainerRouteScheme(traefik.get(`${router}.tls`), traefik.get(`${router}.entrypoints`));
      if (!scheme) continue;

      for (const { host, path = "/" } of parseTraefikContainerRule(traefik.get(key))) {
        const url = parseContainerRouteURL(`${scheme}://${host}${path}`);
        if (url && url.hostname === host && url.pathname === path && !links.has(url.href)) {
          links.set(url.href, { url: url.href, source: "traefik" });
        }
      }
    }
    return [...links.values()];
  }

  function parseContainerRouteURL(value) {
    if (typeof value !== "string" || /[\\\u0000-\u001f\u007f-\u009f]/.test(value)) return null;
    const href = value.trim();
    if (!/^https?:\/\/[^\s/?#@]+(?:[/?#]|$)/i.test(href)) return null;
    try {
      const url = new URL(href);
      const concreteHost = /^[a-z0-9_.-]+$/i.test(url.hostname) || url.hostname.startsWith("[");
      return concreteHost && !url.username && !url.password ? url : null;
    } catch {
      return null;
    }
  }

  function containerRouteBoolean(value) {
    const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (["true", "t", "1"].includes(normalized)) return true;
    if (["false", "f", "0"].includes(normalized)) return false;
    return undefined;
  }

  function traefikContainerRouteScheme(tlsLabel, entrypointLabel) {
    const tls = containerRouteBoolean(tlsLabel);
    if (tlsLabel !== undefined && tls === undefined) return "";

    // EntryPoint names are a convention. Their configured addresses are not in container labels.
    const entrypoints = typeof entrypointLabel === "string" ? entrypointLabel.toLowerCase().split(",").map(name => name.trim()) : [];
    const schemes = entrypoints.map(name => {
      if (name === "websecure" || name === "https") return "https";
      if (name === "web" || name === "http") return "http";
      return "";
    });
    if (tls !== undefined) {
      const scheme = tls ? "https" : "http";
      return !schemes.length || schemes.includes("") || schemes.includes(scheme) ? scheme : "";
    }
    const [scheme = ""] = schemes;
    return schemes.every(candidate => candidate === scheme) ? scheme : "";
  }

  function parseTraefikContainerRule(value) {
    if (typeof value !== "string") return [];
    let remaining = value.trim();

    function take(pattern) {
      const match = remaining.match(pattern);
      if (match) remaining = remaining.slice(match[0].length).trimStart();
      return match;
    }

    function parseMatcher(depth) {
      if (take(/^\(/)) {
        if (depth >= 32) return null;
        const routes = parseOr(depth + 1);
        return routes && take(/^\)/) ? routes : null;
      }

      const matcher = take(/^(Host|PathPrefix|Path)\s*\(\s*(?:`([^`\\]*)`|"([^"\\]*)")\s*\)/);
      if (!matcher) return null;
      const [, name, raw, quoted] = matcher;
      const literal = raw ?? quoted;
      if (name === "Host") {
        const host = literal.toLowerCase();
        const domain = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/;
        return host.length <= 253 && domain.test(host) ? [{ host }] : null;
      }

      // Only keep literal paths the browser can request without changing the matcher's path.
      if (!/^\/[a-z0-9._~!$&'()+,;=:@/-]*$/i.test(literal) || literal.includes("//")) return null;
      return [{ path: literal }];
    }

    function parseAnd(depth) {
      let routes = parseMatcher(depth);
      while (routes && take(/^&&/)) {
        const condition = parseMatcher(depth);
        if (!condition) return null;
        const leftIsPath = routes.length === 1 && routes[0].path && !routes[0].host;
        const [paths, hosts] = leftIsPath ? [routes, condition] : [condition, routes];
        if (paths.length !== 1 || !paths[0].path || paths[0].host || !hosts.every(route => route.host && !route.path)) return null;
        routes = hosts.map(({ host }) => ({ host, path: paths[0].path }));
      }
      return routes;
    }

    function parseOr(depth) {
      const routes = parseAnd(depth);
      if (!routes) return null;
      while (take(/^\|\|/)) {
        const alternatives = parseAnd(depth);
        if (!alternatives) return null;
        for (const route of alternatives) routes.push(route);
      }
      return routes;
    }

    const routes = parseOr(0);
    return !remaining && routes?.every(route => route.host) ? routes : [];
  }
