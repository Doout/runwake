(() => {
  "use strict";

  const app = document.getElementById("app");
  const modalRoot = document.getElementById("modal-root");
  const toastRoot = document.getElementById("toast-root");
  const personal = window.RunwakePersonal;
  const navigation = window.RunwakeNavigation;

  const state = {
    meta: null,
    settings: null,
    settingsTab: "general",
    sshProfiles: [],
    sshProfilesLoaded: false,
    connections: [],
    workloads: [],
    workloadCachedConnections: new Set(),
    workloadPendingConnections: new Set(),
    workloadObservedAt: new Map(),
    workloadErrors: {},
    metrics: new Map(),
    metricErrors: {},
    workloadRenderID: 0,
    workloadRefreshing: false,
    workloadRefreshScope: [],
    workloadStream: null,
    workloadStreamTotal: 0,
    workloadStreamCompleted: 0,
    workloadDiscovered: 0,
    workloadRenderTimer: 0,
    workloadWindowFrame: 0,
    workloadWindowScrollTop: 0,
    workloadReturnScope: "",
    workloadScrollIdleTimer: 0,
    workloadScrollActive: false,
    workloadViewPending: false,
    workloadPendingMenuFocus: "",
    workloadViewItems: [],
    workloadViewVersion: 0,
    workloadMainCount: 0,
    workloadMainRowCount: 0,
    workloadRows: [],
    workloadRunningGroups: new Map(),
    workloadCollapsedGroups: new Set(),
    workloadRoutebell: new Map(),
    workloadRoutebellRequests: new Map(),
    workloadWakeRequests: new Map(),
    workloadExitedItems: [],
    workloadExitedScope: "",
    workloadExitedOpen: false,
    workloadMetricsDeferred: false,
    workloadMetricsLoading: false,
    workloadMetricsLoaded: false,
    workloadBrowseMode: "auto",
    workloadImageCheck: null,
    workloadImageCheckResults: new Map(),
    workloadImageCheckSummary: null,
    workloadUpdatesScope: "",
    watchtowerConnectionID: "",
    activityRenderID: 0,
    topologyRenderID: 0,
    topologyObserver: null,
    topologyDrawFrame: 0,
    topologyRefreshing: false,
    topologyZoom: 1,
    topologyZoomKey: "",
    route: null,
    filters: { search: "", connection: [], namespace: [], status: "" },
    connectionFilter: "all",
    stream: null,
    metricStream: null,
    logFormatterByWorkload: new Map(),
    logTargetsByWorkload: new Map(),
    personal: personal?.load() || { sessions: [], views: [], handoffs: [], diagnostics: [], activeSessionId: "" },
    selectedWorkloads: new Set(),
    workloadSelectionAnchor: "",
    pendingActivityView: null,
    viewingSessionID: "",
    authenticated: false,
    authReady: false,
  };

  const WORKLOAD_STREAM_RENDER_MS = 100;
  const WORKLOAD_GROUP_HEIGHT = 36;
  const WORKLOAD_ROW_HEIGHT = 40;
  const WORKLOAD_OVERSCAN = 8;
  const WORKLOAD_SELECTION_LIMIT = 12;
  const WORKLOAD_BULK_ACTION_LIMIT_MESSAGE = `Select ${WORKLOAD_SELECTION_LIMIT} or fewer workloads to use bulk actions.`;
  const WORKLOAD_AUTO_METRICS_LIMIT = 2000;
  const WORKLOAD_OVERVIEW_THRESHOLD = 500;
  const INVESTIGATION_ACTIONS = new Set([
    "new-investigation",
    "confirm-new-investigation",
    "activate-investigation",
    "close-investigation",
    "delete-investigation",
    "export-investigation",
    "confirm-export-investigation",
    "pin-selected-record",
    "pin-latest-metric",
  ]);
  const actionHandlerRegistry = new Map();

  function registerActionHandler(domain, actions, handler) {
    for (const action of actions) {
      if (actionHandlerRegistry.has(action)) throw new Error(`Duplicate UI action registration: ${action}`);
      actionHandlerRegistry.set(action, { domain, handler });
    }
  }

  async function dispatchAction(action, context) {
    const registration = actionHandlerRegistry.get(action);
    if (!registration) return false;
    await registration.handler(action, context);
    return true;
  }

  class AuthenticationRequired extends Error {}

  const html = (value) => String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");

  const terminalLogText = value => window.RunwakeTerminal?.render(value) ?? String(value ?? "");

  function filterValues(value) {
    if (Array.isArray(value)) return value.filter(Boolean);
    return value ? [value] : [];
  }

  function filterIncludes(value, candidate) {
    const values = filterValues(value);
    return !values.length || values.includes(candidate);
  }

  function connectionQuery(value) {
    const params = new URLSearchParams();
    for (const id of filterValues(value)) params.append("connection_id", id);
    const query = params.toString();
    return query ? `?${query}` : "";
  }

  function formatTime(value, includeDate = false) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "—";
    return new Intl.DateTimeFormat(undefined, includeDate
      ? { dateStyle: "medium", timeStyle: "medium" }
      : { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(date);
  }

  function relativeTime(value) {
    if (!value) return "never";
    const then = new Date(value).getTime();
    if (!Number.isFinite(then)) return "unknown";
    const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
    if (seconds < 5) return "just now";
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.round(hours / 24)}d ago`;
  }

  async function api(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const response = await fetch(path, { credentials: "same-origin", ...options, headers });
    if (response.status === 401) {
      state.authenticated = false;
      closeWorkloadPreview();
      clearWorkloadImageChecks();
      clearWorkloadUpdateHistory();
      void refreshAuth();
      throw new AuthenticationRequired("authentication required");
    }
    if (response.status === 204) return null;
    const type = response.headers.get("Content-Type") || "";
    const body = type.includes("application/json") ? await response.json() : await response.text();
    if (!response.ok) {
      const message = typeof body === "object" && body?.error ? body.error : String(body || response.statusText);
      const error = new Error(message);
      error.status = response.status;
      error.retryAfter = response.headers.get("Retry-After");
      throw error;
    }
    return body;
  }

  function toast(message, kind = "") {
    const node = document.createElement("div");
    node.className = `toast ${kind}`.trim();
    node.textContent = message;
    toastRoot.append(node);
    setTimeout(() => node.remove(), 4600);
  }

  function savePersonalState(message = "") {
    if (!personal) return false;
    const result = personal.save(state.personal);
    state.personal = result.store;
    if (!result.ok) {
      toast(result.error || "Local workflow data could not be saved.", "error");
      return false;
    }
    if (message) toast(message);
    return true;
  }

  function activeInvestigation() {
    return investigationsAvailable() ? personal?.activeSession(state.personal) || null : null;
  }

  function routeInfo() {
    return navigation.parseRoute(location.hash);
  }

  function navigate(path) {
    if (location.hash === `#${path}`) {
      renderRoute();
    } else {
      location.hash = path;
    }
  }

  function displayVersion(version) {
    const build = /^(?:(commit|main)-)?([0-9a-f]{40})$/i.exec(version);
    if (build) return `${build[1] ? `${build[1]}-` : ""}${build[2].slice(0, 7)}`;
    return /^v?\d+\.\d+\.\d+(?:[-+][0-9a-z.+-]+)?$/i.test(version) ? `v${version.replace(/^v/i, "")}` : version;
  }

  function shellIcon(name) {
    if (name === "brand") {
      return `<svg class="brand-mark" aria-hidden="true" viewBox="0 0 32 32">
        <path fill="#b4ccff" d="M2 10 8 4H21C33 4 31 18 22 20L28 28H20L11 16H18C23 16 25 10 20 10Z"/>
        <path fill="#5486ff" d="M7 14 15 12 10 28H3Z"/>
      </svg>`;
    }
    const paths = {
      workloads: "M3 7l9-5 9 5v10l-9 5-9-5Z M3 7l9 5 9-5M12 12v10M7.5 4.5l9 5v4",
      resources: "M2 7l10-5 10 5-10 5Z M2 12l10 5 10-5M2 17l10 5 10-5",
      investigations: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6M6 10h2l1.5-3 2 6 1.5-3h1",
      connections: "M5 3h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM5 14h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2v-3q0-2 2-2ZM7 6.5h1m-1 11h1",
      settings: "M3 7h3m6 0h9M3 17h9m6 0h3M12 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0M18 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
      commands: "M9 9V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V9",
      signout: "M10 4H5q-2 0-2 2v12q0 2 2 2h5M9 12h12m-5-5 5 5-5 5",
      moon: "M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z",
      sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
      more: "M5 12h.1M12 12h.1M19 12h.1",
    };
    return `<svg class="nav-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${name === "more" ? 3.5 : 1.75}" stroke-linejoin="round" stroke-linecap="round"><path d="${paths[name]}"/></svg>`;
  }

  function shell(content, active = "workloads") {
    const rawVersion = state.meta?.version || "";
    const version = html(displayVersion(rawVersion));
    const session = activeInvestigation();
    const investigation = session ? `${html(session.name)} · ${session.evidence.length} pinned` : "";
    const investigations = investigationsAvailable() ? navButton("investigations", "Investigations", active, investigation) : "";
    const utilities = `
      <button type="button" class="nav-button sidebar-command" data-action="open-command-palette" aria-label="Commands">${shellIcon("commands")}<span class="nav-label">Commands <kbd>⌘K</kbd></span></button>
      ${navButton("settings", "Settings", active)}
      <button type="button" class="nav-button" data-theme-toggle>
        <span class="nav-to-dark">${shellIcon("moon")}<span class="nav-label">Dark mode</span></span>
        <span class="nav-to-light">${shellIcon("sun")}<span class="nav-label">Light mode</span></span>
      </button>
      <button type="button" class="nav-button" data-action="sign-out" aria-label="Sign out">${shellIcon("signout")}<span class="nav-label">Sign out</span></button>`;
    app.className = "shell";
    app.innerHTML = `
      <aside class="sidebar">
        <div class="brand" tabindex="0" aria-label="Runwake ${html(rawVersion)}" role="img">${shellIcon("brand")}<span class="nav-label">Runwake <span class="sidebar-version" title="${html(rawVersion)}">${version}</span></span></div>
        <nav class="nav" aria-label="Primary">
          ${navButton("workloads", "Workloads", active)}
          ${navButton("resources", "Resources", active)}
          ${investigations}
          ${navButton("connections", "Connections", active)}
          <button type="button" class="nav-button nav-more ${active === "settings" || active === "investigations" ? "active" : ""}" popovertarget="nav-utilities">${shellIcon("more")}<span class="nav-label">More</span></button>
        </nav>
        <div class="sidebar-foot">${utilities}</div>
        <div id="nav-utilities" popover>
          ${investigations}
          ${utilities}
          <span class="sidebar-version" title="${html(rawVersion)}">Runwake ${version}</span>
        </div>
      </aside>
      <main class="main">${content}</main>`;
    for (const toggle of app.querySelectorAll("[data-theme-toggle]")) {
      toggle.addEventListener("click", () => {
        window.setRunwakeTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
      });
    }
    const mobileMenu = document.getElementById("nav-utilities");
    mobileMenu.addEventListener("click", event => {
      if (event.target.closest("button")) mobileMenu.hidePopover();
    });
  }

  function navButton(name, label, active, detail = "") {
    return `<button type="button" class="nav-button ${name === active ? "active" : ""}" data-nav="/${name}" aria-label="${label}" ${detail ? `title="${detail}" aria-description="${detail}"` : ""} ${name === active ? 'aria-current="page"' : ""}>
      ${shellIcon(name)}<span class="nav-label">${label}${detail ? `<small>${detail}</small>` : ""}</span>
    </button>`;
  }

  async function loadMeta() {
    state.meta = await api("/api/v1/meta");
    state.authenticated = true;
  }

  function remoteAgentsAvailable() {
    return Boolean(state.meta?.features?.remote_agents);
  }

  function investigationsAvailable() {
    return Boolean(state.meta?.features?.investigations);
  }
  async function loadSettings() {
    state.settings = await api("/api/v1/settings");
    return state.settings;
  }
  async function loadSSHProfiles() {
    const response = await api("/api/v1/ssh-profiles");
    state.sshProfiles = response.ssh_profiles || [];
    state.sshProfilesLoaded = true;
    return state.sshProfiles;
  }
  async function loadConnections() {
    const response = await api("/api/v1/connections");
    state.connections = response.connections || [];
    return state.connections;
  }
  async function loadWorkloads(connectionFilter = []) {
    const connectionIDs = filterValues(connectionFilter);
    const query = connectionQuery(connectionIDs);
    const response = await api(`/api/v1/workloads${query}`);
    const incoming = response.workloads || [];
    const errors = response.errors || {};
    if (!connectionIDs.length) {
      state.workloads = incoming;
      state.workloadErrors = errors;
      state.workloadCachedConnections = new Set(state.connections
        .map(connection => connection.id)
        .filter(id => !Object.hasOwn(errors, id)));
      pruneWorkloadImageCheckResults();
      return state.workloads;
    }
    state.workloadErrors = { ...state.workloadErrors };
    for (const id of connectionIDs) delete state.workloadErrors[id];
    Object.assign(state.workloadErrors, errors);
    const selected = new Set(connectionIDs);
    const failed = new Set(Object.keys(errors));
    for (const id of connectionIDs) {
      if (!failed.has(id)) state.workloadCachedConnections.add(id);
    }
    state.workloads = state.workloads
      .filter(item => !selected.has(item.connection_id) || failed.has(item.connection_id))
      .concat(incoming)
      .sort(compareWorkloads);
    pruneWorkloadImageCheckResults();
    return state.workloads;
  }
  async function loadCachedWorkloads(connectionFilter = []) {
    const connectionIDs = filterValues(connectionFilter);
    const query = connectionQuery(connectionIDs);
    const response = await api(`/api/v1/workloads/cache${query}`);
    const incoming = response.workloads || [];
    const observed = response.observed_at || {};
    if (!connectionIDs.length) {
      state.workloads = incoming;
      state.workloadObservedAt = new Map(Object.entries(observed));
      state.workloadCachedConnections = new Set(Object.keys(observed));
      return state.workloads;
    }
    const cached = new Set(Object.keys(observed));
    state.workloads = state.workloads
      .filter(item => !cached.has(item.connection_id))
      .concat(incoming)
      .sort(compareWorkloads);
    for (const [id, timestamp] of Object.entries(observed)) {
      state.workloadObservedAt.set(id, timestamp);
      state.workloadCachedConnections.add(id);
    }
    return state.workloads;
  }
  async function loadMetrics(connectionFilter = []) {
    const connectionIDs = filterValues(connectionFilter);
    const query = connectionQuery(connectionIDs);
    const response = await api(`/api/v1/metrics${query}`);
    const incoming = response.metrics || [];
    const errors = response.errors || {};
    if (!connectionIDs.length) {
      state.metrics = new Map(incoming.map(item => [metricKey(item), item]));
      state.metricErrors = errors;
      return state.metrics;
    }
    state.metricErrors = { ...state.metricErrors };
    for (const id of connectionIDs) delete state.metricErrors[id];
    Object.assign(state.metricErrors, errors);
    const selected = new Set(connectionIDs);
    const failed = new Set(Object.keys(errors));
    const merged = new Map([...state.metrics].filter(([, item]) => !selected.has(item.connection_id) || failed.has(item.connection_id)));
    for (const item of incoming) merged.set(metricKey(item), item);
    state.metrics = merged;
    return state.metrics;
  }

  function loadingPage(active, title = "Loading") {
    shell(`<section class="page"><div class="page-header"><div><h1 class="page-title">${html(title)}</h1></div></div><div class="loading">Loading…</div></section>`, active);
  }

  async function renderRoute() {
    if (!state.authReady || !state.authenticated) return;
    closeWorkloadPreview();
    closeTopologyContextMenu();
    stopActivityStream();
    stopMetricStream();
    stopWorkloadStream();
    stopWorkloadImageCheck();
    stopWorkloadImageSchedulePolling();
    stopWorkloadAutoUpdatePolling();
    stopWorkloadUpdateHistoryRequest();
    stopTopologyLayout();
    stopResourceInventory();
    const route = routeInfo();
    const previousPath = state.route?.path;
    route.restoreUpdateHistory = previousPath === "/activity" && Boolean(state.route.params?.get("update_attempt"))
      && state.route.params.get("history_return") === `/workloads?${route.params}`;
    if (previousPath === "/workloads" && route.path !== "/workloads") {
      state.workloadReturnScope = JSON.stringify([state.filters, state.workloadBrowseMode, state.watchtowerConnectionID]);
      state.watchtowerConnectionID = "";
    }
    state.route = route;
    if (previousPath && previousPath !== route.path) window.scrollTo({ top: 0, left: 0, behavior: "auto" });
    try {
      if (!state.meta) await loadMeta();
      if (state.route !== route) return;
      if (route.path === "/resources") return await renderDockerResources(route.params);
      if (route.path === "/connections") return renderConnections();
      if (route.path === "/investigations") {
        if (!investigationsAvailable()) return navigate("/workloads");
        return renderInvestigations();
      }
      if (route.path === "/settings") return renderSettings();
      if (route.path === "/activity") return renderActivity(route.params);
      if (route.path === "/topology") return renderTopology(route.params);
      return renderWorkloads();
    } catch (error) {
      if (error instanceof AuthenticationRequired) return;
      shell(`<section class="page"><div class="notice error">${html(error.message)}</div></section>`, "workloads");
    }
  }

  let authRefresh = null;
  async function refreshAuth({ background = false, isCurrent } = {}) {
    if (!authRefresh) {
      authRefresh = (async () => {
        const response = await fetch("/api/v1/auth/status", { credentials: "same-origin", cache: "no-store" });
        if (!response.ok) throw new Error("Could not check authentication status.");
        const status = await response.json();
        if (typeof status?.authenticated !== "boolean") throw new Error("Invalid authentication status.");
        return status;
      })().finally(() => { authRefresh = null; });
    }
    try {
      const status = await authRefresh;
      const authenticated = status.authenticated && !status.setup_required;
      if (background && (authenticated || !state.authenticated || isCurrent?.() === false)) return;
      state.authReady = true;
      state.authenticated = authenticated;
      if (authenticated) void renderRoute();
      else renderLogin(status);
    } catch (error) {
      if (background) return;
      state.authReady = false;
      app.className = "login-screen";
      app.innerHTML = `<div class="login-card"><div class="brand">${shellIcon("brand")}<span>Runwake</span></div><h1>Unable to connect</h1><p>Could not check authentication status. Check the server connection and try again.</p><button type="button" class="btn primary" id="auth-retry">Try again</button></div>`;
      document.getElementById("auth-retry").addEventListener("click", () => void refreshAuth());
    }
  }

  async function signOut() {
    const response = await fetch("/api/v1/auth/logout", { method: "POST", credentials: "same-origin" });
    if (!response.ok) throw new Error("Could not sign out. Try again.");
    state.authenticated = false;
    closeWorkloadPreview();
    clearWorkloadImageChecks();
    clearWorkloadUpdateHistory();
    state.meta = null;
    await refreshAuth();
  }

  function renderLogin(status) {
    closeWorkloadPreview();
    clearResourceInventory();
    clearWorkloadUpdateHistory();
    state.workloadRoutebell.clear();
    state.workloadRoutebellRequests.clear();
    state.workloadWakeRequests.clear();
    stopActivityStream();
    stopMetricStream();
    stopWorkloadStream();
    clearWorkloadImageChecks();
    stopTopologyLayout();
    closeModal();
    const setup = Boolean(status.setup_required);
    app.className = "login-screen";
    app.innerHTML = `<form class="login-card" id="login-form">
      <div class="brand">${shellIcon("brand")}<span>Runwake</span></div>
      <h1>${setup ? "Create administrator" : "Sign in"}</h1>
      <p>${setup ? "Choose a new username and password for this Runwake server. Use them to sign in later." : "Sign in to your Runwake server."}</p>
      <div class="login-fields">
        <label>${setup ? "New username" : "Username"}<input class="field" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus></label>
        <label>${setup ? "New password" : "Password"}<input class="field" name="password" type="password" autocomplete="${setup ? "new-password" : "current-password"}" required ${setup ? 'aria-describedby="password-help"' : ""}></label>
        ${setup ? '<div class="login-hint" id="password-help">At least 12 characters, up to 72 UTF-8 bytes, including a non-whitespace character.</div>' : ""}
        ${setup && status.setup_token_required ? '<div class="login-upgrade"><label>Existing access token<input class="field" name="token" type="password" autocomplete="off" required aria-describedby="token-help"></label><div class="login-hint" id="token-help">Enter the existing server access token to authorize this upgrade. It is separate from your new password.</div></div>' : ""}
      </div>
      <div class="login-error" id="login-error" role="alert" tabindex="-1" hidden></div>
      <button class="btn primary full-width" type="submit">${setup ? "Create administrator" : "Sign in"}</button>
    </form>`;
    const loginForm = document.getElementById("login-form");
    loginForm.addEventListener("input", (event) => {
      if (!event.target.hasAttribute("aria-invalid")) return;
      event.target.removeAttribute("aria-invalid");
      event.target.removeAttribute("aria-errormessage");
      loginForm.querySelector("#login-error").hidden = true;
    });
    loginForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const button = form.querySelector("button");
      if (button.disabled) return;
      const fields = new FormData(form);
      const username = String(fields.get("username") || "");
      const password = String(fields.get("password") || "");
      const errorNode = form.querySelector("#login-error");
      const fail = (message, fieldName) => {
        errorNode.textContent = message;
        errorNode.hidden = false;
        const field = fieldName && form.elements.namedItem(fieldName);
        if (field) {
          field.setAttribute("aria-invalid", "true");
          field.setAttribute("aria-errormessage", "login-error");
          field.focus();
        } else errorNode.focus();
      };
      form.querySelectorAll("[aria-invalid]").forEach(field => {
        field.removeAttribute("aria-invalid");
        field.removeAttribute("aria-errormessage");
      });
      if (setup && !/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$/.test(username)) {
        fail("Use 1–64 letters, numbers, dots, underscores, @ or hyphens; start with a letter or number.", "username");
        return;
      }
      if (setup && (Array.from(password).length < 12 || new TextEncoder().encode(password).length > 72)) {
        fail("Choose a password of at least 12 characters and at most 72 UTF-8 bytes.", "password");
        return;
      }
      if (setup && /^\p{White_Space}*$/u.test(password)) {
        fail("Include at least one non-whitespace character in your password.", "password");
        return;
      }
      errorNode.hidden = true;
      button.disabled = true;
      try {
        const body = { username, password };
        if (setup && status.setup_token_required) body.token = String(fields.get("token") || "");
        const response = await fetch(setup ? "/api/v1/auth/setup" : "/api/v1/auth/login", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        if (!response.ok) {
          if (setup && response.status === 409) {
            await refreshAuth();
            return;
          }
          if (response.status === 401 && setup) {
            fail("The access token was not accepted. Check it and try again.", "token");
            return;
          }
          if (response.status === 401) throw new Error("Username or password was not accepted. Try again.");
          throw new Error("Could not complete the request. Check your details and try again.");
        }
        state.meta = null;
        state.authenticated = true;
        await renderRoute();
      } catch (error) {
        fail(error.message || "Could not connect to the server. Try again.");
      } finally {
        button.disabled = false;
      }
    });
    document.querySelector('#login-form [name="username"]')?.focus();
  }
  function workloadDiscoveryConnections() {
    if (workloadArea() === "automation") {
      const connection = workloadAutomationConnection();
      return connection ? [connection] : [];
    }
    return state.watchtowerConnectionID ? state.connections.filter(connection => connection.id === state.watchtowerConnectionID) : state.connections;
  }

  async function renderWorkloads() {
    cancelWorkloadImageCheckOnFilterChange();
    const renderID = ++state.workloadRenderID;
    stopWorkloadStream();
    state.workloadRefreshing = false;
    state.workloadRefreshScope = [];
    state.workloadStreamTotal = 0;
    state.workloadStreamCompleted = 0;
    state.workloadDiscovered = 0;
    try {
      await loadConnections();
      if (renderID !== state.workloadRenderID || state.route?.path !== "/workloads") return;
      if (["history", "deployments"].includes(workloadArea())) {
        drawWorkloads();
        return;
      }
      const available = new Set(state.connections.map(connection => connection.id));
      state.workloads = state.workloads.filter(item => available.has(item.connection_id));
      for (const id of state.workloadCachedConnections) {
        if (!available.has(id)) state.workloadCachedConnections.delete(id);
      }
      for (const id of state.workloadPendingConnections) {
        if (!available.has(id)) state.workloadPendingConnections.delete(id);
      }
      for (const id of state.workloadObservedAt.keys()) {
        if (!available.has(id)) state.workloadObservedAt.delete(id);
      }
      for (const id of state.workloadRoutebell.keys()) {
        if (!available.has(id)) state.workloadRoutebell.delete(id);
      }
      const discoveryConnections = workloadDiscoveryConnections();
      const uncachedConnections = discoveryConnections
        .map(connection => connection.id)
        .filter(id => !state.workloadCachedConnections.has(id));
      if (uncachedConnections.length) await loadCachedWorkloads(uncachedConnections);
    } catch (error) {
      if (error instanceof AuthenticationRequired) return;
      if (renderID !== state.workloadRenderID) return;
      state.workloadRefreshing = false;
      throw error;
    }
    if (renderID !== state.workloadRenderID || state.route?.path !== "/workloads") return;
    const discoveryConnections = workloadDiscoveryConnections();
    const missingConnections = discoveryConnections
      .map(connection => connection.id)
      .filter(id => !state.workloadCachedConnections.has(id) || state.workloadPendingConnections.has(id));
    state.workloadRefreshing = missingConnections.length > 0;
    state.workloadRefreshScope = missingConnections;
    const pollConnections = workloadArea() === "automation" ? discoveryConnections : state.connections.filter(directDockerConnection);
    startWorkloadImageSchedulePolling(pollConnections);
    startWorkloadAutoUpdatePolling(pollConnections);
    drawWorkloads();
    if (workloadArea() === "inventory") {
      loadWorkloadRoutebell(discoveryConnections.filter(connection => !missingConnections.includes(connection.id)));
    }
    if (!state.connections.length) {
      state.workloadRefreshing = false;
      updateWorkloadView();
      return;
    }
    if (missingConnections.length) {
      startWorkloadStream(renderID, true, missingConnections);
    } else if (workloadArea() === "inventory" && !state.metrics.size && discoveryConnections.length) {
      loadWorkloadMetrics(renderID, state.watchtowerConnectionID ? [state.watchtowerConnectionID] : []);
    }
  }

  function refreshWorkloads(connectionFilter = [], { afterMutation = false } = {}) {
    if (state.workloadRefreshing && !afterMutation) return;
    let connectionIDs = filterValues(connectionFilter);
    if (state.workloadRefreshing && connectionIDs.length) {
      const currentScope = filterValues(state.workloadRefreshScope);
      connectionIDs = currentScope.length ? [...new Set([...currentScope, ...connectionIDs])] : [];
    }
    const targetConnectionIDs = connectionIDs.length
      ? connectionIDs
      : state.connections.map(connection => connection.id);
    for (const id of targetConnectionIDs) state.workloadPendingConnections.add(id);
    const renderID = ++state.workloadRenderID;
    stopWorkloadStream();
    state.workloadRefreshing = true;
    state.workloadRefreshScope = connectionIDs;
    state.workloadStreamTotal = 0;
    state.workloadStreamCompleted = 0;
    state.workloadDiscovered = 0;
    if (connectionIDs.length) {
      state.workloadErrors = { ...state.workloadErrors };
      for (const id of connectionIDs) delete state.workloadErrors[id];
    } else {
      state.workloadErrors = {};
    }
    updateWorkloadView();
    if (!state.connections.length) {
      state.workloadRefreshing = false;
      state.workloadRefreshScope = [];
      updateWorkloadView();
      return;
    }
    startWorkloadStream(renderID, true, connectionIDs);
  }

  function workloadArea(params = state.route?.params) {
    if (params?.get("update_history") === "1") return "history";
    if (params?.get("view") === "deployments") return "deployments";
    return params?.get("view") === "automation" ? "automation" : "inventory";
  }

  function workloadIcon(name) {
    const paths = {
      inventory: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
      deployments: "M4 15v5h16v-5M12 15V3M6 9l6-6 6 6",
      history: "M3 4v6h6M3 10a9 9 0 1 1 2 8M12 7v5l3 2",
      automation: "M13 2 4 14h7l-1 8 10-13h-8z",
      save: "M6 3h12v18l-6-4-6 4Z",
      refresh: "M20 10a8 8 0 1 0-1 7M20 4v6h-6",
      add: "M5 12h14M12 5v14",
      more: "M5 12h.1M12 12h.1M19 12h.1",
      filter: "M3 7h4m4 0h10M3 17h10m4 0h4M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0m6 10a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
      logs: "M4 5h16v14H4zM8 9l3 3-3 3m5 0h3",
      preview: "M4 5h16v14H4zM13 5v14M16 9h1m-1 3h1m-1 3h1",
      layers: "M2 7l10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5",
      node: "M3 4h18v16H3ZM3 12h18M7 8h1m-1 8h1",
      cluster: "M12 2l9 5v10l-9 5-9-5V7ZM3 7l9 5 9-5M12 12v10",
      topology: "M9 2h6v5H9ZM2 16h6v5H2Zm14 0h6v5h-6ZM12 7v5M5 16v-4h14v4",
      deployment: "M4 12h16M14 6l6 6-6 6",
    };
    return `<svg class="workload-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${name === "more" ? 4 : 1.7}" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
  }

  function workloadAreaNavigation(area, actions = "") {
    const links = [
      ["inventory", "Inventory", "/workloads"],
      ["deployments", "Deployments", "/workloads?view=deployments"],
      ["history", "Update history", "/workloads?update_history=1"],
      ["automation", "Automation", "/workloads?view=automation"],
    ];
    return `<header class="workload-area-header">
      <div class="workload-heading">
        <h1 class="page-title">Workloads</h1>
        ${area === "inventory" ? `<div id="workload-result-state">${workloadResultState()}</div>` : ""}
        ${actions}
      </div>
      <nav class="workload-area-nav" aria-label="Workloads views">${links.map(([key, title, path]) =>
        `<a href="#${path}" ${area === key ? 'aria-current="page"' : ""}>${workloadIcon(key)}${title}</a>`).join("")}</nav>
    </header>`;
  }

  function drawWorkloads() {
    const area = workloadArea();
    if (area === "deployments") return drawDeployments();
    if (area !== "inventory") {
      shell(`<section class="page workload-management-page">
        ${workloadAreaNavigation(area)}
        ${area === "history" ? workloadUpdateHistoryView() : workloadAutomationView()}
      </section>`, "workloads");
      if (area === "history") bindWorkloadUpdateHistory();
      else bindWorkloadAutomation();
      return;
    }
    pruneWorkloadImageCheckResults();
    const filters = state.filters;
    const namespaces = [...new Set(state.workloads.map(item => item.namespace).filter(Boolean))].sort();
    const matches = filteredWorkloads();
    const filtered = workloadImageUpdateView(matches);
    setWorkloadViewItems(filtered);
    if (state.workloadReturnScope !== JSON.stringify([filters, state.workloadBrowseMode, state.watchtowerConnectionID])) state.workloadWindowScrollTop = 0;
    const body = `
      <section class="page workloads-page" aria-busy="${state.workloadRefreshing}">
        ${workloadAreaNavigation(area, state.connections.length ? `<button type="button" class="btn primary workload-add" data-action="add-connection">${workloadIcon("add")}Add connection</button>` : "")}
        <div id="watchtower-panel">${watchtowerPanel()}</div>
        <div id="workload-errors">${workloadErrorNotice()}</div>
        <div id="metrics-availability">${metricsAvailability()}</div>
        ${state.connections.length ? `
          <div id="workload-inventory-status">${workloadInventoryStatus()}</div>
          ${savedWorkloadViews()}
          <div class="workload-toolbar">
            <div class="search-wrap"><label class="sr-only" for="workload-search">Search workloads</label><input id="workload-search" class="field" type="search" placeholder="Search" value="${html(filters.search)}"></div>
            <button class="btn workload-filter-toggle" type="button" id="workload-filter-toggle" aria-controls="workload-filter-grid" aria-expanded="false">${workloadIcon("filter")}<span class="workload-filter-label">Filters</span><span id="workload-filter-count" class="workload-filter-count" ${workloadActiveFilterCount() ? "" : "hidden"}>${html(workloadActiveFilterCount())}</span></button>
            <button type="button" id="workload-image-update-filter" class="btn workload-update-filter" data-action="toggle-workload-image-updates" aria-pressed="false" hidden>Updates available</button>
            <div class="workload-header-actions">
              <button type="button" class="btn workload-header-action" data-action="save-workload-view" aria-label="Save workload view" title="Save workload view">${workloadIcon("save")}</button>
              <button type="button" id="refresh-workloads" class="btn workload-header-action" data-action="refresh-workloads" aria-label="${html(workloadRefreshTitle())}" title="${html(workloadRefreshTitle())}" ${state.workloadRefreshing ? "disabled" : ""}>${workloadIcon("refresh")}</button>
              <details id="workload-more-options" class="workload-more-options" hidden><summary class="btn workload-header-action" aria-label="More options" title="More options">${workloadIcon("more")}</summary><div class="workload-more-options-menu"><button type="button" id="check-workload-images" data-action="check-workload-images" aria-describedby="workload-image-check-reason">Check images</button><span id="workload-image-check-reason"></span></div></details>
            </div>
          </div>
          <div class="workload-filter-grid" id="workload-filter-grid" hidden>
            ${renderWorkloadFilterMenu("connection-filter", "connection", "Connection", [{ value: "", label: "All connections" }, ...state.connections.map(connection => ({ value: connection.id, label: connection.name }))], filters.connection, true)}
            ${renderWorkloadFilterMenu("namespace-filter", "namespace", "Namespace", [{ value: "", label: "All namespaces" }, ...namespaces.map(namespace => ({ value: namespace, label: namespace }))], filters.namespace, true)}
            ${renderWorkloadFilterMenu("status-filter", "status", "State", [{ value: "", label: "Any state" }, { value: "good", label: "Ready" }, { value: "warn", label: "Needs attention" }, { value: "bad", label: "Failed" }, { value: "other", label: "Other" }], filters.status)}
            <button id="workload-filter-clear" type="button" class="workload-filter-reset" data-action="clear-filters" ${workloadActiveFilterCount() ? "" : "hidden"}>Clear filters</button>
          </div>
          <div id="workload-image-check" class="workload-image-check">
            <span id="workload-image-check-status" role="status" aria-live="polite"></span>
          </div>
          ` : ""}
        <span id="workload-selection-announcement" class="sr-only" role="status" aria-live="polite"></span><div id="workload-content">${workloadContent(filtered)}</div>
      </section>`;
    shell(body, "workloads");
    rememberWorkloadSelectionMarkup();
    bindWorkloadControls();
    updateNamespaceOptions();
    updateWorkloadImageCheckControls(matches);
    updateWorkloadAutoUpdateControls();
  }

  function savedWorkloadViews() {
    const views = (state.personal.views || []).filter(item => item.kind === "workloads");
    if (!views.length) return "";
    return `<div class="saved-view-strip" aria-label="Saved workload views"><span>Saved views</span><div>${views.map(view => `<button type="button" class="saved-view-button" data-action="apply-saved-view" data-id="${html(view.id)}">${html(view.name)}</button>`).join("")}</div><button type="button" class="btn ghost small" data-action="manage-saved-views">Manage</button></div>`;
  }

  function workloadSelectionBar() {
    const selectedItems = selectedWorkloadItems();
    const selected = selectedItems.length;
    if (!selected) return "";
    const { count, hidden } = workloadSelectionLabels(selectedItems);
    const summary = `${count}${hidden}`;
    const everySelectionIsManageable = selected === state.selectedWorkloads.size
      && selectedItems.every(item => !managedDeploymentID(item) && item.platform === "docker" && item.uid && canManageDockerConnection(item.connection_id));
    const includesDocker = selectedItems.some(item => item.platform === "docker");
    const overLimit = selected > WORKLOAD_SELECTION_LIMIT;
    const disabled = overLimit ? "disabled" : "";
    const containerLabel = selected === 1 ? "container" : "containers";
    const runtimeActions = everySelectionIsManageable
      ? `<button type="button" class="workload-selection-action" data-action="restart-selected-containers" ${disabled}>Restart ${containerLabel}…</button>`
      : includesDocker ? `<span class="workload-selection-note">${selectedItems.some(managedDeploymentID) ? "Manage deployed applications in Deployments." : "Runtime actions require managed Docker containers only."}</span>` : "";
    return `<div class="log-menu-field workload-selection-bar"><button type="button" class="log-menu-trigger table-text-action workload-selection-trigger" data-action="toggle-log-menu" aria-haspopup="dialog" aria-controls="workload-selection-menu" aria-expanded="false" aria-label="${summary}" title="${summary}"><span>${selected.toLocaleString()} selected${hidden}</span><span class="log-menu-chevron" aria-hidden="true"></span></button><div id="workload-selection-menu" class="log-menu workload-selection-menu" role="dialog" aria-label="Selected workload actions" hidden><div class="workload-selection-heading">${summary}</div><div class="workload-selection-actions"><button type="button" class="workload-selection-action" data-action="open-selected-logs" ${disabled}>${selected === 1 ? "View logs" : "Open merged logs"}</button>${workloadAutoUpdateSelectionAction(selectedItems, disabled)}${runtimeActions}${overLimit ? `<span class="workload-selection-note">${html(WORKLOAD_BULK_ACTION_LIMIT_MESSAGE)}</span>` : ""}<button type="button" class="workload-selection-action" data-action="clear-workload-selection">Clear selection</button>${everySelectionIsManageable ? `<div class="workload-selection-divider"></div><button type="button" class="workload-selection-action danger" data-action="delete-selected-containers" ${disabled}>Delete ${containerLabel}…</button>` : ""}</div></div></div>`;
  }

  function workloadSelectionLabels(selectedItems) {
    const hiddenKeys = new Set(selectedItems.map(metricKey));
    for (const item of state.workloadViewItems) {
      if (!hiddenKeys.size) break;
      hiddenKeys.delete(metricKey(item));
    }
    const count = selectedItems.length;
    return {
      count: `${count.toLocaleString()} workload${count === 1 ? "" : "s"} selected`,
      hidden: hiddenKeys.size ? ` · ${hiddenKeys.size.toLocaleString()} hidden` : "",
    };
  }

  function selectedWorkloadItems() {
    return state.workloads.filter(item => state.selectedWorkloads.has(metricKey(item)));
  }

  function setWorkloadSelection(key, checked, extend) {
    let keys = [key];
    let hasRange = false;
    if (extend && state.workloadSelectionAnchor) {
      const visibleKeys = state.workloadViewItems.map(metricKey);
      const anchor = visibleKeys.indexOf(state.workloadSelectionAnchor);
      const endpoint = visibleKeys.indexOf(key);
      if (anchor >= 0 && endpoint >= 0) {
        const start = Math.min(anchor, endpoint);
        const end = Math.max(anchor, endpoint);
        keys = visibleKeys.slice(start, end + 1);
        hasRange = true;
      }
    }
    const selected = state.selectedWorkloads;
    for (const item of keys) {
      if (checked) selected.add(item);
      else selected.delete(item);
    }
    if (!hasRange) state.workloadSelectionAnchor = key;
    updateWorkloadSelectionBar();
  }

  function rememberWorkloadSelectionMarkup() {
    const target = document.getElementById("workload-selection-bar");
    if (target) target.dataset.selectionMarkup = workloadSelectionBar();
  }

  function updateWorkloadSelectionBar({ announce = true } = {}) {
    const target = document.getElementById("workload-selection-bar");
    if (target) {
      const markup = workloadSelectionBar();
      if (target.dataset.selectionMarkup !== markup) {
        const focused = target.contains(document.activeElement) ? document.activeElement : null;
        const focusedAction = focused?.dataset.action;
        const oldField = target.querySelector(".log-menu-field");
        const wasOpen = Boolean(target.querySelector(".log-menu:not([hidden])"));
        const opensUp = oldField?.classList.contains("opens-up");
        const alignsRight = oldField?.classList.contains("aligns-right");
        target.innerHTML = markup;
        target.dataset.selectionMarkup = markup;
        if (wasOpen) {
          const field = target.querySelector(".log-menu-field");
          field?.classList.toggle("opens-up", Boolean(opensUp));
          field?.classList.toggle("aligns-right", Boolean(alignsRight));
          const menu = target.querySelector(".log-menu");
          const trigger = target.querySelector(".log-menu-trigger");
          if (menu && trigger) {
            menu.hidden = false;
            trigger.setAttribute("aria-expanded", "true");
          }
        }
        if (focused) {
          const next = [...target.querySelectorAll("[data-action]")].find(item => item.dataset.action === focusedAction && !item.disabled);
          (next || target.querySelector(".log-menu-trigger") || document.getElementById("workload-search"))?.focus({ preventScroll: true });
        }
      }
    }
    const announcement = document.getElementById("workload-selection-announcement");
    if (announce && announcement) {
      const { count, hidden } = workloadSelectionLabels(selectedWorkloadItems());
      announcement.textContent = `${count}${hidden}`;
    }
    document.querySelectorAll("[data-select-workload]").forEach(input => {
      input.checked = state.selectedWorkloads.has(input.dataset.selectWorkload);
    });
    updateWorkloadGroupSelection();
  }

  function renderWorkloadFilterMenu(inputID, filter, label, options, selected, multiple = false) {
    const menuID = `${inputID}-menu`;
    const optionsID = `${menuID}-options`;
    const selectedValues = filterValues(selected);
    const selectedOptions = options.filter(option => selectedValues.includes(option.value));
    const selectedLabel = multiple && selectedOptions.length > 1
      ? `${selectedOptions.length} ${filter === "connection" ? "connections" : "namespaces"}`
      : selectedOptions[0]?.label || options[0]?.label || "";
    const fullLabel = selectedOptions.length ? selectedOptions.map(option => option.label).join(", ") : options[0]?.label || "";
    return `<div class="log-menu-field workload-filter-menu" data-workload-filter="${html(filter)}" data-options="${html(workloadFilterSignature(options))}" data-multiple="${multiple}">
      <input id="${html(inputID)}" type="hidden" value="${html(multiple ? JSON.stringify(selectedValues) : selectedValues[0] || "")}">
      <button type="button" class="log-menu-trigger" data-action="toggle-log-menu" aria-label="${html(label)}: ${html(fullLabel)}" title="${html(fullLabel)}" aria-haspopup="dialog" aria-controls="${menuID}" aria-expanded="false">
        <span data-log-menu-label>${html(selectedLabel)}</span><span class="log-menu-chevron" aria-hidden="true"></span>
      </button>
      <div id="${menuID}" class="log-menu" role="dialog" aria-label="Choose ${html(label.toLowerCase())}" hidden>
        ${renderLogMenuSearch(`Search ${label.toLowerCase()}…`, optionsID)}
        <div class="log-menu-results-meta" data-log-menu-summary>${options.length} options</div>
        <div id="${optionsID}" role="listbox" aria-label="${html(label)} options" aria-multiselectable="${multiple}" data-log-menu-options>${workloadFilterOptions(options, selectedValues, filter, multiple)}</div>
        ${renderLogMenuEmpty()}
        ${multiple ? `<div class="workload-multiselect-footer"><span data-workload-selection-count>${selectedValues.length ? `${selectedValues.length} selected` : "All"}</span><div><button type="button" class="workload-filter-clear" data-action="clear-workload-filter-draft">Clear</button><button type="button" class="workload-filter-apply" data-action="apply-workload-filter">Apply</button></div></div>` : ""}
      </div>
    </div>`;
  }

  function renderFixedChoiceMenu(inputID, name, label, options, selected) {
    const selectedOption = options.find(option => option.value === selected) || options[0];
    const menuID = `${inputID}-menu`;
    return `<div class="log-menu-field fixed-choice-menu" data-fixed-choice-menu data-choice-label="${html(label)}">
      <input id="${html(inputID)}" type="hidden" name="${html(name)}" value="${html(selectedOption.value)}">
      <button type="button" class="log-menu-trigger" data-action="toggle-log-menu" aria-label="${html(label)}: ${html(selectedOption.label)}" aria-haspopup="listbox" aria-controls="${html(menuID)}" aria-expanded="false">
        <span data-log-menu-label>${html(selectedOption.label)}</span><span class="log-menu-chevron" aria-hidden="true"></span>
      </button>
      <div id="${html(menuID)}" class="log-menu fixed-choice-popover" role="listbox" aria-label="${html(label)}" hidden>
        <div data-log-menu-options>
          ${options.map(option => `<button type="button" class="log-menu-option fixed-choice-option ${option.value === selectedOption.value ? "selected" : ""}" role="option" aria-selected="${option.value === selectedOption.value}" data-action="select-fixed-choice" data-value="${html(option.value)}" data-label="${html(option.label)}" data-search="${html(`${option.label} ${option.description}`.toLowerCase())}">
            <span class="fixed-choice-copy"><strong>${html(option.label)}</strong><small>${html(option.description)}</small></span><span class="log-menu-check" aria-hidden="true">✓</span>
          </button>`).join("")}
        </div>
      </div>
    </div>`;
  }

  function selectFixedChoice(option) {
    const field = option?.closest("[data-fixed-choice-menu]");
    const input = field?.querySelector("input[type=hidden]");
    const value = option?.dataset.value || "";
    const label = option?.dataset.label || "";
    if (!field || !input || !value || !label) return;
    input.value = value;
    field.querySelector("[data-log-menu-label]")?.replaceChildren(document.createTextNode(label));
    const trigger = field.querySelector(".log-menu-trigger");
    if (trigger) trigger.setAttribute("aria-label", `${field.dataset.choiceLabel}: ${label}`);
    for (const item of field.querySelectorAll(".log-menu-option")) {
      const selected = item === option;
      item.classList.toggle("selected", selected);
      item.setAttribute("aria-selected", String(selected));
    }
    closeLogMenus(true);
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function workloadFilterOptions(options, selected, filter, multiple = false) {
    const selectedValues = new Set(filterValues(selected));
    return options.map(option => {
      const isSelected = option.value ? selectedValues.has(option.value) : selectedValues.size === 0;
      return `<button type="button" class="log-menu-option ${isSelected ? "selected" : ""}" role="option" aria-selected="${isSelected}" data-action="${multiple ? "toggle-workload-filter-option" : "select-workload-filter"}" data-filter="${html(filter)}" data-value="${html(option.value)}" data-label="${html(option.label)}" data-search="${html(option.label.toLowerCase())}" title="${html(option.label)}"><span>${html(option.label)}</span><span class="log-menu-check" aria-hidden="true">✓</span></button>`;
    }).join("");
  }

  function workloadFilterSignature(options) {
    return JSON.stringify(options);
  }

  function startWorkloadStream(renderID, preserveExisting, connectionFilter = []) {
    const connectionIDs = filterValues(connectionFilter);
    const query = connectionQuery(connectionIDs);
    const source = new EventSource(`/api/v1/workloads/stream${query}`);
    const initialItems = new Map((preserveExisting ? state.workloads : []).map(item => [metricKey(item), item]));
    const targetConnections = new Set(connectionIDs.length ? connectionIDs : state.connections.map(connection => connection.id));
    const stream = {
      source,
      renderID,
      connectionIDs,
      targetConnections,
      complete: false,
      fallingBack: false,
      seen: new Set(),
      initialKeys: new Set(initialItems.keys()),
      items: initialItems,
    };
    state.workloadStream = stream;

    source.addEventListener("start", event => {
      if (state.workloadStream !== stream) return;
      const payload = JSON.parse(event.data);
      state.workloadStreamTotal = Number(payload.connections || 0);
      scheduleWorkloadView();
    });
    source.addEventListener("workload", event => {
      if (state.workloadStream !== stream) return;
      const workload = JSON.parse(event.data);
      const key = metricKey(workload);
      stream.seen.add(key);
      stream.items.set(key, workload);
      state.workloadDiscovered = stream.seen.size;
      scheduleWorkloadView();
    });
    source.addEventListener("connection-complete", event => {
      if (state.workloadStream !== stream) return;
      const payload = JSON.parse(event.data);
      state.workloadStreamCompleted += 1;
      if (payload.error) state.workloadErrors[payload.connection_id] = payload.error;
      else {
        delete state.workloadErrors[payload.connection_id];
        state.workloadCachedConnections.add(payload.connection_id);
        state.workloadObservedAt.set(payload.connection_id, new Date().toISOString());
      }
      state.workloadPendingConnections.delete(payload.connection_id);
      scheduleWorkloadView();
    });
    source.addEventListener("complete", event => {
      if (state.workloadStream !== stream) return;
      stream.complete = true;
      if (state.workloadRenderTimer) clearTimeout(state.workloadRenderTimer);
      state.workloadRenderTimer = 0;
      const payload = JSON.parse(event.data);
      const failures = new Set(Object.keys(payload.errors || {}));
      state.workloadErrors = { ...state.workloadErrors, ...(payload.errors || {}) };
      state.workloads = [...stream.items.entries()]
        .filter(([key, item]) => {
          if (!stream.targetConnections.has(item.connection_id)) return true;
          if (failures.has(item.connection_id)) return stream.initialKeys.has(key) || stream.seen.has(key);
          return stream.seen.has(key);
        })
        .map(([, item]) => item)
        .sort(compareWorkloads);
      pruneWorkloadImageCheckResults();
      state.workloadRefreshing = false;
      state.workloadRefreshScope = [];
      source.close();
      state.workloadStream = null;
      updateWorkloadView();
      loadWorkloadMetrics(renderID, connectionIDs);
      refreshWorkloadRoutebell(connectionIDs);
    });
    source.addEventListener("error", () => {
      if (state.workloadStream !== stream || stream.complete || stream.fallingBack) return;
      stream.fallingBack = true;
      source.close();
      loadWorkloads(connectionIDs).then(() => {
        if (renderID !== state.workloadRenderID || state.route?.path !== "/workloads") return;
        state.workloadRefreshing = false;
        state.workloadRefreshScope = [];
        for (const id of stream.targetConnections) state.workloadPendingConnections.delete(id);
        state.workloadStream = null;
        updateWorkloadView();
        loadWorkloadMetrics(renderID, connectionIDs);
        refreshWorkloadRoutebell(connectionIDs);
      }).catch(error => {
        if (error instanceof AuthenticationRequired) return;
        if (renderID !== state.workloadRenderID) return;
        state.workloadRefreshing = false;
        state.workloadRefreshScope = [];
        state.workloadStream = null;
        updateWorkloadView();
        toast(`Refresh failed: ${error.message}`, "error");
      });
    });
  }

  function stopWorkloadStream() {
    if (state.workloadStream?.source) state.workloadStream.source.close();
    state.workloadStream = null;
    if (state.workloadRenderTimer) clearTimeout(state.workloadRenderTimer);
    state.workloadRenderTimer = 0;
    if (state.workloadWindowFrame) cancelAnimationFrame(state.workloadWindowFrame);
    state.workloadWindowFrame = 0;
    if (state.workloadScrollIdleTimer) clearTimeout(state.workloadScrollIdleTimer);
    state.workloadScrollIdleTimer = 0;
    state.workloadScrollActive = false;
    state.workloadViewPending = false;
  }

  function scheduleWorkloadView() {
    if (state.workloadRenderTimer) return;
    state.workloadRenderTimer = setTimeout(() => {
      state.workloadRenderTimer = 0;
      const stream = state.workloadStream;
      if (stream) state.workloads = [...stream.items.values()].sort(compareWorkloads);
      updateWorkloadView();
    }, WORKLOAD_STREAM_RENDER_MS);
  }

  function setWorkloadViewItems(items) {
    const { search, connection, namespace, status } = state.filters;
    const scope = JSON.stringify([search, connection, namespace, status, state.workloadUpdatesScope]);
    if (state.workloadExitedScope !== scope) {
      state.workloadExitedScope = scope;
      state.workloadCollapsedGroups = new Set();
      state.workloadExitedOpen = Boolean(search.trim() || status === "bad" || status === "warn" || status === "other");
    }
    const main = [];
    const exited = [];
    const groups = new Map();
    const counts = { good: 0, warn: 0, bad: 0, other: 0, stopped: 0, paused: 0, exited: 0 };
    for (const item of items) {
      const lifecycle = workloadLifecycleBucket(item);
      const bucket = statusBucket(item);
      counts[bucket]++;
      const dormant = lifecycle === "dormant" ? dockerDormantState(item) : "";
      if (bucket === "other") {
        if (dormant) counts[dormant]++;
        else if (item.platform === "docker" && lifecycle === "terminal" && dockerRuntimeState(item) === "exited") counts.exited++;
      }
      if (item.platform === "docker" && lifecycle === "terminal") {
        exited.push(item);
      } else if (item.platform === "docker" && (lifecycle === "running" || lifecycle === "dormant")) {
        const project = composeProjectName(item);
        const key = workloadRunningGroupKey(item.connection_id, project);
        if (!groups.has(key)) {
          const group = {
            key, project, connectionID: item.connection_id, connection: item.connection || item.connection_id,
            items: [], metricKeys: [], running: 0, stopped: 0, paused: 0, updates: 0,
            issues: { bad: { count: 0, names: [] }, warn: { count: 0, names: [] } },
          };
          groups.set(key, group);
          main.push({ group });
        }
        const group = groups.get(key);
        group.items.push(item);
        if (bucket === "bad" || bucket === "warn") {
          const issue = group.issues[bucket];
          issue.count++;
          if (issue.names.length < 3) issue.names.push(item.name);
        }
        if (lifecycle === "running") {
          group.running++;
          if (hasRegistryImageUpdate(workloadRegistryImageResult(item))) group.updates++;
        } else {
          group[dormant]++;
        }
      } else {
        main.push({ item });
      }
    }
    if (groups.size) {
      for (const item of state.workloads) {
        if (item.platform !== "docker" || workloadLifecycleBucket(item) !== "running") continue;
        const group = groups.get(workloadRunningGroupKey(item.connection_id, composeProjectName(item)));
        if (group) group.metricKeys.push(metricKey(item));
      }
      for (const group of groups.values()) group.metrics = workloadGroupMetrics(group);
    }
    const rows = [];
    const visible = [];
    const addItem = item => {
      rows.push({ itemIndex: visible.length });
      visible.push(item);
    };
    for (const { group, item } of main) {
      if (group) {
        rows.push({ group, itemIndex: visible.length });
        if (!state.workloadCollapsedGroups.has(group.key)) group.items.forEach(addItem);
      } else {
        addItem(item);
      }
    }
    state.workloadRunningGroups = groups;
    state.workloadMainCount = items.length - exited.length;
    state.workloadMainRowCount = rows.length;
    state.workloadExitedItems = exited;
    if (state.workloadExitedOpen) exited.forEach(addItem);
    state.workloadRows = rows;
    state.workloadViewItems = visible;
    if (state.workloadSelectionAnchor && !state.workloadViewItems.some(item => metricKey(item) === state.workloadSelectionAnchor)) {
      state.workloadSelectionAnchor = "";
    }
    state.workloadStateCounts = counts;
    state.workloadViewVersion += 1;
  }

  function updateWorkloadView(resetScroll = false) {
    if (state.route?.path !== "/workloads") return;
    const content = document.getElementById("workload-content");
    if (!content) {
      updateWorkloadAutoUpdateControls();
      return;
    }
    const viewport = document.getElementById("workload-table-scroll");
    if (!resetScroll && ((state.workloadScrollActive && viewport) || workloadActionMenuOpen())) {
      state.workloadViewPending = true;
      return;
    }
    state.workloadViewPending = false;
    const matches = filteredWorkloads();
    updateWorkloadImageCheckControls(matches);
    updateWorkloadAutoUpdateControls();
    const items = workloadImageUpdateView(matches);
    setWorkloadViewItems(items);
    const displayMode = workloadDisplayMode(items);
    const shouldShowTable = state.connections.length && state.workloads.length && items.length && displayMode === "list";
    if (!shouldShowTable || !viewport) {
      const overviewScroll = document.getElementById("workload-overview-scroll")?.scrollTop || 0;
      content.innerHTML = workloadContent(items);
      rememberWorkloadSelectionMarkup();
      content.dataset.workloadView = displayMode;
      state.workloadWindowScrollTop = 0;
      bindWorkloadViewport();
      const nextOverview = document.getElementById("workload-overview-scroll");
      if (nextOverview && !resetScroll) nextOverview.scrollTop = overviewScroll;
    } else {
      content.dataset.workloadView = "list";
      if (resetScroll) {
        state.workloadWindowScrollTop = 0;
        viewport.scrollTop = 0;
      }
      updateWorkloadWindow(true);
    }
    updateWorkloadSelectionBar({ announce: false });
    const stateSummary = document.getElementById("workload-result-state");
    if (stateSummary) {
      const summary = workloadResultState();
      if (stateSummary.innerHTML !== summary) stateSummary.innerHTML = summary;
    }
    updateNamespaceOptions();
    const watchtower = document.getElementById("watchtower-panel");
    if (watchtower && state.watchtowerConnectionID) {
      const openGroups = [...watchtower.querySelectorAll("details")].map(item => item.open);
      const focused = watchtower.contains(document.activeElement) ? document.activeElement : null;
      const focusAction = focused?.dataset.action;
      const focusContainer = focused?.dataset.container;
      const focusSummary = focused?.tagName === "SUMMARY" ? [...watchtower.querySelectorAll("summary")].indexOf(focused) : -1;
      watchtower.innerHTML = watchtowerPanel();
      watchtower.querySelectorAll("details").forEach((item, index) => { item.open = Boolean(openGroups[index]); });
      if (focusSummary >= 0) watchtower.querySelectorAll("summary")[focusSummary]?.focus();
      else if (focusAction) [...watchtower.querySelectorAll("[data-action]")].find(item => item.dataset.action === focusAction && item.dataset.container === focusContainer)?.focus();
    }
    const errors = document.getElementById("workload-errors");
    if (errors) errors.innerHTML = workloadErrorNotice();
    const status = document.getElementById("workload-inventory-status");
    if (status) status.innerHTML = workloadInventoryStatus();
    const page = content.closest(".page");
    if (page) page.setAttribute("aria-busy", String(state.workloadRefreshing));
    const refresh = document.getElementById("refresh-workloads");
    if (refresh) {
      refresh.disabled = state.workloadRefreshing;
      refresh.title = workloadRefreshTitle();
      refresh.setAttribute("aria-label", workloadRefreshTitle());
    }
    updateWorkloadFilterSummary();
  }

  function workloadActiveFilterCount() {
    return Number(filterValues(state.filters.connection).length > 0)
      + Number(filterValues(state.filters.namespace).length > 0)
      + Number(Boolean(state.filters.status));
  }

  function updateWorkloadFilterSummary() {
    const count = workloadActiveFilterCount();
    const badge = document.getElementById("workload-filter-count");
    const clear = document.getElementById("workload-filter-clear");
    if (badge) {
      badge.textContent = String(count);
      badge.hidden = !count;
    }
    if (clear) clear.hidden = !count;
  }

  function workloadRefreshTitle() {
    const connectionIDs = filterValues(state.workloadRefreshing ? state.workloadRefreshScope : state.filters.connection);
    if (connectionIDs.length === 1) return `Refresh ${connectionName(connectionIDs[0])} only`;
    if (connectionIDs.length > 1) return `Refresh ${connectionIDs.length} selected connections`;
    return "Refresh all connections";
  }

  function filteredWorkloads() {
    const filters = state.filters;
    const needle = filters.search.toLowerCase();
    const workloads = { running: [], dormant: [], other: [], terminal: [] };
    for (const item of state.workloads) {
      const registry = needle ? workloadRegistryImageResult(item) : null;
      const haystack = [
        item.name,
        managedDeploymentID(item) && item.labels["io.runwake.deployment.name"],
        managedDeploymentID(item) && item.labels["io.runwake.deployment.image"],
        item.kind,
        item.connection,
        item.namespace,
        composeProjectName(item),
        composeServiceName(item),
        dockerDormantState(item),
        ...(item.images || []),
        registry?.newer_tag,
        hasRegistryImageUpdate(registry) ? "image update" : "",
      ].join(" ").toLowerCase();
      if ((!needle || haystack.includes(needle))
        && filterIncludes(filters.connection, item.connection_id)
        && filterIncludes(filters.namespace, item.namespace)
        && (!filters.status || statusBucket(item) === filters.status)) {
        workloads[workloadLifecycleBucket(item)].push(item);
      }
    }
    return workloads.running.concat(workloads.dormant, workloads.other, workloads.terminal);
  }

  function dockerRuntimeState(item) {
    return String(item.docker?.state || item.state || "").split(" · ", 1)[0].trim().toLowerCase();
  }

  function dockerDormantState(item) {
    if (item.platform !== "docker") return "";
    const runtimeState = dockerRuntimeState(item);
    if (runtimeState === "paused") return "paused";
    const runtime = item.docker;
    if (runtimeState !== "exited" || !runtime || runtime.oom_killed || runtime.dead || runtime.state_error) return "";
    if (runtime.stop_reason === "runwake") return "stopped";
    const oneOff = String(item.labels?.["com.docker.compose.oneoff"] || "").toLowerCase();
    const normalExit = runtime.exit_code === 0 || runtime.exit_code === 143;
    if (!normalExit || oneOff === "true" || oneOff === "1") return "";
    const service = runtime.wake_manager === "routebell" || ["always", "unless-stopped"].includes(runtime.restart_policy);
    const project = composeProjectName(item);
    const managed = project && state.workloadRoutebell.get(item.connection_id)?.has(project);
    return service || managed ? "stopped" : "";
  }

  function workloadStateText(item, fallback = "Unknown") {
    const dormant = dockerDormantState(item);
    return dormant ? dormant.charAt(0).toUpperCase() + dormant.slice(1) : item.state || fallback;
  }

  function workloadLifecycleBucket(item) {
    if (item.platform === "docker") {
      const runtimeState = dockerRuntimeState(item);
      if (runtimeState === "running") return "running";
      if (dockerDormantState(item)) return "dormant";
      if (runtimeState === "exited" || runtimeState === "dead") return "terminal";
    } else if (item.kind === "Pod") {
      if (item.state === "Running") return "running";
      if (item.state === "Succeeded" || item.state === "Failed") return "terminal";
    }
    return "other";
  }

  function compareWorkloads(a, b) {
    return String(a.connection || "").localeCompare(String(b.connection || ""))
      || String(a.namespace || "").localeCompare(String(b.namespace || ""))
      || String(a.name || "").localeCompare(String(b.name || ""))
      || String(a.kind || "").localeCompare(String(b.kind || ""));
  }

  function updateNamespaceOptions() {
    const field = document.querySelector('[data-workload-filter="namespace"]');
    if (!field) return;
    const value = filterValues(state.filters.namespace);
    field.hidden = !value.length && !state.connections.some(connection => connection.kind !== "docker" && filterIncludes(state.filters.connection, connection.id));
    const namespaces = [...new Set([...value, ...state.workloads.filter(item => filterIncludes(state.filters.connection, item.connection_id)).map(item => item.namespace).filter(Boolean)])].sort();
    const options = [{ value: "", label: "All namespaces" }, ...namespaces.map(namespace => ({ value: namespace, label: namespace }))];
    const signature = workloadFilterSignature(options);
    if (field.dataset.options !== signature) {
      const menuOpen = !field.querySelector(".log-menu")?.hidden;
      const draftValues = menuOpen
        ? [...field.querySelectorAll(".log-menu-option.selected")].map(option => option.dataset.value).filter(Boolean)
        : value;
      field.dataset.options = signature;
      const container = field.querySelector("[data-log-menu-options]");
      if (container) container.innerHTML = workloadFilterOptions(options, draftValues, "namespace", true);
      const search = field.querySelector("[data-log-menu-search]");
      filterLogMenuOptions(field, search?.value || "");
      if (menuOpen) updateWorkloadFilterDraftSummary(field);
      else updateWorkloadFilterMenu("namespace", value);
      return;
    }
    updateWorkloadFilterMenu("namespace", value);
  }

  function workloadErrorNotice() {
    const failures = Object.entries(state.workloadErrors);
    if (!failures.length) return "";
    return `<div class="notice warning">${failures.length} connection${failures.length === 1 ? "" : "s"} could not be read. ${failures.map(([id, value]) => `${html(connectionName(id))}: ${html(value)}`).join(" · ")}</div>`;
  }

  function workloadInventoryStatus() {
    if (!state.workloadRefreshing) return "";
    const total = state.workloadStreamTotal;
    const refreshScope = filterValues(state.workloadRefreshScope);
    const progress = refreshScope.length
      ? refreshScope.length === 1 ? `Refreshing ${connectionName(refreshScope[0])}` : `Refreshing ${refreshScope.length} connections`
      : total ? `${state.workloadStreamCompleted}/${total} runtimes responded` : "Opening runtime streams";
    return `<div class="inventory-status streaming" role="status" aria-live="polite"><span class="inventory-signal" aria-hidden="true"></span><span>${html(progress)}</span><strong>${state.workloadDiscovered ? `${state.workloadDiscovered} discovered` : "Waiting for first workload"}</strong></div>`;
  }

  function loadWorkloadMetrics(renderID, connectionFilter = [], force = false) {
    if (workloadArea() !== "inventory") return;
    if (!state.connections.length) return;
    const connectionIDs = filterValues(connectionFilter);
    const workloadCount = connectionIDs.length
      ? state.workloads.filter(item => connectionIDs.includes(item.connection_id)).length
      : state.workloads.length;
    if (!force && workloadCount > WORKLOAD_AUTO_METRICS_LIMIT) {
      state.workloadMetricsDeferred = true;
      state.workloadMetricsLoading = false;
      updateWorkloadWindow(true);
      return;
    }
    state.workloadMetricsDeferred = false;
    state.workloadMetricsLoading = true;
    updateWorkloadWindow(true);
    loadMetrics(connectionIDs).then(() => {
      if (renderID !== state.workloadRenderID || state.route?.path !== "/workloads") return;
      state.workloadMetricsLoaded = true;
      refreshWorkloadMetrics();
    }).catch(error => {
      if (!(error instanceof AuthenticationRequired)) toast(`Metrics: ${error.message}`, "error");
    }).finally(() => {
      if (renderID !== state.workloadRenderID || state.route?.path !== "/workloads") return;
      state.workloadMetricsLoading = false;
      updateWorkloadWindow(true);
    });
  }

  function metricsAvailability() {
    const count = Object.keys(state.metricErrors).length;
    if (!count) return "";
    return `<details class="metrics-availability"><summary>Metrics unavailable on ${count} connection${count === 1 ? "" : "s"}</summary><div>${Object.entries(state.metricErrors).map(([id, value]) => `${html(connectionName(id))}: ${html(value)}`).join(" · ")}</div></details>`;
  }

  function workloadInventoryMetric(key, inactive) {
    return inactive ? { error: "Live metrics require a running container" } : state.metrics.get(key);
  }

  function refreshWorkloadMetrics() {
    document.querySelectorAll("[data-metric-key]").forEach(row => {
      const metric = workloadInventoryMetric(row.dataset.metricKey, row.dataset.workloadMetricInactive === "true");
      const cpu = row.querySelector("[data-metric-cell=cpu]");
      const memory = row.querySelector("[data-metric-cell=memory]");
      if (cpu) cpu.innerHTML = metricCPUCell(metric);
      if (memory) memory.innerHTML = metricMemoryCell(metric);
    });
    for (const group of state.workloadRunningGroups.values()) group.metrics = workloadGroupMetrics(group);
    document.querySelectorAll("[data-running-group]").forEach(row => {
      const group = state.workloadRunningGroups.get(row.dataset.runningGroup);
      if (!group) return;
      const cpu = row.querySelector(".workload-group-cpu");
      const memory = row.querySelector(".workload-group-memory");
      cpu.innerHTML = workloadGroupMetricCell(group, "cpu");
      memory.innerHTML = workloadGroupMetricCell(group, "memory");
    });
    const availability = document.getElementById("metrics-availability");
    if (availability) availability.innerHTML = metricsAvailability();
  }

  function workloadContent(items) {
    if (!state.connections.length) {
      return emptyState("No connections", "Add a Kubernetes cluster or Docker host to list workloads and stream live activity.", "Add connection", "add-connection");
    }
    if (state.workloadRefreshing && !state.workloads.length) {
      return `<div class="workload-discovery" role="status"><div class="discovery-track" aria-hidden="true"><span></span></div><strong>Discovering workloads</strong></div>`;
    }
    if (!state.workloads.length && Object.keys(state.workloadErrors).length) {
      return emptyState("No workload data", "Runwake could not read workloads from the configured connections. Review the errors above and test each connection.", "Open connections", "open-connections");
    }
    if (!items.length) {
      return `<div class="workload-empty-selection" id="workload-selection-bar">${workloadSelectionBar()}</div>${emptyState("No matching workloads", "Change the search or filters to see other workloads.", "Clear filters", "clear-filters")}`;
    }
    if (workloadDisplayMode(items) === "overview") return workloadOverviewContent(items);
    const initialEnd = Math.min(state.workloadRows.length, 24);
    return `<div class="workload-results">
      <div id="workload-table-scroll" class="table-wrap workload-table-scroll" tabindex="0" role="region" aria-label="Workload results">
        <table class="data-table workload-table" aria-rowcount="${workloadTableRowCount()}">
          <thead><tr aria-rowindex="1"><th class="workload-select-heading"><span class="sr-only">Select</span></th><th aria-label="Workload"><span class="workload-name-heading-full" aria-hidden="true">Workload</span><span class="workload-name-heading-compact" aria-hidden="true">Name</span></th><th id="inventory-state">State</th><th id="inventory-location">Image / scope</th><th>Route</th><th>Update</th><th>CPU</th><th>Memory</th><th><span class="sr-only">Actions</span></th></tr></thead>
          <tbody id="workload-main-rows">${workloadWindowRows(0, initialEnd, 0, state.workloadMainRowCount)}</tbody>
          <tbody id="workload-exited-header" class="workload-exited-header" ${state.workloadExitedItems.length ? "" : "hidden"}>
            <tr aria-rowindex="${state.workloadMainRowCount + 2}"><td colspan="9">
              <button type="button" id="workload-exited-toggle" class="workload-exited-toggle" data-action="toggle-exited-workloads" aria-expanded="${state.workloadExitedOpen}" aria-controls="workload-exited-rows">
                <span class="workload-exited-chevron" aria-hidden="true"></span>
                <span>Exited</span>
                <span id="workload-exited-count" class="workload-exited-count">${state.workloadExitedItems.length.toLocaleString()}</span>
                <span id="workload-exited-selection" class="workload-exited-selection"></span>
              </button>
            </td></tr>
          </tbody>
          <tbody id="workload-exited-rows" ${state.workloadExitedOpen && state.workloadExitedItems.length ? "" : "hidden"}>${workloadWindowRows(0, initialEnd, state.workloadMainRowCount, state.workloadRows.length)}</tbody>
        </table>
      </div>
      <div class="workload-results-bar">
        <strong id="workload-result-total">${html(workloadResultTotal(items.length))}</strong>
        <span class="workload-results-meta"><span id="workload-selection-bar">${workloadSelectionBar()}</span><span id="workload-result-actions">${workloadResultActions()}</span><span id="workload-result-range">${html(workloadResultRange(0, workloadItemOffset(initialEnd), state.workloadViewItems.length))}</span></span>
      </div>
    </div>`;
  }

  function workloadDisplayMode(items) {
    if (!items.length) return "empty";
    if (state.workloadBrowseMode === "list" || state.workloadUpdatesScope) return "list";
    if (state.filters.search || filterValues(state.filters.namespace).length) return "list";
    if (state.workloadRefreshing) return "overview";
    return items.length > WORKLOAD_OVERVIEW_THRESHOLD ? "overview" : "list";
  }

  function workloadOverviewContent(items) {
    const model = workloadOverviewModel(items);
    return `<section class="workload-overview" aria-label="Browse workloads by ${html(model.singular)}">
      <div class="workload-overview-bar">
        <span><strong>${model.groups.length.toLocaleString()} ${html(model.groups.length === 1 ? model.singular : model.plural)}</strong><small>${items.length.toLocaleString()} workloads</small></span>
        <span class="workload-overview-actions"><span id="workload-selection-bar">${workloadSelectionBar()}</span><button type="button" class="table-text-action" data-action="show-workload-list">Show workloads</button></span>
      </div>
      <div id="workload-overview-scroll" class="workload-overview-scroll" tabindex="0" role="region" aria-label="Workload groups">
        <div class="workload-overview-columns" aria-hidden="true"><span>${html(model.heading)}</span><span>Workloads</span><span>State</span><span></span></div>
        <ul class="workload-group-list">
          ${model.groups.map(workloadOverviewRow).join("")}
        </ul>
      </div>
    </section>`;
  }

  function workloadOverviewModel(items) {
    const connectionIDs = [...new Set(items.map(item => item.connection_id))];
    const byConnection = !filterValues(state.filters.connection).length && connectionIDs.length > 1;
    const groups = new Map();
    for (const item of items) {
      const docker = item.platform === "docker";
      const project = docker ? composeProjectName(item) : "";
      const scope = docker ? (project || "Standalone containers") : (item.namespace || "Cluster wide");
      const key = byConnection ? item.connection_id : `${item.connection_id}|${scope}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          label: byConnection ? item.connection : scope,
          detail: byConnection ? (docker ? "Docker" : "Kubernetes") : item.connection,
          connectionID: item.connection_id,
          namespace: byConnection || docker ? "" : item.namespace || "",
          search: byConnection || !docker || !project ? "" : project,
          level: byConnection ? "connection" : "scope",
          count: 0,
          running: 0,
          good: 0,
          warn: 0,
          bad: 0,
          other: 0,
          stopped: 0,
          paused: 0,
        };
        groups.set(key, group);
      }
      group.count += 1;
      group[statusBucket(item)] += 1;
      if (docker && dockerRuntimeState(item) === "running") group.running += 1;
      const dormant = dockerDormantState(item);
      if (dormant) group[dormant] += 1;
    }
    const onlyDocker = items.every(item => item.platform === "docker");
    const activeFirst = onlyDocker && !byConnection;
    const values = [...groups.values()].sort((a, b) =>
      (activeFirst ? Number(b.running > 0) - Number(a.running > 0) : 0) || a.label.localeCompare(b.label));
    if (byConnection) return { groups: values, singular: "connection", plural: "connections", heading: "Connection" };
    const onlyKubernetes = items.every(item => item.platform !== "docker");
    if (onlyDocker) return { groups: values, singular: "project", plural: "projects", heading: "Project" };
    if (onlyKubernetes) return { groups: values, singular: "namespace", plural: "namespaces", heading: "Namespace" };
    return { groups: values, singular: "group", plural: "groups", heading: "Group" };
  }

  function workloadOverviewRow(group) {
    const stateClass = group.bad ? "bad" : group.warn ? "warn" : group.good ? "good" : "other";
    const attention = group.bad
      ? `${group.bad.toLocaleString()} failed${group.warn ? ` · ${group.warn.toLocaleString()} attention` : ""}`
      : group.warn ? `${group.warn.toLocaleString()} ${group.warn === 1 ? "needs" : "need"} attention` : "";
    const dormant = workloadDormantCounts(group);
    const ready = group.good || !dormant.length ? `${group.good.toLocaleString()} ready` : "";
    const stateText = [attention || ready, ...dormant].filter(Boolean).join(" · ");
    const label = `Open ${group.label}, ${group.detail}, ${group.count} workloads, ${stateText}`;
    return `<li>
      <button type="button" class="workload-group-row" data-action="open-workload-group" data-level="${html(group.level)}" data-connection="${html(group.connectionID)}" data-namespace="${html(group.namespace)}" data-search="${html(group.search)}" aria-label="${html(label)}">
        <span class="workload-group-name"><strong>${html(group.label)}</strong><small>${html(group.detail)}</small></span>
        <span class="workload-group-count">${group.count.toLocaleString()}</span>
        <span class="workload-group-state ${stateClass}"><i aria-hidden="true"></i>${html(stateText)}</span>
        <span class="workload-group-arrow" aria-hidden="true">→</span>
      </button>
    </li>`;
  }

  function dockerConnection(connectionID) {
    return state.connections.find(item => item.id === connectionID && item.kind === "docker");
  }

  function canManageDockerConnection(connectionID) {
    const connection = dockerConnection(connectionID);
    return Boolean(connection && connection.mode === "direct" && connection.access_mode === "manage");
  }

  function dockerContainerLifecycleAction(item) {
    if (!/^[a-f0-9]{64}$/i.test(item.uid || "")) return "";
    const runtimeState = item.docker?.state || String(item.state || "").split(" · ")[0];
    if (runtimeState === "created" || runtimeState === "exited") return "start";
    if (runtimeState === "running" || runtimeState === "restarting") return "stop";
    return "";
  }

  function dockerWorkloadStateDetail(item) {
    const runtime = item.docker;
    if (!runtime) return "";
    const stopped = ["exited", "dead", "restarting"].includes(runtime.state);
    const detail = [];
    if (runtime.wake_manager === "routebell") detail.push("Wake managed by Routebell");
    if (runtime.state_error) detail.push("Docker reported an error");
    if (runtime.oom_killed) detail.push("OOM killed");
    if (stopped && Number.isInteger(runtime.exit_code)) detail.push(`Exit code ${runtime.exit_code}`);
    if (stopped && runtime.finished_at) detail.push(`Finished ${relativeTime(runtime.finished_at)}`);
    if (["running", "paused"].includes(runtime.state) && runtime.started_at) detail.push(`Started ${relativeTime(runtime.started_at)}`);
    return detail.join(" · ");
  }

  function managedDeploymentID(item) {
    return item.platform === "docker" && item.labels?.["io.runwake.placement"] ? item.labels["io.runwake.deployment"] || "" : "";
  }

  function workloadActionCell(item, request) {
    const logs = `<a class="workload-logs-link" href="#/activity?${html(activityQuery(request))}" aria-label="Open logs for ${html(item.name)}" title="Open logs for ${html(item.name)}">${workloadIcon("logs")}<span>Logs</span></a>`;
    const previewLabel = html(`Preview ${item.name}`);
    const preview = `<button type="button" class="workload-preview-trigger" data-action="open-workload-preview" aria-haspopup="dialog" aria-label="${previewLabel}" title="${previewLabel}">${workloadIcon("preview")}</button>`;
    const deploymentID = managedDeploymentID(item);
    if (deploymentID) {
      const query = new URLSearchParams({view:"deployments", app:deploymentID});
      return `<td class="workload-action-cell"><div class="workload-row-actions">${logs}${preview}<a class="workload-logs-link" href="#/workloads?${html(query.toString())}" title="Open deployment" aria-label="Open deployment for ${html(item.name)}">${workloadIcon("deployment")}</a></div></td>`;
    }
    const manageable = item.platform === "docker" && canManageDockerConnection(item.connection_id) && item.uid;
    const autoUpdateAction = workloadAutoUpdateRowAction(item);
    if (!manageable && !autoUpdateAction) {
      return `<td class="workload-action-cell"><div class="workload-row-actions">${logs}${preview}</div></td>`;
    }
    const menuID = `workload-actions-${item.connection_id}-${item.uid}`;
    const lifecycleAction = dockerContainerLifecycleAction(item);
    return `<td class="workload-action-cell"><div class="workload-row-actions">${logs}${preview}
      <div class="connection-action-menu workload-action-menu">
        <button type="button" class="connection-menu-trigger" data-action="toggle-connection-menu" title="Runtime actions" aria-label="Runtime actions for ${html(item.name)}" aria-haspopup="menu" aria-controls="${html(menuID)}" aria-expanded="false">
          <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="4" cy="10" r="1.4"></circle><circle cx="10" cy="10" r="1.4"></circle><circle cx="16" cy="10" r="1.4"></circle></svg>
        </button>
        <div id="${html(menuID)}" class="connection-menu" role="menu" aria-label="${html(item.name)} runtime actions" hidden>
          ${autoUpdateAction}
          ${manageable ? `${lifecycleAction ? `<button type="button" role="menuitem" data-action="${lifecycleAction}-docker-container" data-connection="${html(item.connection_id)}" data-container="${html(item.uid)}" data-name="${html(item.name)}">${lifecycleAction === "start" ? "Start" : "Stop"} container</button>` : ""}
          <button type="button" role="menuitem" data-action="restart-docker-container" data-connection="${html(item.connection_id)}" data-container="${html(item.uid)}" data-name="${html(item.name)}">Restart container</button>
          <div class="connection-menu-separator" role="separator"></div>
          <button type="button" class="danger" role="menuitem" data-action="delete-docker-container" data-connection="${html(item.connection_id)}" data-container="${html(item.uid)}" data-name="${html(item.name)}">Delete container</button>` : ""}
        </div>
      </div>
    </div></td>`;
  }

  function workloadDisplayName(item, project) {
    const appName = managedDeploymentID(item) && item.labels["io.runwake.deployment.name"];
    if (appName) return appName;
    if (!project) return item.name;
    const service = composeServiceName(item);
    // Keep custom names intact. Standard Compose names repeat the project in the scope line.
    for (const separator of ["-", "_"]) {
      const prefix = project + separator;
      if (!item.name.startsWith(prefix)) continue;
      const localName = item.name.slice(prefix.length);
      if (localName === service || (localName.startsWith(service + separator)
          && /^\d+$/.test(localName.slice(service.length + 1)))) return localName;
    }
    return item.name;
  }

  function workloadNameMarkup(name) {
    // Preserve the distinguishing suffix when a long identifier exceeds the column.
    if (name.length <= 44) return html(name);
    const tail = name.slice(-21);
    const boundary = tail.search(/[-_.]/);
    const split = boundary >= 0 ? name.length - tail.length + boundary : name.length - 12;
    return `<span class="workload-long-name"><span>${html(name.slice(0, split))}</span><span><bdi dir="ltr">${html(name.slice(split))}</bdi></span></span>`;
  }

  function workloadImageUpdate(item) {
    const evidence = item.docker?.image_update;
    return evidence?.source === "local_tag" ? evidence : null;
  }

  function workloadRouteLinks(item) {
    return item.platform === "docker" && String(item.kind).toLowerCase() === "container" && item.labels
      ? getContainerRouteLinks(item.labels) : [];
  }

  function workloadRouteLink(url, compact = false) {
    const { host, pathname } = new URL(url);
    const label = compact ? host + (pathname === "/" ? "" : pathname) : url;
    return `<a class="workload-route-link" href="${html(url)}" title="${html(url)}" target="_blank" rel="noopener noreferrer"><span>${html(label)}</span><span aria-hidden="true">↗</span></a>`;
  }

  function workloadRowRoutes(item, routes, overviewHref) {
    if (!routes.length) return "";
    const additional = routes.length - 1;
    const more = additional ? `<a class="workload-more-routes" href="${overviewHref}" aria-label="+${additional} more ${additional === 1 ? "route" : "routes"} for ${html(item.name)} in the overview" title="Show all routes in the overview">+${additional}</a>` : "";
    return `<div class="workload-row-routes">${workloadRouteLink(routes[0].url, true)}${more}</div>`;
  }

  function workloadUpdateContent(item, tag) {
    const registry = workloadRegistryImageResult(item);
    const status = workloadRegistryStatus(item, registry);
    const release = registry?.newer_tag;
    const local = workloadImageUpdate(item);
    const auto = workloadAutoUpdateMarker(item);
    const update = dockerImageUpdateButton(item, registry);
    const detail = [
      release ? `${tag} → ${release}` : "",
      status, registry?.detail,
      local ? "At discovery, this tag pointed to a different image on this Docker host" : "",
    ].filter(Boolean).join(" · ");
    // Show one finding alongside enrollment. The manual action opens the full comparison.
    const summary = release ? `↑ ${release}`
      : registry?.status === "update_available" ? "New build"
      : local ? (auto ? "Local change" : "Local tag differs")
      : registry?.status === "current" ? "Current"
      : registry ? "Unavailable" : status;
    const changed = release || local || registry?.status === "update_available";
    const finding = update || (summary ? `<span class="${changed ? "workload-image-update" : "workload-image-status"}" aria-hidden="true">${html(summary)}</span>` : "");
    if (!auto && !finding) return "—";
    return `<div class="workload-update-content" title="${html(detail)}">${auto}${auto && finding ? '<span aria-hidden="true">·</span>' : ""}${finding}<span class="sr-only">${html(detail)}</span></div>`;
  }

  function workloadRow(item, rowIndex = -1) {
    const docker = item.platform === "docker";
    const project = docker ? composeProjectName(item) : "";
    const request = { connection_id: item.connection_id, kind: item.kind, namespace: item.namespace || "", name: item.name, topology_project: project };
    const encoded = encodeURIComponent(JSON.stringify(request));
    const selectionKey = metricKey(item);
    const lifecycle = workloadLifecycleBucket(item);
    const inactiveMetric = docker && (lifecycle === "dormant" || lifecycle === "terminal");
    const metric = workloadInventoryMetric(selectionKey, inactiveMetric);
    const overviewHref = `#/activity?${html(activityQuery(request, { view: "overview" }))}`;
    const scope = [];
    const grouped = docker && (lifecycle === "running" || lifecycle === "dormant");
    if (project && !grouped) {
      const target = encodeURIComponent(JSON.stringify({ connection_id: item.connection_id, project }));
      scope.push(`<button type="button" class="workload-project-link" title="Open ${html(project)} topology" aria-label="Open ${html(project)} topology" data-topology="${target}">${html(project)}</button>`);
    } else if (!docker) {
      scope.push(html(item.kind || "Kubernetes"), html(item.namespace || "Cluster wide"));
    }
    if (item.connection) scope.push(html(item.connection));
    const image = workloadImageReference(item);
    const reference = (managedDeploymentID(item) && item.labels["io.runwake.deployment.image"]) || image.reference;
    const imageReference = grouped && reference ? `<div class="workload-image-reference" title="${html(reference)}"><bdi>${html(reference)}</bdi></div>` : "";
    const secondary = imageReference || `<div class="workload-scope">${scope.join(' <span aria-hidden="true">/</span> ')}</div>`;
    const routes = workloadRowRoutes(item, workloadRouteLinks(item), overviewHref);
    const runtime = item.docker;
    const evidence = [];
    if (runtime?.oom_killed) evidence.push("OOM killed");
    if (["exited", "dead", "restarting"].includes(runtime?.state) && Number.isInteger(runtime.exit_code)) evidence.push(`Exit code ${runtime.exit_code}`);
    const readiness = item.desired ? `${Number(item.ready || 0)}/${item.desired} ready` : "";
    if (!docker && readiness && !(item.state || "").includes(readiness)) evidence.push(readiness);
    if (item.restarts) evidence.push(`${item.restarts} restart${item.restarts === 1 ? "" : "s"}`);
    const stateText = workloadStateText(item);
    const health = docker && lifecycle === "running"
      ? String(runtime?.health || /^running · (healthy|unhealthy|starting)$/i.exec(stateText)?.[1] || "").toLowerCase() : "";
    const visibleState = health === "starting" ? "Health starting" : ["healthy", "unhealthy"].includes(health) ? health : stateText;
    const detail = evidence.join(" · ");
    const detailMarkup = detail ? `<span class="${docker ? "sr-only" : "workload-state-detail"}" title="${html(detail)}">${html(detail)}</span>` : "";
    const location = imageReference ? reference : [project && !grouped ? project : "", !docker ? item.kind : "", !docker ? item.namespace || "Cluster wide" : "", item.connection].filter(Boolean).join(" / ");
    const branch = grouped ? '<span class="workload-tree" aria-hidden="true"></span>' : !docker ? workloadIcon("cluster") : "";
    return `<tr class="clickable" ${grouped ? 'data-grouped=""' : ""} ${rowIndex >= 0 ? `aria-rowindex="${rowIndex + 2}"` : ""} data-workload="${encoded}" data-metric-key="${html(selectionKey)}"${inactiveMetric ? ' data-workload-metric-inactive="true"' : ""}>
      <td class="workload-select-cell">${branch}<label class="workload-select-control" title="Select ${html(item.name)}"><input type="checkbox" data-select-workload="${html(selectionKey)}" data-request="${encoded}" aria-label="Select ${html(item.name)}" ${state.selectedWorkloads.has(selectionKey) ? "checked" : ""}></label></td>
      <td class="workload-identity"><a class="workload-name" href="${overviewHref}" aria-label="Open overview for ${html(item.name)}" title="${html(item.name)}">${workloadNameMarkup(workloadDisplayName(item, project))}</a></td>
      <td class="workload-state"><span class="workload-state-label ${statusBucket(item)}" title="${html([stateText, dockerWorkloadStateDetail(item)].filter(Boolean).join(" · "))}">${html(visibleState.charAt(0).toUpperCase() + visibleState.slice(1))}</span>${docker ? detailMarkup : ""}</td>
      ${docker ? `<td class="workload-location" title="${html(location)}">${secondary}</td>
      <td class="workload-routes">${routes || "—"}</td>
      <td class="workload-updates">${workloadUpdateContent(item, image.tag)}</td>`
      : `<td class="workload-location" colspan="3" headers="inventory-location inventory-state" title="${html(location)}"><div class="workload-cluster-scope">${secondary}${detailMarkup}</div></td>`}
      <td data-metric-cell="cpu">${metricCPUCell(metric)}</td>
      <td data-metric-cell="memory">${metricMemoryCell(metric)}</td>
      ${workloadActionCell(item, request)}
    </tr>`;
  }

  function workloadRowHeight() {
    return WORKLOAD_ROW_HEIGHT;
  }

  function workloadItemOffset(row) {
    return state.workloadRows[row]?.itemIndex ?? state.workloadViewItems.length;
  }

  function workloadPixelOffset(row, rowHeight) {
    // Each preceding row is either a workload or a shorter disclosure header.
    const items = workloadItemOffset(row);
    const groupHeight = WORKLOAD_GROUP_HEIGHT;
    return items * rowHeight + (row - items) * groupHeight;
  }

  function workloadRowAtOffset(offset, rowHeight) {
    let low = 0;
    let high = state.workloadRows.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (workloadPixelOffset(middle, rowHeight) <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  function workloadHiddenSelection(items) {
    if (!state.selectedWorkloads.size) return "";
    const count = items.reduce((total, item) => total + Number(state.selectedWorkloads.has(metricKey(item))), 0);
    return count ? `${count.toLocaleString()} selected` : "";
  }

  function workloadRunningGroupKey(connectionID, project) {
    return JSON.stringify([connectionID, project]);
  }

  function workloadRoutebellPath(connectionID) {
    return `/api/v1/connections/${encodeURIComponent(connectionID)}/docker/routebell`;
  }

  function refreshWorkloadRoutebell(connectionIDs) {
    if (workloadArea() !== "inventory") return;
    loadWorkloadRoutebell(state.connections.filter(connection => filterIncludes(connectionIDs, connection.id)));
  }

  function loadWorkloadRoutebell(connections) {
    for (const connection of connections.filter(directDockerConnection)) {
      void loadWorkloadRoutebellConnection(connection.id);
    }
  }

  async function loadWorkloadRoutebellConnection(connectionID) {
    const request = Symbol();
    state.workloadRoutebellRequests.set(connectionID, request);
    let groups = [];
    try {
      const status = await api(workloadRoutebellPath(connectionID));
      groups = status?.groups || [];
    } catch (error) {
      if (error instanceof AuthenticationRequired) return;
    }
    if (state.workloadRoutebellRequests.get(connectionID) !== request) return;
    state.workloadRoutebellRequests.delete(connectionID);
    const prior = state.workloadRoutebell.get(connectionID);
    const projects = new Map();
    const seen = new Set();
    for (const status of groups) {
      if (seen.has(status.project)) projects.delete(status.project);
      else projects.set(status.project, status);
      seen.add(status.project);
    }
    for (const [project, status] of prior || []) {
      if (state.workloadWakeRequests.has(workloadRunningGroupKey(connectionID, project))) projects.set(project, status);
    }
    if (projects.size) state.workloadRoutebell.set(connectionID, projects);
    else state.workloadRoutebell.delete(connectionID);
    if (prior?.size || projects.size) updateWorkloadView();
  }

  function workloadRoutebellSleep(group) {
    const status = group.project && state.workloadRoutebell.get(group.connectionID)?.get(group.project);
    return status?.state === "asleep" ? status : null;
  }

  async function wakeWorkloadProject(key) {
    const group = state.workloadRunningGroups.get(key);
    const status = group && workloadRoutebellSleep(group);
    if (!status?.can_wake || !canManageDockerConnection(group.connectionID) || state.workloadWakeRequests.has(key)) return;
    const request = Symbol();
    state.workloadWakeRequests.set(key, request);
    state.workloadRoutebellRequests.delete(group.connectionID);
    updateWorkloadView();
    try {
      const next = await api(`${workloadRoutebellPath(group.connectionID)}/wake`, {
        method: "POST",
        body: JSON.stringify({ project: group.project, group: status.group }),
      });
      if (state.workloadWakeRequests.get(key) !== request) return;
      state.workloadRoutebellRequests.delete(group.connectionID);
      const current = state.workloadRoutebell.get(group.connectionID) || new Map();
      if (next?.state) current.set(group.project, next);
      else current.delete(group.project);
      if (current.size) state.workloadRoutebell.set(group.connectionID, current);
      else state.workloadRoutebell.delete(group.connectionID);
      toast(next?.state === "awake" ? `${group.project} is awake.` : `Wake requested for ${group.project}.`);
      if (state.route?.path === "/workloads" && workloadArea() === "inventory") {
        refreshWorkloads([group.connectionID], { afterMutation: true });
      } else {
        state.workloadPendingConnections.add(group.connectionID);
      }
    } catch (error) {
      if (error instanceof AuthenticationRequired || state.workloadWakeRequests.get(key) !== request) return;
      toast(`Could not wake ${group.project}. ${error.message}`, "error");
      void loadWorkloadRoutebellConnection(group.connectionID);
    } finally {
      if (state.workloadWakeRequests.get(key) === request) {
        state.workloadWakeRequests.delete(key);
        updateWorkloadView();
      }
    }
  }

  function workloadAsleepEvidence(status) {
    const sleptAt = status.slept_at;
    const hasTime = sleptAt && Number.isFinite(Date.parse(sleptAt));
    const evidence = hasTime ? `Last confirmed Routebell sleep at ${formatTime(sleptAt, true)}` : "Routebell reports this project is asleep";
    return `<span class="workload-asleep" title="${html(evidence)}">
      <span>Asleep</span>${hasTime ? `<span aria-hidden="true">·</span><time datetime="${html(sleptAt)}" aria-label="${html(evidence)}">last sleep ${html(relativeTime(sleptAt))}</time>` : ""}</span>`;
  }

  function workloadDormantCounts({ stopped, paused }) {
    return [[stopped, "stopped"], [paused, "paused"]]
      .filter(([count]) => count > 0)
      .map(([count, label]) => `${count.toLocaleString()} ${label}`);
  }

  function workloadGroupHealth({ issues }) {
    return ["bad", "warn"].map(bucket => {
      const { count, names } = issues[bucket];
      if (!count) return "";
      const label = `${count.toLocaleString()} ${bucket === "bad" ? "failed" : count === 1 ? "warning" : "warnings"}`;
      const remaining = count - names.length;
      const evidence = html(`${label} · ${names.join(", ")}${remaining ? ` and ${remaining.toLocaleString()} more` : ""}`);
      return `<span class="workload-group-health ${bucket}" title="${evidence}"><span aria-hidden="true">${label}</span><span class="sr-only">${evidence}</span></span>`;
    }).join(" ");
  }

  function workloadRunningHeader(group, index) {
    const open = !state.workloadCollapsedGroups.has(group.key);
    const title = group.project || "Standalone containers";
    const running = group.running;
    const totalRunning = group.metricKeys.length;
    const count = running < totalRunning ? `${running.toLocaleString()} of ${totalRunning.toLocaleString()}` : running.toLocaleString();
    const dormantCounts = workloadDormantCounts(group);
    const counts = [running ? `${count} running` : "", ...dormantCounts].filter(Boolean).join(" · ");
    const routebell = workloadRoutebellSleep(group);
    const waking = routebell && state.workloadWakeRequests.has(group.key);
    const canWake = routebell?.can_wake && canManageDockerConnection(group.connectionID);
    const health = open ? "" : workloadGroupHealth(group);
    const failures = open ? 0 : group.issues.bad.count;
    const warnings = open ? 0 : group.issues.warn.count;
    const updates = group.updates ? `${group.updates.toLocaleString()} ${group.updates === 1 ? "update" : "updates"}` : "";
    const status = running ? `${running.toLocaleString()} running`
      : dormantCounts.length > 1 ? `${(group.stopped + group.paused).toLocaleString()} inactive` : dormantCounts[0];
    const compactLabel = failures && warnings ? `${(failures + warnings).toLocaleString()} issues`
      : failures ? `${failures.toLocaleString()} failed`
      : warnings ? `${warnings.toLocaleString()} ${warnings === 1 ? "warning" : "warnings"}`
      : routebell ? "" : updates || status;
    const compact = compactLabel ? `<span class="workload-group-compact ${failures ? "bad" : warnings ? "warn" : ""}" aria-hidden="true">${compactLabel}</span>` : "";
    const connection = `<span class="workload-running-connection" title="${html(group.connection)}">${workloadIcon("node")}<span>${html(group.connection)}</span></span>`;
    const details = `<span class="workload-exited-count" title="${counts}">${counts}</span>
      ${updates ? `<span class="workload-image-update" title="Running containers with a new build or a newer published tag">${updates}</span>` : ""}
      <span class="workload-exited-selection">${open ? "" : workloadHiddenSelection(group.items)}</span>`;
    const disclosure = `<button type="button" class="workload-exited-toggle workload-running-toggle" data-action="toggle-running-workloads" data-group="${html(group.key)}" aria-expanded="${open}">
      <span class="workload-exited-chevron" aria-hidden="true"></span>
      ${workloadIcon("layers")}
      <span class="workload-running-identity"><span class="workload-running-name" title="${html(title)}">${html(title)}</span>
        ${compact} ${routebell ? workloadAsleepEvidence(routebell) : `<span class="workload-running-detail">${health} ${details} ${connection}</span>`}</span>
    </button>`;
    return `<tr class="workload-running-header" data-running-group="${html(group.key)}" aria-rowindex="${index + 2}">
    <td colspan="6" class="workload-running-summary">
      ${routebell ? `<div class="workload-sleep-summary">
        ${disclosure}
        ${canWake ? `<button type="button" class="workload-wake-project" data-action="wake-workload-project" data-group="${html(group.key)}" aria-label="${html(waking ? `Waking ${title}` : `Wake project ${title}`)}" aria-disabled="${Boolean(waking)}">${waking ? "Waking…" : '<span class="workload-wake-label">Wake project</span><span class="workload-wake-compact">Wake</span>'}</button>` : ""}
        <span class="workload-sleep-details">${health} ${connection} ${details}</span>
      </div>` : disclosure}
    </td>
    <td class="workload-group-cpu">${workloadGroupMetricCell(group, "cpu")}</td>
    <td class="workload-group-memory">${workloadGroupMetricCell(group, "memory")}</td>
    <td class="workload-running-actions">${group.project ? `<a class="workload-group-topology" href="#/topology?${html(new URLSearchParams({connection_id: group.connectionID, project: group.project}).toString())}" title="Open ${html(group.project)} topology" aria-label="Open ${html(group.project)} topology">${workloadIcon("topology")}</a>` : ""}</td></tr>`;
  }

  function workloadWindowRows(start, end, groupStart, groupEnd) {
    const rowHeight = workloadRowHeight();
    start = Math.max(groupStart, Math.min(start, groupEnd));
    end = Math.max(start, Math.min(end, groupEnd));
    const height = row => workloadPixelOffset(row, rowHeight);
    const rows = [];
    if (start > groupStart) rows.push(workloadSpacerRow(height(start) - height(groupStart)));
    for (let index = start; index < end; index += 1) {
      const { group, itemIndex } = state.workloadRows[index];
      const rowIndex = index + Number(index >= state.workloadMainRowCount);
      rows.push(group ? workloadRunningHeader(group, rowIndex) : workloadRow(state.workloadViewItems[itemIndex], rowIndex));
    }
    if (end < groupEnd) rows.push(workloadSpacerRow(height(groupEnd) - height(end)));
    return rows.join("");
  }

  function workloadTableRowCount() {
    return 1 + state.workloadRows.length + Number(state.workloadExitedItems.length > 0);
  }

  function updateWorkloadGroupSelection() {
    const target = document.getElementById("workload-exited-selection");
    if (!target) return;
    target.textContent = state.workloadExitedOpen ? "" : workloadHiddenSelection(state.workloadExitedItems);
    const main = document.getElementById("workload-main-rows");
    for (const toggle of main.querySelectorAll('.workload-running-toggle[aria-expanded="false"]')) {
      const group = state.workloadRunningGroups.get(toggle.dataset.group);
      if (group) toggle.closest("td").querySelector(".workload-exited-selection").textContent = workloadHiddenSelection(group.items);
    }
  }

  function toggleRunningWorkloads(button) {
    const key = button.dataset.group;
    if (!state.workloadRunningGroups.has(key)) return;
    if (!state.workloadCollapsedGroups.delete(key)) state.workloadCollapsedGroups.add(key);
    button.focus({ preventScroll: true });
    setWorkloadViewItems(workloadImageUpdateView(filteredWorkloads()));
    updateWorkloadWindow(true);
    if (state.selectedWorkloads.size) updateWorkloadSelectionBar();
  }

  function toggleExitedWorkloads(button) {
    state.workloadExitedOpen = !state.workloadExitedOpen;
    button.focus({ preventScroll: true });
    setWorkloadViewItems(workloadImageUpdateView(filteredWorkloads()));
    updateWorkloadWindow(true);
    if (state.selectedWorkloads.size) updateWorkloadSelectionBar();
    if (!state.workloadExitedOpen || !state.workloadExitedItems.length) return;
    const viewport = document.getElementById("workload-table-scroll");
    const table = viewport.querySelector(".workload-table");
    const rowHeight = workloadRowHeight();
    const mainHeight = workloadPixelOffset(state.workloadMainRowCount, rowHeight);
    const firstExitedBottom = table.tHead.offsetHeight + mainHeight + button.offsetHeight + rowHeight;
    if (firstExitedBottom > viewport.scrollTop + viewport.clientHeight) {
      viewport.scrollTop = mainHeight;
      state.workloadWindowScrollTop = viewport.scrollTop;
      updateWorkloadWindow();
    }
  }

  function workloadSpacerRow(height) {
    return `<tr class="workload-virtual-spacer" aria-hidden="true"><td colspan="9" style="height:${height}px"></td></tr>`;
  }

  function workloadResultTotal(count) {
    if (state.workloadUpdatesScope) return `${count.toLocaleString()} ${count === 1 ? "workload" : "workloads"} with updates`;
    const filters = state.filters;
    const filtered = Boolean(filters.search || filterValues(filters.connection).length || filterValues(filters.namespace).length || filters.status);
    return `${count.toLocaleString()} ${filtered ? (count === 1 ? "match" : "matches") : (count === 1 ? "workload" : "workloads")}`;
  }

  function workloadResultState() {
    const selected = state.filters.status;
    const counts = state.workloadStateCounts;
    const known = counts.stopped + counts.paused + counts.exited === counts.other;
    const inactive = known ? ["stopped", "paused", "exited"].filter(state => counts[state]) : [];
    const inactiveLabel = inactive.length > 1 ? "inactive" : inactive[0];
    const labels = { good: "ready", warn: counts.warn === 1 ? "needs attention" : "need attention", bad: "failed", other: inactiveLabel || "other" };
    return Object.entries(labels).filter(([bucket]) => selected ? selected === bucket : counts[bucket])
      .map(([bucket, label]) => {
        const breakdown = bucket === "other" && inactive.length > 1
          ? inactive.map(state => `${counts[state].toLocaleString()} ${state}`).join(" · ") : "";
        const action = selected ? "Clear state filter" : "Show matching workloads";
        const title = breakdown ? `${action} · ${breakdown}` : action;
        return `<button type="button" class="workload-state-filter ${bucket}" data-action="filter-workload-state" data-state="${selected ? "" : bucket}" title="${title}"><strong>${counts[bucket].toLocaleString()}</strong> ${label}${breakdown ? `<span class="sr-only">${breakdown}</span>` : ""}${selected ? '<span aria-hidden="true">×</span><span class="sr-only">Clear state filter</span>' : ""}</button>`;
      }).join("");
  }

  function workloadResultRange(start, end, total) {
    if (start === end || (start === 0 && end === total)) return "";
    return `Showing ${(start + 1).toLocaleString()}–${end.toLocaleString()}`;
  }

  function workloadMetricsAction() {
    if (state.workloadMetricsLoading) return `<button type="button" class="table-text-action" disabled>Loading metrics…</button>`;
    if (!state.workloadMetricsDeferred) return "";
    const label = state.workloadMetricsLoaded ? "Refresh metrics" : "Load metrics";
    return `<button type="button" class="table-text-action" data-action="load-workload-metrics" title="Load CPU and memory for the current inventory">${label}</button>`;
  }

  function workloadResultActions() {
    return `${workloadOverviewReturnAction()}${workloadMetricsAction()}`;
  }

  function workloadOverviewReturnAction() {
    const filters = state.filters;
    const baseItems = state.workloads.filter(item => {
      return filterIncludes(filters.connection, item.connection_id)
        && (!filters.status || statusBucket(item) === filters.status);
    });
    if (baseItems.length <= WORKLOAD_OVERVIEW_THRESHOLD) return "";
    const model = workloadOverviewModel(baseItems);
    const label = `Browse ${model.plural}`;
    return `<button type="button" class="table-text-action" data-action="show-workload-overview">${label}</button>`;
  }

  function bindWorkloadViewport() {
    const viewport = document.getElementById("workload-table-scroll");
    if (!viewport || viewport.dataset.bound === "true") return;
    viewport.dataset.bound = "true";
    viewport.scrollTop = state.workloadWindowScrollTop;
    viewport.addEventListener("scroll", () => {
      const menu = viewport.querySelector(".workload-action-menu .connection-menu:not([hidden])");
      if (menu) {
        const trigger = menu.parentElement.getBoundingClientRect();
        const bounds = viewport.getBoundingClientRect();
        const headerBottom = viewport.querySelector("thead").getBoundingClientRect().bottom;
        if (trigger.bottom <= headerBottom || trigger.top >= bounds.bottom || trigger.right <= bounds.left || trigger.left >= bounds.right) {
          closeConnectionMenus();
        } else {
          positionConnectionActionMenu(menu);
        }
      }
      state.workloadWindowScrollTop = viewport.scrollTop;
      state.workloadScrollActive = true;
      if (state.workloadScrollIdleTimer) clearTimeout(state.workloadScrollIdleTimer);
      state.workloadScrollIdleTimer = setTimeout(() => {
        state.workloadScrollIdleTimer = 0;
        state.workloadScrollActive = false;
        flushPendingWorkloadView();
      }, 140);
      if (state.workloadWindowFrame) return;
      state.workloadWindowFrame = requestAnimationFrame(() => {
        state.workloadWindowFrame = 0;
        updateWorkloadWindow();
      });
    }, { passive: true });
    updateWorkloadWindow(true);
  }

  function updateWorkloadWindow(force = false) {
    if (workloadActionMenuOpen()) {
      state.workloadViewPending = true;
      return;
    }
    const viewport = document.getElementById("workload-table-scroll");
    const table = viewport?.querySelector(".workload-table");
    if (!table) return;
    const body = document.getElementById("workload-main-rows");
    const exitedBody = document.getElementById("workload-exited-rows");
    const exitedHeader = document.getElementById("workload-exited-header");
    const exitedToggle = document.getElementById("workload-exited-toggle");
    const exitedCount = state.workloadExitedItems.length;
    const modelChanged = body.dataset.windowVersion !== String(state.workloadViewVersion);
    if (modelChanged) {
      if (!exitedCount && document.activeElement === exitedToggle) viewport.focus({ preventScroll: true });
      exitedHeader.hidden = !exitedCount;
      exitedBody.hidden = !exitedCount || !state.workloadExitedOpen;
      exitedHeader.rows[0].setAttribute("aria-rowindex", String(state.workloadMainRowCount + 2));
      exitedToggle.setAttribute("aria-expanded", String(state.workloadExitedOpen));
      const exitedCountLabel = document.getElementById("workload-exited-count");
      const countLabel = exitedCount.toLocaleString();
      if (exitedCountLabel.textContent !== countLabel) exitedCountLabel.textContent = countLabel;
      document.getElementById("workload-exited-selection").textContent = state.workloadExitedOpen ? "" : workloadHiddenSelection(state.workloadExitedItems);
    }
    const rowHeight = workloadRowHeight();
    const rowCount = state.workloadRows.length;
    const mainHeight = workloadPixelOffset(state.workloadMainRowCount, rowHeight);
    const dividerHeight = exitedHeader.offsetHeight;
    const rowOffset = position => position - Math.min(dividerHeight, Math.max(0, position - mainHeight));
    const viewportHeight = Math.max(rowHeight, viewport.clientHeight - table.tHead.offsetHeight);
    const firstVisible = workloadRowAtOffset(rowOffset(viewport.scrollTop), rowHeight);
    const visibleEnd = Math.min(rowCount, workloadRowAtOffset(rowOffset(viewport.scrollTop + viewportHeight - 1), rowHeight) + 1);
    const range = document.getElementById("workload-result-range");
    if (range) range.textContent = workloadResultRange(workloadItemOffset(firstVisible), workloadItemOffset(visibleEnd), state.workloadViewItems.length);
    const currentStart = Number(body.dataset.windowStart);
    const currentEnd = Number(body.dataset.windowEnd);
    if (!force && !modelChanged && body.dataset.rowHeight === String(rowHeight)
        && firstVisible >= currentStart && visibleEnd <= currentEnd) return;
    const start = Math.max(0, firstVisible - WORKLOAD_OVERSCAN);
    const end = Math.min(rowCount, visibleEnd + WORKLOAD_OVERSCAN);
    const signature = `${state.workloadViewVersion}:${start}:${end}:${rowHeight}`;
    if (!force && body.dataset.window === signature) return;
    body.dataset.window = signature;
    body.dataset.windowStart = String(start);
    body.dataset.windowEnd = String(end);
    body.dataset.windowVersion = String(state.workloadViewVersion);
    body.dataset.rowHeight = String(rowHeight);
    const focused = document.activeElement;
    const focusedRow = table.contains(focused) && focused.closest("[data-metric-key]");
    const controls = "input, a, button";
    const controlIndex = focusedRow ? [...focusedRow.querySelectorAll(controls)].indexOf(focused) : -1;
    body.innerHTML = workloadWindowRows(start, end, 0, state.workloadMainRowCount);
    exitedBody.innerHTML = workloadWindowRows(start, end, state.workloadMainRowCount, rowCount);
    if (focused?.matches(".workload-running-toggle, .workload-group-topology, .workload-wake-project")) {
      const previous = focused.closest("[data-running-group]");
      const groupRow = [...body.querySelectorAll("[data-running-group]")].find(row => row.dataset.runningGroup === previous.dataset.runningGroup);
      const selector = focused.matches("a") ? ".workload-group-topology" : `[data-action="${focused.dataset.action}"]`;
      const groupControl = groupRow?.querySelector(selector);
      (groupControl || groupRow?.querySelector(".workload-running-toggle") || viewport).focus({ preventScroll: true });
    } else if (controlIndex >= 0) {
      const replacement = [...table.querySelectorAll("[data-metric-key]")].find(row => row.dataset.metricKey === focusedRow.dataset.metricKey);
      const actionControl = focused.closest(".workload-row-actions, .workload-updates") && (focused.dataset.action || focused.href);
      let next;
      if (actionControl) {
        next = [...(replacement?.querySelectorAll(".workload-row-actions :is(button, a), .workload-update-button") || [])].find(control => !control.disabled && (control.dataset.action || control.href) === actionControl);
      } else if (focused.closest(".workload-identity")) {
        next = [...(replacement?.querySelectorAll(".workload-identity :is(a, button)") || [])].find(control =>
          control.className === focused.className && (!control.matches("a") || control.href === focused.href));
      } else {
        next = replacement?.querySelectorAll(controls)[controlIndex];
      }
      (next || replacement?.querySelector(".workload-name") || viewport).focus({ preventScroll: true });
    }
    table.setAttribute("aria-rowcount", String(workloadTableRowCount()));
    const total = document.getElementById("workload-result-total");
    const actions = document.getElementById("workload-result-actions");
    if (total) total.textContent = workloadResultTotal(state.workloadMainCount + exitedCount);
    if (actions) actions.innerHTML = workloadResultActions();
  }
  const WORKLOAD_IMAGE_CHECK_CONCURRENCY = 2;
  const WORKLOAD_IMAGE_SCHEDULE_POLL_MS = 30000;
  const WORKLOAD_IMAGE_SCHEDULE_REVALIDATE_MS = 10 * 60 * 1000;
  const WORKLOAD_IMAGE_SCHEDULE_CONCURRENCY = 4;
  const workloadImageSchedules = new Map();
  let workloadImageSchedulePolling = null;

  function directDockerConnection(connection) {
    return connection.kind === "docker" && connection.mode === "direct";
  }

  function workloadImageCheckIdentity(item) {
    if (item.platform !== "docker" || workloadLifecycleBucket(item) !== "running") return null;
    const reference = item.images?.[0] || "";
    const imageID = item.docker?.image_id || "";
    const manifestID = item.docker?.image_manifest_id || "";
    return {
      reference, imageID, manifestID,
      key: JSON.stringify([item.connection_id, reference, imageID, manifestID, reference && imageID ? "" : item.uid]),
      uid: item.uid,
    };
  }

  function workloadRegistryImageResult(item) {
    const identity = workloadImageCheckIdentity(item);
    if (!identity) return null;
    const entry = state.workloadImageCheckResults?.get(identity.key);
    const manual = entry?.uids.has(identity.uid) ? entry.result : null;
    const results = workloadImageSchedules.get(item.connection_id)?.status?.results;
    const scheduled = results && Object.hasOwn(results, identity.uid) && results[identity.uid];
    if (!identity.imageID || scheduled?.source !== "registry" || scheduled.reference !== identity.reference
      || scheduled.observed_image_id !== identity.imageID) return manual;
    if (!manual || !manual.checked_at || Date.parse(scheduled.checked_at) > Date.parse(manual.checked_at)) return scheduled;
    return manual;
  }

  function hasRegistryImageUpdate(result) {
    return Boolean(result?.newer_tag || result?.status === "update_available");
  }

  function workloadImageReference(item) {
    const reference = item.images?.[0] || "";
    if (!reference || /[@<>]/.test(reference) || /^(?:sha256:|[a-f0-9]{1,64}$)/i.test(reference)) return { reference, tag: "" };
    const name = reference.slice(reference.lastIndexOf("/") + 1);
    const delimiter = name.lastIndexOf(":");
    return delimiter < 0 ? { reference: reference + ":latest", tag: "latest" }
      : { reference, tag: name.slice(delimiter + 1) };
  }

  function workloadRegistryStatus(item, result) {
    if (result?.status === "current") return "Tag current";
    if (result?.status === "update_available") return "New build";
    if (result) return "Check unavailable";
    if (item.platform === "docker" && workloadLifecycleBucket(item) === "running"
      && /^[a-f0-9]{64}$/i.test(item.uid || "")
      && state.connections.some(connection => connection.id === item.connection_id && directDockerConnection(connection))) return "Not checked";
    return "";
  }

  function pruneWorkloadImageCheckResults() {
    pruneRejectedDockerImageUpdates();
    const results = state.workloadImageCheckResults;
    if (!results?.size) return;
    const direct = new Set(state.connections
      .filter(directDockerConnection)
      .map(connection => connection.id));
    const observed = new Map();
    for (const item of state.workloads) {
      if (!direct.has(item.connection_id)) continue;
      const identity = workloadImageCheckIdentity(item);
      const entry = identity && results.get(identity.key);
      if (!entry?.uids.has(identity.uid)) continue;
      if (!observed.has(identity.key)) observed.set(identity.key, new Set());
      observed.get(identity.key).add(identity.uid);
    }
    for (const [key, entry] of results) {
      const uids = observed.get(key);
      if (uids) entry.uids = uids;
      else results.delete(key);
    }
  }

  function workloadImageCheckFilterKey() {
    const { search, connection, namespace, status } = state.filters;
    return JSON.stringify([search, connection, namespace, status, state.watchtowerConnectionID]);
  }

  function workloadImageCheckScope(items) {
    const docker = state.connections.filter(connection => connection.kind === "docker"
      && filterIncludes(state.filters.connection, connection.id)
      && (!state.watchtowerConnectionID || connection.id === state.watchtowerConnectionID));
    const direct = new Map(docker.filter(directDockerConnection).map(connection => [connection.id, connection]));
    const groups = new Map();
    let connection;
    for (const item of items) {
      const candidate = direct.get(item.connection_id);
      if (!candidate || !/^[a-f0-9]{64}$/i.test(item.uid || "")) continue;
      const identity = workloadImageCheckIdentity(item);
      if (!identity) continue;
      if (connection && candidate !== connection) {
        return { visible: true, reason: "Filter to one Direct Docker connection to check images." };
      }
      connection = candidate;
      if (!groups.has(identity.key)) groups.set(identity.key, { ...identity, uids: new Set() });
      groups.get(identity.key).uids.add(identity.uid);
    }
    if (!connection) {
      return { visible: docker.length > 0, reason: direct.size
        ? "No running Docker containers match these filters."
        : "Image checks require a Direct Docker connection." };
    }
    return {
      visible: true, connection, groups: [...groups.values()],
      filters: workloadImageCheckFilterKey(),
    };
  }

  function workloadImageCheckSummary(check) {
    const imageLabel = check.groups.length === 1 ? "image" : "images";
    if (check === state.workloadImageCheck) {
      if (check.retryAt > Date.now()) return "Image checks are busy. Waiting to retry…";
      return `Checking ${check.groups.length} ${imageLabel} on ${check.connection.name} · ${check.checked} checked…`;
    }
    return [
      `Checked ${check.checked} of ${check.groups.length} ${imageLabel} on ${check.connection.name}`,
      check.available ? `${check.available} with updates` : "",
      check.unavailable ? `${check.unavailable} unavailable` : "",
      check.endReason,
    ].filter(Boolean).join(" · ");
  }

  function sameWorkloadImageCheckScope(previous, current) {
    return Boolean(previous && current.connection && previous.filters === current.filters
      && previous.connection.id === current.connection.id && previous.groups.length === current.groups.length
      && previous.groups.every((group, index) => {
        const candidate = current.groups[index];
        return group.key === candidate.key && group.uids.size === candidate.uids.size
          && [...group.uids].every(uid => candidate.uids.has(uid));
      }));
  }

  function idleWorkloadImageCheckStatus(scope, summary) {
    return sameWorkloadImageCheckScope(summary, scope) ? workloadImageCheckSummary(summary) : "";
  }

  function workloadImageUpdateView(items) {
    if (!state.workloadUpdatesScope) return items;
    if (state.workloadUpdatesScope !== workloadImageCheckFilterKey()) {
      state.workloadUpdatesScope = "";
      return items;
    }
    return items.filter(item => hasRegistryImageUpdate(workloadRegistryImageResult(item)));
  }

  function updateWorkloadImageCheckControls(items) {
    const panel = document.getElementById("workload-image-check");
    if (!panel) return;
    cancelWorkloadImageCheckOnFilterChange();
    const active = state.workloadImageCheck;
    const matches = active ? [] : items || filteredWorkloads();
    const scope = active ? null : workloadImageCheckScope(matches);
    const status = active ? workloadImageCheckSummary(active)
      : idleWorkloadImageCheckStatus(scope, state.workloadImageCheckSummary);
    const menu = document.getElementById("workload-more-options");
    if (menu) menu.hidden = !active && !scope.visible;
    const reason = document.getElementById("workload-image-check-reason");
    if (reason) reason.textContent = !active && scope.reason ? scope.reason : "";
    const button = document.getElementById("check-workload-images");
    button.hidden = !active && !scope.visible;
    button.disabled = !active && !scope.connection;
    const buttonText = active ? "Cancel check" : "Check images";
    if (button.textContent !== buttonText) button.textContent = buttonText;
    const updateFilter = document.getElementById("workload-image-update-filter");
    const showingUpdates = state.workloadUpdatesScope === workloadImageCheckFilterKey();
    const updateCount = active ? 0 : matches.filter(item => hasRegistryImageUpdate(workloadRegistryImageResult(item))).length;
    updateFilter.hidden = !showingUpdates && !updateCount;
    panel.hidden = !status;
    updateFilter.setAttribute("aria-pressed", String(showingUpdates));
    const filterText = `Updates available (${updateCount.toLocaleString()})`;
    if (updateFilter.textContent !== filterText) updateFilter.textContent = filterText;
    const message = document.getElementById("workload-image-check-status");
    if (message.textContent !== status) message.textContent = status;
    updateWorkloadImageScheduleControls();
  }

  function stopWorkloadImageCheck(reason = "Check canceled") {
    const check = state.workloadImageCheck;
    if (!check) return;
    state.workloadImageCheck = null;
    check.controller.abort();
    state.workloadImageCheckSummary = { ...check, endReason: reason };
  }

  function cancelWorkloadImageCheckOnFilterChange() {
    const check = state.workloadImageCheck;
    if (!check || check.filters === workloadImageCheckFilterKey()) return;
    stopWorkloadImageCheck("Check canceled after filters changed");
    toast("Image check canceled after the workload filters changed.");
  }

  function clearWorkloadImageChecks() {
    stopWorkloadImageCheck();
    stopWorkloadImageSchedulePolling();
    workloadImageSchedules.clear();
    stopWorkloadAutoUpdatePolling();
    workloadAutoUpdates.clear();
    state.workloadImageCheckResults.clear();
    state.workloadUpdatesScope = "";
    state.workloadImageCheckSummary = null;
  }

  function workloadImageScheduleTime(value) {
    return `<time datetime="${html(value)}">${html(formatTime(value, true))}</time>`;
  }

  function workloadImageScheduleRow(connection) {
    const entry = workloadImageSchedules.get(connection.id);
    const status = entry?.status;
    const action = status?.enabled ? "Turn off" : "Turn on";
    const stateLabel = status?.enabled ? (status.running ? "Checking now…" : "On") : "Off";
    const last = status?.last_checked_at ? workloadImageScheduleTime(status.last_checked_at)
      : status?.enabled && !status.running ? "Waiting for first check" : "—";
    const next = status?.enabled && status.next_check_at ? workloadImageScheduleTime(status.next_check_at) : "—";
    return `<h3 class="fleet-schedule-heading">Hourly image checks</h3>
      <div class="fleet-table-scroll" role="region" aria-label="Hourly image checks" tabindex="0">
        <table class="data-table fleet-table schedule-table" aria-label="Hourly image checks">
          <thead><tr><th scope="col">Status</th><th scope="col">Last check</th><th scope="col">Next check</th><th scope="col">Actions</th></tr></thead>
          <tbody><tr><td role="status">${status ? stateLabel : entry?.loadError ? "Status unavailable" : "Loading…"}</td>
            <td>${last}</td><td>${next}</td><td>${status ? `<button type="button" class="table-text-action" data-action="toggle-workload-image-schedule" data-connection="${html(connection.id)}" aria-label="${action} hourly image checks for ${html(connection.name)}" aria-disabled="${Boolean(entry.writing)}">${entry.writing ? "Saving…" : action}</button>` : "—"}</td></tr></tbody>
        </table>
      </div>
      ${status?.error ? `<p class="workload-image-schedule-error" role="status">${html(status.error)}</p>` : ""}
      ${entry?.loadError ? '<p class="workload-image-schedule-error" role="status">Could not load hourly checks. Retrying automatically.</p>' : ""}
      ${entry?.saveError ? '<p class="workload-image-schedule-error" role="status">Could not save hourly checks. Try again.</p>' : ""}`;

  }

  function updateWorkloadImageScheduleControls() {
    const rows = document.getElementById("workload-image-schedule-rows");
    if (!rows) return;
    const connection = dockerConnection(rows.dataset.connection);
    if (!connection) return;
    const markup = workloadImageScheduleRow(connection);
    if (rows.dataset.markup === markup) return;
    const scroller = rows.querySelector(".fleet-table-scroll");
    const scrollLeft = scroller?.scrollLeft || 0;
    const focused = rows.contains(document.activeElement) ? document.activeElement : null;
    rows.dataset.markup = markup;
    rows.innerHTML = markup;
    const nextScroller = rows.querySelector(".fleet-table-scroll");
    nextScroller.scrollLeft = scrollLeft;
    if (focused) (focused === scroller ? nextScroller : rows.querySelector("button") || nextScroller).focus({ preventScroll: true });
  }

  function workloadImageSchedulePath(id) {
    return `/api/v1/connections/${encodeURIComponent(id)}/docker/image-check-schedule`;
  }

  function renderWorkloadImageScheduleChange(entry, status) {
    // Results belong to the most recent run and can change when a schedule is disabled.
    const changed = entry.status?.last_checked_at !== status?.last_checked_at
      || entry.status?.enabled !== status?.enabled;
    entry.status = status;
    entry.fetchedAt = Date.now();
    const next = Date.parse(status?.next_check_at);
    const retryAt = entry.fetchedAt + WORKLOAD_IMAGE_SCHEDULE_POLL_MS;
    const revalidateAt = entry.fetchedAt + WORKLOAD_IMAGE_SCHEDULE_REVALIDATE_MS;
    entry.refreshAt = entry.loadError || status?.running || (status?.enabled && !Number.isFinite(next))
      ? retryAt : status?.enabled ? Math.max(retryAt, Math.min(next, revalidateAt)) : revalidateAt;
    if (state.route?.path !== "/workloads") return;
    updateWorkloadImageScheduleControls();
    if (changed) scheduleWorkloadView();
  }

  async function loadWorkloadImageSchedule(connection) {
    const id = connection.id;
    const previous = workloadImageSchedules.get(id);
    if (!previous || previous.updatedAt !== connection.updated_at) {
      previous?.reading?.abort();
      workloadImageSchedules.set(id, { updatedAt: connection.updated_at });
    }
    const entry = workloadImageSchedules.get(id);
    if (entry.reading || entry.writing) return;
    const controller = new AbortController();
    entry.reading = controller;
    try {
      const status = await api(workloadImageSchedulePath(id), { signal: controller.signal });
      if (controller.signal.aborted) return;
      entry.loadError = false;
      renderWorkloadImageScheduleChange(entry, status);
    } catch (error) {
      if (controller.signal.aborted || error instanceof AuthenticationRequired) return;
      entry.loadError = true;
      renderWorkloadImageScheduleChange(entry, error.status === 404 || error.status === 400 ? null : entry.status);
    } finally {
      if (entry.reading === controller) entry.reading = null;
    }
  }

  async function toggleWorkloadImageSchedule(id) {
    if (state.route?.path !== "/workloads") return;
    const entry = workloadImageSchedules.get(id);
    if (!entry?.status || entry.writing || !state.connections.some(connection => connection.id === id && directDockerConnection(connection))) return;
    workloadImageSchedulePolling?.queue.delete(id);
    entry.reading?.abort();
    entry.reading = null;
    entry.writing = true;
    entry.saveError = false;
    updateWorkloadImageScheduleControls();
    let status = entry.status;
    try {
      status = await api(workloadImageSchedulePath(id), { method: "PUT", body: JSON.stringify({ enabled: !status.enabled }) });
      entry.loadError = false;
      const autoUpdateEntry = workloadAutoUpdates.get(id);
      if (autoUpdateEntry?.status) {
        autoUpdateEntry.reading?.abort();
        autoUpdateEntry.reading = null;
        applyWorkloadAutoUpdateStatus(autoUpdateEntry, { ...autoUpdateEntry.status, schedule_enabled: status.enabled });
      }
    } catch (error) {
      if (!(error instanceof AuthenticationRequired)) entry.saveError = true;
    } finally {
      entry.writing = false;
      if (workloadImageSchedules.get(id) === entry) renderWorkloadImageScheduleChange(entry, status);
    }
  }

  function stopWorkloadImageSchedulePolling() {
    if (workloadImageSchedulePolling) clearInterval(workloadImageSchedulePolling.timer);
    workloadImageSchedulePolling = null;
    for (const entry of workloadImageSchedules.values()) {
      entry.reading?.abort();
      entry.reading = null;
    }
  }

  function drainWorkloadImageScheduleReads(poll) {
    while (poll === workloadImageSchedulePolling && poll.active < WORKLOAD_IMAGE_SCHEDULE_CONCURRENCY && poll.queue.size) {
      const [id, connection] = poll.queue.entries().next().value;
      poll.queue.delete(id);
      poll.active++;
      void loadWorkloadImageSchedule(connection).finally(() => {
        poll.active--;
        drainWorkloadImageScheduleReads(poll);
      });
    }
  }

  function queueWorkloadImageScheduleReads(connections, opened = false) {
    const poll = workloadImageSchedulePolling;
    if (!poll) return;
    const now = Date.now();
    const due = new Map();
    for (const connection of connections) {
      const entry = workloadImageSchedules.get(connection.id);
      if (entry?.reading || entry?.writing) continue;
      if (!entry?.refreshAt || now >= entry.refreshAt || (opened && now >= entry.fetchedAt + WORKLOAD_IMAGE_SCHEDULE_POLL_MS)) {
        due.set(connection.id, connection);
      }
    }
    // An explicit refresh prioritizes the active connection.
    poll.queue = opened ? new Map([...due, ...poll.queue]) : new Map([...poll.queue, ...due]);
    drainWorkloadImageScheduleReads(poll);
  }

  function startWorkloadImageSchedulePolling(connections = state.connections.filter(directDockerConnection)) {
    if (state.route?.path !== "/workloads") return;
    stopWorkloadImageSchedulePolling();
    const revisions = new Map(state.connections.filter(directDockerConnection).map(connection => [connection.id, connection.updated_at]));
    for (const [id, entry] of workloadImageSchedules) {
      if (!revisions.has(id) || entry.updatedAt !== revisions.get(id)) workloadImageSchedules.delete(id);
    }
    if (!connections.length) return;
    const timer = setInterval(() => {
      if (!document.hidden) queueWorkloadImageScheduleReads(connections);
    }, WORKLOAD_IMAGE_SCHEDULE_POLL_MS);
    workloadImageSchedulePolling = { timer, queue: new Map(), active: 0 };
    queueWorkloadImageScheduleReads(connections);
  }

  function workloadImageRetryAt(value) {
    if (/^\d+$/.test(value || "")) return Date.now() + Number(value) * 1000;
    const date = Date.parse(value);
    return Number.isFinite(date) ? date : Date.now() + 2000;
  }

  function waitForWorkloadImageRetry(check) {
    return new Promise(resolve => {
      const signal = check.controller.signal;
      if (signal.aborted || check.retryAt <= Date.now()) {
        resolve();
        return;
      }
      const timer = setTimeout(finish, check.retryAt - Date.now());
      signal.addEventListener("abort", finish, { once: true });
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      }
    });
  }

  async function runWorkloadImageRequest(check, group) {
    const path = `/api/v1/connections/${encodeURIComponent(check.connection.id)}/docker/containers/${group.uid}/check-image`;
    for (let attempt = 0; attempt < 2; attempt++) {
      while (check === state.workloadImageCheck && check.retryAt > Date.now()) {
        await waitForWorkloadImageRetry(check);
      }
      if (check !== state.workloadImageCheck) return null;
      try {
        const result = await api(path, { method: "POST", signal: check.controller.signal });
        if (result?.source === "registry" && result.status === "unknown") {
          if (!result.newer_tag || (result.reference === group.reference && result.observed_image_id === group.imageID)) return result;
          break;
        }
        if (result?.source === "registry" && result.reference === group.reference
          && (!group.imageID || result.observed_image_id === group.imageID)
          && result.running_id && result.registry_id
          && ((result.status === "current" && result.running_id === result.registry_id)
            || (result.status === "update_available" && result.running_id !== result.registry_id))) return result;
        break;
      } catch (error) {
        if (check !== state.workloadImageCheck) return null;
        if (error instanceof AuthenticationRequired) {
          stopWorkloadImageCheck("Sign in to check images");
          return null;
        }
        if (error.status !== 429) break;
        check.retryAt = Math.max(check.retryAt, workloadImageRetryAt(error.retryAfter));
        if (attempt || check.retryAt - Date.now() > 30000) {
          stopWorkloadImageCheck("Image check rate limit reached. Try again later");
          return null;
        }
        updateWorkloadImageCheckControls();
      }
    }
    return { status: "unknown", detail: "Could not verify this image. Try again." };
  }

  async function checkWorkloadImages() {
    if (state.route?.path !== "/workloads") return;
    if (state.workloadImageCheck) {
      stopWorkloadImageCheck();
      updateWorkloadImageCheckControls();
      updateWorkloadView();
      return;
    }
    const scope = workloadImageCheckScope(filteredWorkloads());
    if (!scope.connection) return;
    const check = { ...scope, controller: new AbortController(), next: 0, checked: 0, available: 0, unavailable: 0, retryAt: 0 };
    state.workloadImageCheck = check;
    updateWorkloadImageCheckControls();
    const run = async () => {
      while (check === state.workloadImageCheck && check.next < check.groups.length) {
        const group = check.groups[check.next++];
        const result = await runWorkloadImageRequest(check, group);
        if (!result || check !== state.workloadImageCheck) return;
        state.workloadImageCheckResults.set(group.key, { uids: group.uids, result });
        check.checked++;
        if (hasRegistryImageUpdate(result)) check.available++;
        if (result.status === "unknown") check.unavailable++;
        updateWorkloadImageCheckControls();
        scheduleWorkloadView();
      }
    };
    await Promise.all(Array.from({ length: Math.min(check.groups.length, WORKLOAD_IMAGE_CHECK_CONCURRENCY) }, run));
    if (check === state.workloadImageCheck) {
      state.workloadImageCheck = null;
      state.workloadImageCheckSummary = check;
    }
    pruneWorkloadImageCheckResults();
    if (state.route?.path === "/workloads") {
      updateWorkloadImageCheckControls();
      updateWorkloadView();
    }
  }
  function metricCPUCell(metric) {
    const available = metric && !metric.error;
    const detail = available ? `Sampled ${formatTime(metric.timestamp, true)}` : metric?.error || workloadMetricPlaceholder();
    return `<span class="metric-cell${available ? "" : " missing"}" title="${html(detail)}">${html(formatCPU(metric))}</span>`;
  }

  function metricMemoryCell(metric) {
    const available = metric && !metric.error;
    const usage = available && metric.memory_bytes === 0 ? "0 B" : available ? formatBytes(metric.memory_bytes) : "—";
    const detail = available ? [metric.memory_limit_bytes ? `Limit ${formatBytes(metric.memory_limit_bytes)}` : "", `Sampled ${formatTime(metric.timestamp, true)}`].filter(Boolean).join(" · ") : metric?.error || workloadMetricPlaceholder();
    return `<span class="metric-cell${available ? "" : " missing"}" title="${html(detail)}">${html(usage)}</span>`;
  }

  function workloadMetricPlaceholder() {
    if (state.workloadMetricsLoading) return "Loading…";
    if (state.workloadMetricsDeferred) return "Not loaded";
    if (state.workloadMetricsLoaded) return "No sample";
    return "After discovery";
  }

  function workloadGroupMetrics(group) {
    const cpu = { total: 0, samples: 0, latest: 0 };
    const memory = { total: 0, samples: 0, latest: 0 };
    if (state.metricErrors[group.connectionID]) return { cpu, memory };
    for (const key of group.metricKeys) {
      const metric = state.metrics.get(key);
      if (!metric || metric.error) continue;
      const timestamp = Date.parse(metric.timestamp) || 0;
      const percent = metric.cpu_percent ?? (Number.isFinite(metric.cpu_cores) ? metric.cpu_cores * 100 : undefined);
      addWorkloadGroupSample(cpu, percent, timestamp);
      // Successful Docker stats omit memory_bytes when the measured usage is zero.
      const bytes = metric.memory_bytes === undefined && metric.source === "docker-stats" ? 0 : metric.memory_bytes;
      addWorkloadGroupSample(memory, bytes, timestamp);
    }
    return { cpu, memory };
  }

  function addWorkloadGroupSample(metric, value, timestamp) {
    if (!Number.isFinite(value) || value < 0) return;
    metric.total += value;
    metric.samples++;
    metric.latest = Math.max(metric.latest, timestamp);
  }

  function workloadGroupMetricCell(group, kind) {
    const { total, samples, latest } = group.metrics[kind];
    const count = group.metricKeys.length;
    const label = kind === "cpu" ? "CPU" : "Memory";
    const scope = group.project ? "for the Compose project" : "for standalone containers";
    const partial = samples > 0 && samples < count;
    const value = !samples ? "—" : kind === "cpu" ? formatCPU({ cpu_percent: total }) : total === 0 ? "0 B" : formatBytes(total);
    const coverage = `${samples.toLocaleString()} of ${count.toLocaleString()} running containers sampled`;
    const status = samples
      ? `${coverage}${latest ? ` · Latest sample ${formatTime(latest, true)}` : ""}`
      : count ? state.metricErrors[group.connectionID] || workloadMetricPlaceholder() : "No running containers";
    const detail = `${label} total ${scope} · ${status}`;
    return `<div class="workload-group-measure" title="${html(detail)}">
      <span class="workload-group-measure-label" aria-hidden="true">${label} total</span>
      <span class="metric-cell${samples ? "" : " missing"}" aria-hidden="true">${html(value)}</span>
      ${partial ? '<span class="workload-group-measure-partial" aria-hidden="true">Partial</span>' : ""}
      <span class="sr-only">${html(`${label} total ${scope}, ${samples ? value : "unavailable"}. ${status}`)}</span>
    </div>`;
  }

  function metricKey(item) {
    return [item.connection_id || "", item.namespace || "", item.kind || "", item.name || ""].join("|");
  }

  function formatCPU(metric) {
    if (!metric || metric.error) return "—";
    if (metric.cpu_percent !== undefined && metric.cpu_percent !== null) return `${Number(metric.cpu_percent).toFixed(metric.cpu_percent >= 10 ? 1 : 2)}%`;
    const millicores = Number(metric.cpu_cores || 0) * 1000;
    return millicores >= 1000 ? `${(millicores / 1000).toFixed(2)} cores` : `${millicores.toFixed(millicores >= 10 ? 0 : 1)}m`;
  }

  function formatBytes(value) {
    const bytes = Number(value || 0);
    if (!Number.isFinite(bytes) || bytes <= 0) return "—";
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    let current = bytes;
    let index = 0;
    while (current >= 1024 && index < units.length - 1) { current /= 1024; index += 1; }
    return `${current.toFixed(current >= 100 || index === 0 ? 0 : current >= 10 ? 1 : 2)} ${units[index]}`;
  }

  function formatMemory(metric) {
    if (!metric || metric.error) return "—";
    const usage = formatBytes(metric.memory_bytes);
    return metric.memory_limit_bytes ? `${usage} / ${formatBytes(metric.memory_limit_bytes)}` : usage;
  }

  function statusBucket(item) {
    if (dockerDormantState(item)) return "other";
    if (item.platform === "docker" && (item.severity === "error" || item.docker?.state_error || item.docker?.dead || item.docker?.oom_killed)) return "bad";
    if (item.platform === "docker" && (item.severity === "warning" || /unhealthy/i.test(item.state || "") || (dockerRuntimeState(item) === "running" && item.docker?.health === "unhealthy"))) return "warn";
    const value = `${item.severity || ""} ${item.state || ""}`.toLowerCase();
    if (/error|failed|failure|degraded|unhealthy|crash|terminated/.test(value)) return "bad";
    if (/warning|pending|restart|progress|unknown|notready|not ready/.test(value)) return "warn";
    if (/healthy|ready|running|available|active|created/.test(value)) return "good";
    return "other";
  }

  function emptyState(title, copy, button, action) {
    return `<div class="empty"><div class="empty-inner"><div class="empty-symbol" aria-hidden="true">◇</div><h2>${html(title)}</h2><p>${html(copy)}</p>${button ? `<button type="button" class="btn primary" data-action="${html(action)}">${html(button)}</button>` : ""}</div></div>`;
  }

  function bindWorkloadControls() {
    bindWorkloadViewport();
    const filters = document.getElementById("workload-filter-grid");
    const toggle = document.getElementById("workload-filter-toggle");
    toggle?.addEventListener("click", () => {
      filters.hidden = !filters.hidden;
      toggle.setAttribute("aria-expanded", String(!filters.hidden));
    });
    const moreOptions = document.getElementById("workload-more-options");
    moreOptions?.addEventListener("keydown", event => {
      if (event.key !== "Escape" || !moreOptions.open) return;
      event.preventDefault();
      moreOptions.open = false;
      moreOptions.querySelector("summary").focus();
    });
    moreOptions?.addEventListener("focusout", event => {
      if (!moreOptions.contains(event.relatedTarget)) moreOptions.open = false;
    });
    moreOptions?.querySelector("[data-action]")?.addEventListener("click", () => {
      moreOptions.open = false;
      moreOptions.querySelector("summary").focus();
    });
    const search = document.getElementById("workload-search");
    if (search) search.addEventListener("input", debounce(() => {
      state.filters.search = search.value;
      state.workloadBrowseMode = "auto";
      updateWorkloadView(true);
    }, 120));
    [["connection-filter", "connection"], ["namespace-filter", "namespace"], ["status-filter", "status"]].forEach(([id, key]) => {
      document.getElementById(id)?.addEventListener("change", event => {
        state.filters[key] = ["connection", "namespace"].includes(key)
          ? filterInputValues(event.target.value)
          : event.target.value;
        state.workloadBrowseMode = "auto";
        if (key === "connection" && state.watchtowerConnectionID &&
            (filterValues(state.filters.connection).length !== 1 || !filterValues(state.filters.connection).includes(state.watchtowerConnectionID))) {
          state.watchtowerConnectionID = "";
          renderWorkloads();
          return;
        }
        updateWorkloadView(true);
      });
    });
    document.querySelectorAll(".workload-filter-menu [data-log-menu-search]").forEach(input => {
      input.addEventListener("input", event => filterLogMenuOptions(event.target.closest(".log-menu-field"), event.target.value));
    });
  }

  function syncWorkloadFilterControls() {
    const search = document.getElementById("workload-search");
    if (search) search.value = state.filters.search;
    updateWorkloadFilterMenu("connection", state.filters.connection);
    updateWorkloadFilterMenu("namespace", state.filters.namespace);
    updateWorkloadFilterMenu("status", state.filters.status);
  }

  function updateWorkloadFilterMenu(filter, value) {
    const field = document.querySelector(`[data-workload-filter="${filter}"]`);
    if (!field) return;
    const multiple = field.dataset.multiple === "true";
    const input = field.querySelector("input[type=hidden]");
    const options = [...field.querySelectorAll(".log-menu-option")];
    const values = filterValues(value);
    const selected = options.filter(option => option.dataset.value && values.includes(option.dataset.value));
    const allOption = options.find(option => !option.dataset.value) || options[0];
    const label = multiple && selected.length > 1
      ? `${selected.length} ${filter === "connection" ? "connections" : "namespaces"}`
      : selected[0]?.dataset.label || allOption?.dataset.label || allOption?.textContent?.trim() || "";
    const fullLabel = selected.length ? selected.map(option => option.dataset.label).join(", ") : allOption?.dataset.label || "";
    if (input) input.value = multiple ? JSON.stringify(values) : values[0] || "";
    field.querySelector("[data-log-menu-label]")?.replaceChildren(document.createTextNode(label));
    const trigger = field.querySelector(".log-menu-trigger");
    if (trigger) {
      const filterLabel = filter === "connection" ? "Connection" : filter === "namespace" ? "Namespace" : "State";
      trigger.setAttribute("aria-label", `${filterLabel}: ${fullLabel}`);
      trigger.title = fullLabel;
    }
    for (const option of options) {
      const isSelected = option.dataset.value ? values.includes(option.dataset.value) : values.length === 0;
      option.classList.toggle("selected", isSelected);
      option.setAttribute("aria-selected", String(isSelected));
    }
    updateWorkloadFilterDraftSummary(field);
  }

  function filterInputValues(value) {
    try {
      const parsed = JSON.parse(value);
      return filterValues(parsed);
    } catch {
      return filterValues(value);
    }
  }

  function updateWorkloadFilterDraftSummary(field) {
    const summary = field?.querySelector("[data-workload-selection-count]");
    if (!summary) return;
    const count = [...field.querySelectorAll(".log-menu-option.selected")].filter(option => option.dataset.value).length;
    summary.textContent = count ? `${count} selected` : "All";
  }

  function resetWorkloadFilterDraft(field) {
    if (!field || field.dataset.multiple !== "true") return;
    const values = filterInputValues(field.querySelector("input[type=hidden]")?.value || "[]");
    for (const option of field.querySelectorAll(".log-menu-option")) {
      const selected = option.dataset.value ? values.includes(option.dataset.value) : values.length === 0;
      option.classList.toggle("selected", selected);
      option.setAttribute("aria-selected", String(selected));
    }
    updateWorkloadFilterDraftSummary(field);
  }
  // Label-derived configuration only; registry availability and worker flags are not inspected.
  function watchtowerClassification(workload, workers) {
    const labels = workload.labels || {};
    const enable = labels["com.centurylinklabs.watchtower.enable"];
    const scope = labels["com.centurylinklabs.watchtower.scope"] || "";
    if (enable === "false" || labels["com.docker.job.id"]) return "Excluded";
    if (enable !== "true" || !scope) return "Unconfigured";
    if (!workers.some(worker => worker.labels?.["com.centurylinklabs.watchtower.scope"] === scope)) return "Unconfigured";
    if (workload.docker?.state && workload.docker.state !== "running") return "Excluded";
    if (!workload.docker?.state) return "Unconfigured";
    if (labels["com.centurylinklabs.watchtower.monitor-only"] === "true") return "Monitor only";
    return "Enrolled";
  }

  function watchtowerWorkerState(worker) {
    const runtime = worker.docker?.state || "";
    if (runtime === "running") return "Running";
    if (["created", "exited", "dead"].includes(runtime)) return "Stopped";
    return "Unknown";
  }

  function watchtowerPanel() {
    const connection = dockerConnection(state.watchtowerConnectionID);
    if (!connection) return "";
    const items = state.workloads.filter(item => item.connection_id === connection.id && item.platform === "docker");
    const workers = items.filter(item => item.labels?.["io.runwake.update-worker"] === "true" && item.labels?.["com.centurylinklabs.watchtower.scope"]);
    const targets = items.filter(item => !workers.includes(item));
    const observed = state.workloadCachedConnections.has(connection.id);
    const workerRows = workers.map(worker => {
      const scope = worker.labels["com.centurylinklabs.watchtower.scope"];
      const workerState = watchtowerWorkerState(worker);
      const operation = workerState === "Running" ? "stop" : workerState === "Stopped" ? "start" : "";
      const action = operation && canManageDockerConnection(connection.id) && /^[a-f0-9]{64}$/i.test(worker.uid || "")
        ? `<button type="button" class="btn small" data-action="${operation}-docker-container" data-connection="${html(connection.id)}" data-container="${html(worker.uid)}" data-name="${html(worker.name)}">${operation === "stop" ? "Pause worker" : "Resume worker"}</button>` : "";
      return `<li><span><strong>${html(worker.name)}</strong> · ${html(workerState)}<br><small>Scope: ${html(scope)}</small></span>${action}</li>`;
    }).join("");
    const groups = ["Enrolled", "Monitor only", "Excluded", "Unconfigured"].map(label => {
      const matches = targets.filter(item => watchtowerClassification(item, workers) === label);
      return `<details><summary>${label} <span>${matches.length}</span></summary>${matches.length ? `<ul>${matches.slice(0, 100).map(item => `<li>${html(item.name)}${item.labels?.["com.centurylinklabs.watchtower.scope"] ? ` <small>· ${html(item.labels["com.centurylinklabs.watchtower.scope"])}</small>` : ""}</li>`).join("")}</ul>${matches.length > 100 ? `<p>Showing 100 of ${matches.length}; use the workload list to inspect more.</p>` : ""}` : `<p>None observed.</p>`}</details>`;
    }).join("");
    return `<section class="watchtower-panel" aria-labelledby="watchtower-title"><div class="watchtower-heading"><div><h2 id="watchtower-title">Watchtower updates · ${html(connection.name)}</h2><p>Watchtower configuration from the current workload inventory. Refresh to check the latest state.</p></div><button type="button" class="btn ghost small" data-action="close-watchtower">Close</button></div>
      ${!observed ? `<p role="status">Inventory is not yet available for this connection.</p>` : ""}
      ${state.workloadErrors[connection.id] ? `<p role="status">The latest refresh failed; displayed inventory may be stale.</p>` : ""}
      <h3>Update workers</h3>${workers.length ? `<ul class="watchtower-workers">${workerRows}</ul>` : `<p>No scoped Runwake update worker observed on this connection.</p>`}
      ${!canManageDockerConnection(connection.id) ? `<p>To pause or resume a worker here, enable Manage containers on this direct Docker connection.</p>` : ""}
      <div class="watchtower-groups">${groups}</div>
      <p>To enroll a container, set <code>com.centurylinklabs.watchtower.enable=true</code> and set <code>com.centurylinklabs.watchtower.scope</code> to the worker’s scope, then recreate the container. Set <code>com.centurylinklabs.watchtower.monitor-only=true</code> to monitor without updating, or <code>enable=false</code> to exclude it. Pause the worker to stop its update checks.</p>
      <p>Use named volumes or bind mounts for persistent data. Watchtower attaches fresh anonymous volumes when it replaces a container.</p>
      <p>Enrolled means matching labels and a running container; the worker may be stopped. Stopped containers and Docker jobs are excluded. These labels describe configuration, not update availability. Worker options and runtime conditions can affect behavior.</p></section>`;
  }
  const pendingDockerImageUpdates = new Set();
  const rejectedDockerImageUpdates = new Map();

  function dockerImageUpdateKey(item) {
    return JSON.stringify([item.connection_id, item.uid]);
  }

  function dockerImageUpdateOptions(item, registry = workloadRegistryImageResult(item)) {
    if (item.platform !== "docker" || item.docker?.state !== "running"
        || !canManageDockerConnection(item.connection_id) || !/^[a-f0-9]{64}$/i.test(item.uid || "")) return [];
    if (managedDeploymentID(item) || item.labels?.["com.docker.swarm.service.id"] || item.labels?.["io.kubernetes.pod.uid"]
        || item.docker.network_mode?.startsWith("container:")) return [];
    const configured = workloadImageReference(item);
    const reference = item.images?.[0];
    const observedID = item.docker.image_id;
    const digest = /^sha256:[a-f0-9]{64}$/;
    if (!configured.tag || !digest.test(observedID)) return [];
    const options = [];
    const add = (label, source, tag, currentID, targetID, checkedAt = "", preview = false) => {
      if (!preview && !digest.test(targetID)) return;
      options.push({
        label, source, tag, currentID, targetID, reference, observedID,
        targetReference: `${configured.reference.slice(0, -configured.tag.length)}${tag}`,
        key: JSON.stringify([source, reference, observedID, tag, targetID, checkedAt]), preview,
      });
    };
    const verified = registry?.source === "registry" && registry.reference === reference
      && registry.observed_image_id === observedID;
    if (verified && registry.status === "update_available" && digest.test(registry.running_id)
        && registry.running_id !== registry.registry_id) {
      add("Use new build of current tag", "registry", configured.tag, registry.running_id, registry.registry_id, registry.checked_at);
    }
    const local = item.docker.image_update;
    if (!options.length && local?.source === "local_tag" && local.reference === reference
        && local.running_id === (item.docker.image_manifest_id || observedID) && local.available_id !== local.running_id) {
      add("Use build on Docker host", "local_tag", configured.tag, local.running_id, local.available_id);
    }
    if (verified && /^[\w][\w.-]{0,127}$/.test(registry.newer_tag || "") && registry.newer_tag !== configured.tag) {
      add("Use newer published tag", "registry", registry.newer_tag, registry.running_id || observedID, registry.newer_tag_image_id, registry.checked_at, !registry.newer_tag_image_id);
    }
    const rejected = rejectedDockerImageUpdates.get(dockerImageUpdateKey(item));
    return rejected ? options.filter(option => !rejected.has(option.key)) : options;
  }

  function pruneRejectedDockerImageUpdates() {
    if (!rejectedDockerImageUpdates.size) return;
    const liveKeys = new Set(state.workloads.map(dockerImageUpdateKey));
    for (const key of rejectedDockerImageUpdates.keys()) {
      if (!liveKeys.has(key)) rejectedDockerImageUpdates.delete(key);
    }
  }

  function dockerImageUpdateButton(item, registry) {
    const options = dockerImageUpdateOptions(item, registry);
    if (!options.length) return "";
    const busy = pendingDockerImageUpdates.has(dockerImageUpdateKey(item));
    const label = `Update ${item.name}`;
    return `<button type="button" class="workload-update-button" data-action="update-docker-container" data-connection="${html(item.connection_id)}" data-container="${html(item.uid)}" aria-label="${html(label)}" ${busy ? 'disabled aria-busy="true"' : ""}>Update</button>`;
  }

  function observedDockerImageUpdateItem(connectionID, containerID) {
    return state.workloads.find(item => item.connection_id === connectionID && item.uid === containerID);
  }

  async function showDockerImageUpdateConfirmation(trigger) {
    const item = observedDockerImageUpdateItem(trigger.dataset.connection, trigger.dataset.container);
    if (!item) return toast("Container changed. Refresh workloads and check images again.", "error");
    if (pendingDockerImageUpdates.has(dockerImageUpdateKey(item))) return;
    let options = dockerImageUpdateOptions(item);
    if (!options.length) return toast("Update evidence changed. Check images again.", "error");
    const candidate = options.find(option => option.preview);
    let preview;
    let notice = "";
    if (candidate) {
      showModal(`<div class="modal-header"><h2 class="modal-title">Update container?</h2></div>
        <div class="modal-body docker-update-body" role="status"><strong>${html(item.name)}</strong><span>Checking availability of <code>${html(candidate.targetReference)}</code>…</span></div>
        <div class="modal-footer"><button type="button" class="btn" data-action="close-modal" autofocus>Cancel</button></div>`, "confirm-modal docker-update-modal");
      const loading = modalRoot.querySelector(".docker-update-modal");
      loading.querySelector("[autofocus]").focus();
      try {
        const response = await api(`/api/v1/connections/${encodeURIComponent(item.connection_id)}/docker/containers/${encodeURIComponent(item.uid)}/check-image`, { method: "POST" });
        preview = response?.newer_tag === candidate.tag ? response : { ...response, newer_tag: "" };
        const current = observedDockerImageUpdateItem(item.connection_id, item.uid);
        options = current ? dockerImageUpdateOptions(current, preview).filter(option => !option.preview) : [];
        if (!options.some(option => option.targetReference === candidate.targetReference)) {
          notice = `Could not verify ${candidate.targetReference} for this container. Check images again for current results.`;
        }
      } catch (error) {
        if (error instanceof AuthenticationRequired) return;
        options = options.filter(option => !option.preview);
        notice = `Could not verify ${candidate.targetReference}. ${error.message}`;
      }
      if (!modalRoot.contains(loading)) return;
    }
    renderDockerImageUpdateConfirmation(item, options, preview, notice);
  }

  function renderDockerImageUpdateConfirmation(item, options, preview, notice) {
    const connection = dockerConnection(item.connection_id);
    const project = composeProjectName(item);
    const service = composeServiceName(item);
    const currentImage = workloadImageReference(item).reference;
    let option = options[0];
    const renderChoice = (choice, index) => `<label class="docker-update-choice">
      <input type="radio" name="target-image" value="${index}" ${index === 0 ? "checked" : ""}>
      <span><strong>${choice.label}</strong><code>${html(choice.tag)}</code></span>
    </label>`;
    const impact = "Docker will recreate this container. Expect a service interruption.";
    const imageDetails = option ? `<dl class="docker-update-images">
          <div><dt>Current image</dt><dd><code>${html(currentImage)}</code><code data-update-current-id>${html(option.currentID)}</code></dd></div>
          <div><dt>Target image</dt><dd><code data-update-target>${html(option.targetReference)}</code><code data-update-target-id>${html(option.targetID)}</code></dd></div>
        </dl>
        ${options.length > 1 ? `<fieldset class="docker-update-choices"><legend>Choose an update</legend>${options.map(renderChoice).join("")}</fieldset>` : `<p class="docker-update-source">${option.label}.</p>`}
        <p class="docker-update-source">Docker reuses mounted data. Files saved only inside this container are discarded.</p>
        ${project ? `<p class="docker-update-compose" data-update-compose ${option.targetReference === currentImage ? "hidden" : ""}>Compose still owns the service’s image tag. Redeploying this service can restore the tag from its Compose file.</p>` : ""}` : "";
    showModal(`<div class="modal-header">
        <div><h2 id="update-container-title" class="modal-title">${option ? "Update container?" : "Update unavailable"}</h2>${option ? `<p id="update-container-impact" class="modal-copy">${impact}</p>` : ""}</div>
        <button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button>
      </div>
      <div class="modal-body docker-update-body">
        <div class="docker-update-workload"><strong>${html(item.name)}</strong><span>${html(connection?.name || item.connection)}${project ? ` · ${html([project, service].filter(Boolean).join(" / "))}` : ""}</span></div>
        <div class="notice error" role="alert" data-update-error ${notice ? "" : "hidden"}>${html(notice)}</div>
        ${imageDetails}
        <p role="status" class="sr-only" data-update-status></p>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" data-action="close-modal" autofocus>${option ? "Cancel" : "Close"}</button>
        ${option ? `<button type="button" class="btn primary" data-update-submit>Update container</button>` : ""}
      </div>`, "confirm-modal docker-update-modal");
    const dialog = modalRoot.querySelector(".docker-update-modal");
    if (option) dialog.setAttribute("aria-describedby", "update-container-impact");
    const button = dialog.querySelector("[data-update-submit]");
    const choices = dialog.querySelector("fieldset");
    choices?.addEventListener("focusin", event => {
      event.target.closest(".docker-update-choice")?.scrollIntoView({ block: "nearest" });
    });
    choices?.addEventListener("change", event => {
      option = options[Number(event.target.value)];
      dialog.querySelector("[data-update-current-id]").textContent = option.currentID;
      dialog.querySelector("[data-update-target]").textContent = option.targetReference;
      dialog.querySelector("[data-update-target-id]").textContent = option.targetID;
      const compose = dialog.querySelector("[data-update-compose]");
      if (compose) compose.hidden = option.targetReference === currentImage;
    });
    button?.addEventListener("click", () => void performDockerImageUpdate(item, option, dialog, preview));
    dialog.querySelector("[autofocus]").focus();
  }

  async function performDockerImageUpdate(item, option, dialog, preview) {
    const button = dialog.querySelector("[data-update-submit]");
    const errorNotice = dialog.querySelector("[data-update-error]");
    const status = dialog.querySelector("[data-update-status]");
    const choices = dialog.querySelector("fieldset");
    const cancel = dialog.querySelector("[autofocus]");
    const key = dockerImageUpdateKey(item);
    if (button.disabled || pendingDockerImageUpdates.has(key)) return;
    const current = observedDockerImageUpdateItem(item.connection_id, item.uid);
    if (!current || !dockerImageUpdateOptions(current, preview).some(candidate => !candidate.preview && candidate.key === option.key)) {
      button.disabled = true;
      if (choices) choices.disabled = true;
      errorNotice.textContent = "Update evidence changed. Close this dialog and check images again.";
      errorNotice.hidden = false;
      cancel.focus();
      errorNotice.scrollIntoView({ block: "nearest" });
      return;
    }
    pendingDockerImageUpdates.add(key);
    updateWorkloadView();
    button.disabled = true;
    button.textContent = "Updating…";
    status.textContent = `Updating ${item.name}`;
    if (choices) choices.disabled = true;
    errorNotice.hidden = true;
    cancel.textContent = "Close";
    cancel.focus();
    const { connection_id: connectionID, uid } = item;
    const rejectFindings = findings => {
      if (!rejectedDockerImageUpdates.has(key)) rejectedDockerImageUpdates.set(key, new Set());
      const rejected = rejectedDockerImageUpdates.get(key);
      for (const finding of findings) rejected.add(finding.key);
    };
    try {
      const response = await api(`/api/v1/connections/${encodeURIComponent(connectionID)}/docker/containers/${encodeURIComponent(uid)}/update`, {
        method: "POST",
        body: JSON.stringify({ confirmed: true, source: option.source, reference: option.reference,
          observed_image_id: option.observedID, target_tag: option.tag, target_image_id: option.targetID }),
      });
      rejectFindings([option, ...dockerImageUpdateOptions(current)]);
      if (modalRoot.contains(dialog)) closeModal();
      toast(`${item.name} updated${response.warning ? ` · ${response.warning}` : ""}`);
    } catch (error) {
      if (error instanceof AuthenticationRequired) return;
      const stale = [404, 409].includes(error.status);
      if (stale) rejectFindings([option]);
      const message = stale ? `${error.message} Refresh workloads and check images again.` : error.message;
      if (modalRoot.contains(dialog)) {
        errorNotice.textContent = message;
        errorNotice.hidden = false;
        button.disabled = stale;
        button.textContent = "Update container";
        if (choices) choices.disabled = stale;
        cancel.textContent = "Cancel";
        errorNotice.scrollIntoView({ block: "nearest" });
      } else toast(message, "error");
    } finally {
      pendingDockerImageUpdates.delete(key);
      status.textContent = "";
      if (state.authenticated) {
        state.workloadCachedConnections.delete(connectionID);
        state.workloadPendingConnections.add(connectionID);
        if (routeInfo().path === "/workloads") refreshWorkloads([connectionID], { afterMutation: true });
      }
    }
  }
  const workloadAutoUpdates = new Map();
  const workloadMaintenanceSaves = new Map();
  const WORKLOAD_AUTO_UPDATE_POLL_MS = 30000;
  let workloadAutoUpdatePoll = null;

  function workloadAutoUpdatePath(id) {
    return `/api/v1/connections/${encodeURIComponent(id)}/docker/auto-updates`;
  }

  function workloadAutoUpdateEnrollment(status, id) {
    return status?.enrolled && Object.hasOwn(status.enrolled, id) ? status.enrolled[id] : null;
  }

  function workloadAutoUpdateStatus(item) {
    if (item.platform !== "docker") return null;
    return workloadAutoUpdates.get(item.connection_id)?.status;
  }

  function workloadAutoUpdateMarker(item) {
    const status = workloadAutoUpdateStatus(item);
    if (!workloadAutoUpdateEnrollment(status, item.uid)) return "";
    const active = status.available && status.schedule_enabled;
    const label = active ? "Auto-update on" : "Auto-update paused";
    return `<span class="workload-auto-update-state ${active ? "active" : ""}" title="${label}"><span class="sr-only">${label}</span><span aria-hidden="true">${active ? "Auto" : "Paused"}</span></span>`;
  }

  function workloadWatchtowerWorker(item) {
    return item.labels?.["io.runwake.update-worker"] === "true"
      || /(?:^|\/)(?:containrrr|nickfedor)\/watchtower(?:[:@]|$)/.test(item.images?.[0] || "");
  }

  function workloadAutoUpdateEnrollmentBlock(item, checkHost = false) {
    if (!item || item.platform !== "docker" || !canManageDockerConnection(item.connection_id)) return "Auto-updates require a direct Docker connection with Manage containers access.";
    if (managedDeploymentID(item)) return "Manage this application in Deployments.";
    if (item.docker?.state !== "running" || !workloadImageReference(item).tag) return "Auto-updates require running containers with a tagged image.";
    const labels = item.labels || {};
    const watchtower = labels["com.centurylinklabs.watchtower.enable"];
    if (/^(true|1|t)$/i.test(watchtower || "") || workloadWatchtowerWorker(item)) {
      return "Runwake auto-updates are unavailable for Watchtower workers and Watchtower-enrolled containers.";
    }
    if (labels["com.docker.swarm.service.id"] || labels["io.kubernetes.pod.uid"] || item.docker.network_mode?.startsWith("container:")) {
      return "This container is managed by an orchestrator or shares another container’s network.";
    }
    const [host, repo, nested] = item.images[0].split("/");
    const knownHost = ["ghcr.io", "docker.io", "index.docker.io", "registry-1.docker.io"].includes(host)
      || (host === "lscr.io" && repo === "linuxserver" && nested && item.images[0].split("/").length === 3);
    if (repo && (host === "localhost" || /[.:]/.test(host)) && !knownHost) {
      return "Auto-updates require a mutable Docker Hub or GHCR tag, or a supported LinuxServer tag.";
    }
    if (checkHost && watchtower !== "false" && state.workloads.some(worker =>
      worker.connection_id === item.connection_id && ["running", "restarting", "paused"].includes(worker.docker?.state)
      && workloadWatchtowerWorker(worker) && !(worker.labels?.["io.runwake.update-worker"] === "true"
        && worker.labels?.["com.centurylinklabs.watchtower.scope"]))) {
      return "An external Watchtower worker is active. Exclude this container from Watchtower before enrolling it.";
    }
    return "";
  }

  function workloadAutoUpdateSelection(items) {
    const id = items[0]?.connection_id;
    if (!id || !items.every(item => !managedDeploymentID(item) && item.platform === "docker" && item.connection_id === id && /^[a-f0-9]{64}$/.test(item.uid || ""))) return null;
    const connection = dockerConnection(id);
    return connection && directDockerConnection(connection) ? connection : null;
  }

  function workloadAutoUpdateSelectionAction(items, disabled) {
    const connection = workloadAutoUpdateSelection(items);
    if (items.length !== state.selectedWorkloads.size || !connection) return "";
    const status = workloadAutoUpdates.get(connection.id)?.status;
    if (!canManageDockerConnection(connection.id) && !items.some(item => workloadAutoUpdateEnrollment(status, item.uid))) return "";
    return `<button type="button" class="workload-selection-action" data-action="manage-selected-auto-updates" ${disabled}>Manage auto-updates…</button>`;
  }

  function workloadAutoUpdateRowAction(item) {
    if (!workloadAutoUpdateSelection([item])) return "";
    if (workloadAutoUpdateEnrollmentBlock(item) && !workloadAutoUpdateEnrollment(workloadAutoUpdateStatus(item), item.uid)) return "";
    return `<button type="button" role="menuitem" data-action="manage-container-auto-updates" data-connection="${html(item.connection_id)}" data-container="${html(item.uid)}">Manage auto-updates…</button>`;
  }

  function workloadAutomationConnection() {
    const connections = state.connections.filter(directDockerConnection);
    return connections.find(item => item.id === state.route.params.get("connection")) || connections[0];
  }

  function workloadAutomationView() {
    const connections = state.connections.filter(directDockerConnection).sort((a, b) => a.name.localeCompare(b.name));
    const connection = workloadAutomationConnection();
    if (!connection) return emptyState("No direct Docker connections", "Connect a Docker host to configure hourly image checks and automatic updates.", "Open connections", "open-connections");
    const options = connections.map(item => [item.id, item.name]);
    return `<section id="workload-auto-updates" class="fleet-surface" data-connection="${html(connection.id)}" aria-label="Automation">
      <div class="fleet-automation-controls">
        ${resourcePicker("automation-connection", "Automation connection", "Choose a connection", options, connection.id)}
        <p>Hourly checks find new builds. Runwake replaces only the containers you enroll.</p>
      </div>
      <div id="workload-image-schedule-rows" data-connection="${html(connection.id)}"></div>
      <section class="fleet-maintenance" aria-labelledby="maintenance-window-heading">
        <div class="fleet-maintenance-bar">
          <div>
            <h3 id="maintenance-window-heading" class="fleet-schedule-heading">Maintenance window</h3>
            <p id="maintenance-window-description">Controls when replacements can start. Image checks continue hourly.</p>
          </div>
          <div class="fleet-maintenance-summary" data-maintenance-read>
            <p data-maintenance-summary role="status">Loading window…</p>
            <div data-maintenance-action></div>
          </div>
        </div>
        <div data-maintenance-editor></div>
      </section>
      <div data-auto-update-rows></div>
    </section>`;
  }

  function bindWorkloadAutomation() {
    const root = document.getElementById("workload-auto-updates");
    if (!root) return;
    document.getElementById("automation-connection")?.addEventListener("valuechange", ({ detail }) => {
      if (detail.value && detail.value !== root.dataset.connection) navigate(`/workloads?view=automation&connection=${encodeURIComponent(detail.value)}`);
    });
    updateWorkloadImageScheduleControls();
    updateWorkloadAutoUpdateControls();
    bindWorkloadMaintenanceWindow(root, dockerConnection(root.dataset.connection));
  }

  function workloadMaintenanceSummary(window) {
    return window ? `${window.start}–${window.end}${window.end < window.start ? " next day" : ""} · ${window.timezone} · Daily` : "Anytime";
  }

  function readWorkloadMaintenanceWindow({ window }) {
    if (window === null) return null;
    if (!window?.start || !window.end || !window.timezone) throw new Error("Incomplete maintenance window");
    return window;
  }

  function workloadMaintenanceForm(window) {
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const draft = window || { start: "02:00", end: "04:00", timezone: browserZone };
    const zones = [...new Set(["UTC", browserZone, draft.timezone, ...(Intl.supportedValuesOf?.("timeZone") || [])])].sort();
    return `<form class="fleet-maintenance-form" aria-labelledby="maintenance-window-heading" aria-describedby="maintenance-window-description">
      <fieldset>
        <label for="maintenance-window-start">Start time<input id="maintenance-window-start" class="field" name="start" type="time" value="${html(draft.start)}" required></label>
        <label for="maintenance-window-end">End time<input id="maintenance-window-end" class="field" name="end" type="time" value="${html(draft.end)}" aria-describedby="maintenance-window-next-day" required></label>
        ${resourcePicker("maintenance-window-zone", "Time zone", "Choose a time zone", zones.map(zone => [zone, zone]), draft.timezone, true)}
      </fieldset>
      <p id="maintenance-window-next-day" data-maintenance-next-day role="status"></p>
      <p class="notice error" data-maintenance-error role="alert" hidden></p>
      <div class="fleet-maintenance-actions">
        <button type="submit" class="btn primary" data-maintenance-save>Save window</button>
        <button type="button" class="btn" data-maintenance-cancel>Cancel</button>
        ${window ? '<button type="button" class="btn ghost" data-maintenance-clear>Use anytime</button>' : ""}
      </div>
    </form>`;
  }

  function bindWorkloadMaintenanceWindow(root, connection) {
    if (!connection) return;
    const id = connection.id;
    const path = `/api/v1/connections/${encodeURIComponent(id)}/docker/auto-update-window`;
    const readMode = root.querySelector("[data-maintenance-read]");
    const summary = root.querySelector("[data-maintenance-summary]");
    const action = root.querySelector("[data-maintenance-action]");
    const editor = root.querySelector("[data-maintenance-editor]");
    let window = null;

    function showSummary(focus) {
      summary.textContent = workloadMaintenanceSummary(window);
      editor.innerHTML = "";
      readMode.hidden = false;
      if (canManageDockerConnection(id)) {
        action.innerHTML = `<button type="button" class="btn" aria-describedby="maintenance-window-description">${window ? "Edit window" : "Set window"}</button>`;
        const button = action.querySelector("button");
        button.addEventListener("click", edit);
        if (focus) button.focus({ preventScroll: true });
      } else {
        action.textContent = "Manage containers access required to edit.";
      }
    }

    async function load(focus = false) {
      summary.textContent = "Loading window…";
      action.querySelector("button")?.setAttribute("aria-disabled", "true");
      try {
        // A previous view may still be saving this connection.
        await workloadMaintenanceSaves.get(id);
      } catch {
        // Read the persisted window even if the previous write failed.
      }
      if (!root.isConnected) return;
      try {
        const response = await api(path);
        if (!root.isConnected) return;
        window = readWorkloadMaintenanceWindow(response);
        showSummary(focus);
      } catch (error) {
        if (!root.isConnected || error instanceof AuthenticationRequired) return;
        summary.textContent = "Could not load the maintenance window.";
        action.innerHTML = '<button type="button" class="btn">Retry</button>';
        const button = action.querySelector("button");
        button.addEventListener("click", () => {
          if (!button.hasAttribute("aria-disabled")) void load(true);
        });
        if (focus) button.focus({ preventScroll: true });
      }
    }

    function edit() {
      readMode.hidden = true;
      editor.innerHTML = workloadMaintenanceForm(window);
      const form = editor.querySelector("form");
      const { start, end } = form.elements;
      const zone = form.querySelector("#maintenance-window-zone");
      const nextDay = form.querySelector("[data-maintenance-next-day]");
      const notice = form.querySelector("[data-maintenance-error]");
      const save = form.querySelector("[data-maintenance-save]");
      const clear = form.querySelector("[data-maintenance-clear]");
      const cancel = form.querySelector("[data-maintenance-cancel]");
      let timezone = window?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

      function updateNextDay() {
        start.removeAttribute("aria-invalid");
        end.removeAttribute("aria-invalid");
        zone.querySelector("input").removeAttribute("aria-invalid");
        notice.hidden = true;
        nextDay.textContent = start.value && end.value && end.value < start.value ? "Ends the next day." : "";
      }

      async function saveWindow(value, button) {
        if (workloadMaintenanceSaves.has(id) || !canManageDockerConnection(id)) return;
        const label = button.textContent;
        const fieldset = form.querySelector("fieldset");
        fieldset.disabled = true;
        for (const control of [save, clear, cancel].filter(Boolean)) control.setAttribute("aria-disabled", "true");
        button.textContent = "Saving…";
        notice.hidden = true;
        const pending = api(path, { method: "PUT", body: JSON.stringify({ window: value }) });
        workloadMaintenanceSaves.set(id, pending);
        try {
          const response = await pending;
          if (!root.isConnected) return;
          window = readWorkloadMaintenanceWindow(response);
          showSummary(true);
        } catch (error) {
          if (root.isConnected && !(error instanceof AuthenticationRequired)) {
            notice.textContent = error.status && error.status < 500 ? error.message : "Could not save the maintenance window. Try again.";
            notice.hidden = false;
            button.focus({ preventScroll: true });
          }
        } finally {
          workloadMaintenanceSaves.delete(id);
          fieldset.disabled = false;
          for (const control of [save, clear, cancel].filter(Boolean)) control.removeAttribute("aria-disabled");
          button.textContent = label;
        }
      }

      form.addEventListener("input", updateNextDay);
      zone.addEventListener("valuechange", ({ detail }) => {
        timezone = detail.value;
        updateNextDay();
      });
      form.addEventListener("submit", event => {
        event.preventDefault();
        const zoneInput = zone.querySelector("input");
        if (start.value === end.value || !timezone || zoneInput.value !== timezone) {
          const invalid = start.value === end.value ? end : zoneInput;
          invalid.setAttribute("aria-invalid", "true");
          notice.textContent = invalid === end ? "Choose an end time that differs from the start time." : "Choose a time zone from the list.";
          notice.hidden = false;
          invalid.focus();
          return;
        }
        void saveWindow({ start: start.value, end: end.value, timezone }, save);
      });
      clear?.addEventListener("click", () => void saveWindow(null, clear));
      cancel.addEventListener("click", () => {
        if (!workloadMaintenanceSaves.has(id)) showSummary(true);
      });
      updateNextDay();
      start.focus({ preventScroll: true });
    }

    void load();
  }

  function workloadAutoUpdateResultLabel(enrollment) {
    const labels = {
      updated: "Updated", failed: "Update failed", skipped: "Skipped",
      blocked: "Blocked", current: "Tag current", pending: "Waiting for a check", deferred: "Deferred until maintenance",
      updating: "Updating…", unavailable: "Unavailable", error: "Update failed",
    };
    return Object.hasOwn(labels, enrollment.status) ? labels[enrollment.status] : "Waiting for a check";
  }

  const autoUpdateAttemptTime = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });

  function workloadAutoUpdateAttemptTime(value) {
    if (!value) return "—";
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "—";
    return `<time datetime="${html(value)}" title="${html(formatTime(value, true))}">${html(autoUpdateAttemptTime.format(date))}</time>`;
  }

  function workloadAutoUpdateList(connection, available = false) {
    const entry = workloadAutoUpdates.get(connection.id);
    const status = entry?.status;
    const items = state.workloads.filter(item => item.connection_id === connection.id);
    const observed = new Map(items.map(item => [item.uid, item]));
    const enrolled = Object.entries(status?.enrolled || {}).map(([id, enrollment]) => ({
      id, item: observed.get(id), name: observed.get(id)?.name || enrollment.name || id.slice(0, 12), enrollment,
    }));
    const eligible = status?.available ? items.filter(item => !workloadAutoUpdateEnrollment(status, item.uid) && !workloadAutoUpdateEnrollmentBlock(item, true))
      .map(item => ({ id: item.uid, item, name: item.name })) : [];
    const rows = (available ? eligible : enrolled).sort((a, b) => a.name.localeCompare(b.name));
    const summary = entry?.loadError ? "Could not refresh auto-updates. Runwake will retry." : !status ? "Loading enrollment…"
      : !status.available ? status.reason || "Auto-updates unavailable."
      : !status.schedule_enabled && enrolled.length ? "Enrolled containers are paused while hourly checks are off." : "";
    const base = `#/workloads?view=automation&connection=${encodeURIComponent(connection.id)}`;
    return `<div class="fleet-roster-heading"><h3>Container enrollment</h3>
      <nav class="fleet-roster-filter" aria-label="Enrollment">
        <a href="${html(base)}" ${!available ? 'aria-current="page"' : ""}>Enrolled${status ? ` (${enrolled.length})` : ""}</a>
        <a href="${html(base)}&amp;enroll=1" ${available ? 'aria-current="page"' : ""}>Eligible${status ? ` (${eligible.length})` : ""}</a>
      </nav></div>
      ${summary ? `<p class="fleet-roster-note" role="status">${html(summary)}</p>` : ""}
      ${rows.length ? `<div class="fleet-table-scroll" role="region" aria-label="Container enrollment" tabindex="0">
      <table class="data-table fleet-table enrollment-table" aria-label="${available ? "Eligible" : "Enrolled"} containers">
        <colgroup><col><col><col class="result-col">${available ? "" : '<col class="checked-col">'}<col class="action-col"></colgroup>
        <thead><tr><th scope="col">Container</th><th scope="col">Tracked image</th><th scope="col">${available ? "Schedule" : "Result"}</th>${available ? "" : '<th scope="col">Last attempt</th>'}<th scope="col">Actions</th></tr></thead>
        <tbody>${rows.map(({ id, name, item, enrollment }) => {
          const reference = enrollment?.reference || item?.images?.[0] || "Unknown";
          const result = enrollment ? workloadAutoUpdateResultLabel(enrollment) : status.schedule_enabled ? "Hourly" : "Paused";
          return `<tr><th scope="row"><span class="fleet-cell" title="${html(name)}${item ? "" : " · Outside current inventory"}"><strong><bdi>${html(name)}</bdi></strong>${item ? "" : " · Outside current inventory"}</span></th>
            <td><code class="fleet-cell" title="${html(reference)}">${html(reference)}</code></td>
            <td title="${html(result)}">${html(result)}</td>${available ? "" : `<td>${workloadAutoUpdateAttemptTime(enrollment.last_attempt_at)}</td>`}
            <td><button type="button" class="table-text-action" data-action="${enrollment ? "manage-enrolled-auto-update" : "manage-container-auto-updates"}" data-connection="${html(connection.id)}" data-container="${html(id)}" aria-label="${enrollment ? "Manage auto-updates" : "Enroll"} for ${html(name)}">${enrollment ? "Manage…" : "Enroll…"}</button></td>
          </tr>`;
        }).join("")}</tbody></table></div>` : status ? `<p class="fleet-empty">${available ? "No eligible containers on this connection." : "No enrolled containers. Choose Eligible to enroll a workload."}</p>` : ""}`;
  }

  function updateWorkloadAutoUpdateControls() {
    const root = document.getElementById("workload-auto-updates");
    if (!root) return;
    const connection = dockerConnection(root.dataset.connection);
    if (!connection) return;
    const rows = root.querySelector("[data-auto-update-rows]");
    const markup = workloadAutoUpdateList(connection, state.route.params.get("enroll") === "1");
    if (rows.dataset.markup === markup) return;
    const scroller = rows.querySelector(".fleet-table-scroll");
    const scrollLeft = scroller?.scrollLeft || 0;
    const focused = rows.contains(document.activeElement) ? document.activeElement : null;
    rows.dataset.markup = markup;
    rows.innerHTML = markup;
    const nextScroller = rows.querySelector(".fleet-table-scroll");
    if (nextScroller) nextScroller.scrollLeft = scrollLeft;
    if (focused) {
      const next = focused === scroller ? nextScroller : [...rows.querySelectorAll("button, a")].find(el => focused.href ? el.href === focused.href : el.dataset.container === focused.dataset.container);
      (next || rows.querySelector('[aria-current="page"]'))?.focus({ preventScroll: true });
    }
  }

  function applyWorkloadAutoUpdateStatus(entry, status) {
    const previous = entry.status;
    entry.status = status;
    if (state.route?.path !== "/workloads") return;
    updateWorkloadAutoUpdateControls();
    if (previous?.available !== status?.available || previous?.schedule_enabled !== status?.schedule_enabled
      || JSON.stringify(Object.keys(previous?.enrolled || {})) !== JSON.stringify(Object.keys(status?.enrolled || {}))) {
      scheduleWorkloadView();
    }
  }

  async function loadWorkloadAutoUpdates(connection) {
    const entry = workloadAutoUpdates.get(connection.id);
    if (!entry || entry.reading || entry.writing) return;
    const controller = new AbortController();
    entry.reading = controller;
    try {
      const status = await api(workloadAutoUpdatePath(connection.id), { signal: controller.signal });
      if (controller.signal.aborted) return;
      const previous = entry.status;
      entry.loadError = false;
      applyWorkloadAutoUpdateStatus(entry, status);
      const enrollmentMoved = previous && Object.keys(previous.enrolled || {}).some(id => !workloadAutoUpdateEnrollment(status, id))
        && Object.entries(status.enrolled || {}).some(([id, record]) => record.last_attempt_at && !workloadAutoUpdateEnrollment(previous, id));
      if (enrollmentMoved && state.route?.path === "/workloads") refreshWorkloads([connection.id], { afterMutation: true });
    } catch (error) {
      if (controller.signal.aborted || error instanceof AuthenticationRequired) return;
      entry.loadError = true;
      if (error.status === 404) applyWorkloadAutoUpdateStatus(entry, null);
      else updateWorkloadAutoUpdateControls();
    } finally {
      if (entry.reading === controller) entry.reading = null;
    }
  }

  function stopWorkloadAutoUpdatePolling() {
    if (workloadAutoUpdatePoll) clearInterval(workloadAutoUpdatePoll.timer);
    workloadAutoUpdatePoll = null;
    for (const entry of workloadAutoUpdates.values()) {
      entry.reading?.abort();
      entry.reading = null;
    }
  }

  function startWorkloadAutoUpdatePolling(connections = state.connections.filter(directDockerConnection)) {
    stopWorkloadAutoUpdatePolling();
    const revisions = new Map(state.connections.filter(directDockerConnection).map(connection => [connection.id, connection.updated_at]));
    for (const [id, entry] of workloadAutoUpdates) {
      if (!revisions.has(id) || revisions.get(id) !== entry.updatedAt) workloadAutoUpdates.delete(id);
    }
    for (const connection of connections) {
      if (!workloadAutoUpdates.has(connection.id)) workloadAutoUpdates.set(connection.id, { updatedAt: connection.updated_at });
    }
    if (!connections.length) return;
    const poll = { busy: false };
    const refresh = async () => {
      if (poll.busy || document.hidden) return;
      poll.busy = true;
      const queue = [...connections];
      const run = async () => {
        while (poll === workloadAutoUpdatePoll && queue.length) await loadWorkloadAutoUpdates(queue.shift());
      };
      try {
        await Promise.all(Array.from({ length: Math.min(connections.length, 4) }, run));
      } finally {
        poll.busy = false;
      }
    };
    poll.timer = setInterval(refresh, WORKLOAD_AUTO_UPDATE_POLL_MS);
    workloadAutoUpdatePoll = poll;
    void refresh();
  }

  function showAutoUpdateHourlyChecks(connectionID) {
    if (modalRoot.childElementCount) closeModal();
    if (workloadArea() !== "automation" || document.getElementById("workload-auto-updates")?.dataset.connection !== connectionID) {
      navigate(`/workloads?view=automation&connection=${encodeURIComponent(connectionID)}`);
      return;
    }
    requestAnimationFrame(() => document.querySelector("#workload-image-schedule-rows button")?.focus());
  }

  function autoUpdateDialogSelection(action, target) {
    if (action === "manage-selected-auto-updates") {
      const items = selectedWorkloadItems();
      const connection = items.length === state.selectedWorkloads.size && items.length <= WORKLOAD_SELECTION_LIMIT && workloadAutoUpdateSelection(items);
      return connection ? { connection, items } : null;
    }
    const connection = dockerConnection(target.dataset.connection);
    const uid = target.dataset.container;
    if (!connection || !directDockerConnection(connection) || !/^[a-f0-9]{64}$/.test(uid || "")) return null;
    const item = observedDockerImageUpdateItem(connection.id, uid);
    const enrollment = workloadAutoUpdateEnrollment(workloadAutoUpdates.get(connection.id)?.status, uid);
    if (!item && !enrollment) return null;
    return { connection, items: [item || { uid, name: enrollment.name || uid.slice(0, 12) }] };
  }

  function showWorkloadAutoUpdateConfirmation(action, trigger) {
    const selection = autoUpdateDialogSelection(action, trigger);
    if (!selection) return toast("Select Docker containers on one Direct Docker connection.", "error");
    const { connection, items } = selection;
    const entry = workloadAutoUpdates.get(connection.id);
    const status = entry?.status;
    if (!status || entry.writing) return toast(entry?.loadError
      ? "Could not load auto-updates. Runwake will retry." : "Auto-update status is being refreshed. Try again shortly.", "error");
    const enrolled = items.filter(item => workloadAutoUpdateEnrollment(status, item.uid));
    const unenrolled = items.filter(item => !workloadAutoUpdateEnrollment(status, item.uid));
    const enableBlock = status.available ? unenrolled.map(item => workloadAutoUpdateEnrollmentBlock(item, true)).find(Boolean)
      : status.reason || "Auto-updates are unavailable on this connection.";
    const canEnable = unenrolled.length > 0 && !enableBlock;
    const unavailable = !status.available ? status.reason || "Auto-updates are unavailable on this connection." : "";
    const enableCopy = status.schedule_enabled
      ? "Runwake can replace these containers when it finds a new build of their current image tag. Replacements follow this connection’s maintenance window, if set, and can interrupt service."
      : "Hourly checks are off. Runwake will save enrollment as paused. Once hourly checks are on, replacements can start during this connection’s maintenance window, if set, and can interrupt service.";
    const list = (targets, text) => targets.length ? `<div><strong>${text}</strong><ul class="docker-auto-update-targets">${targets.map(item => {
      const record = workloadAutoUpdateEnrollment(status, item.uid);
      const reference = record?.reference || workloadImageReference(item).reference;
      const latest = record ? [workloadAutoUpdateResultLabel(record), record.last_attempt_at && workloadImageScheduleTime(record.last_attempt_at), html(record.detail || "")].filter(Boolean).join(" · ") : "";
      return `<li><bdi>${html(item.name)}</bdi>${reference ? ` <code>${html(reference)}</code>` : ""}${item.platform ? "" : ` · Outside current inventory (<code>${html(item.uid.slice(0, 12))}</code>)`}${latest ? `<p>${latest}</p>` : ""}</li>`;
    }).join("")}</ul></div>` : "";
    const selectionTrigger = trigger.closest(".log-menu-field")?.querySelector(".log-menu-trigger");
    const rowTrigger = trigger.closest(".workload-action-menu")?.querySelector(".connection-menu-trigger");
    if (selectionTrigger) closeLogMenus(true);
    (rowTrigger || selectionTrigger || trigger).focus({ preventScroll: true });
    showModal(`<div class="modal-header">
        <div><h2 class="modal-title">Manage auto-updates</h2><p class="modal-copy"><bdi>${html(connection.name)}</bdi></p></div>
        <button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button>
      </div>
      <div class="modal-body docker-update-body">
        ${unenrolled.length ? `<p id="auto-update-impact" class="docker-update-source">${html(canEnable ? enableCopy : enableBlock)}</p>` : ""}
        ${!unenrolled.length && unavailable ? `<p id="auto-update-impact" class="docker-update-source">${html(unavailable)}</p>` : ""}
        ${list(unenrolled, "Auto-updates off")}
        ${list(enrolled, status.available && status.schedule_enabled ? "Auto-updates on" : "Auto-updates paused")}
        ${enrolled.length ? '<p class="docker-update-source">Turning off auto-updates removes enrollment for the listed containers.</p>' : ""}
        ${!status.schedule_enabled && (status.available || enrolled.length) ? `<div><button type="button" class="table-text-action" data-action="show-auto-update-hourly-checks" data-connection="${html(connection.id)}">Manage hourly checks</button></div>` : ""}
        <div class="notice error" role="alert" data-auto-update-error hidden></div>
      </div>
      <div class="modal-footer docker-auto-update-footer">
        <button type="button" class="btn" data-action="close-modal" autofocus>${canEnable || enrolled.length ? "Cancel" : "Close"}</button>
        ${enrolled.length ? '<button type="button" class="btn" data-auto-update-disable>Turn off auto-updates</button>' : ""}
        ${canEnable ? '<button type="button" class="btn primary" data-auto-update-enable>Enable auto-updates</button>' : ""}
      </div>`, "confirm-modal docker-update-modal docker-auto-update-modal");
    const dialog = modalRoot.querySelector(".docker-auto-update-modal");
    if (unenrolled.length || unavailable) dialog.setAttribute("aria-describedby", "auto-update-impact");
    dialog.querySelector("[data-auto-update-enable]")?.addEventListener("click", () => void saveWorkloadAutoUpdates(connection, unenrolled, true, dialog, status));
    dialog.querySelector("[data-auto-update-disable]")?.addEventListener("click", () => void saveWorkloadAutoUpdates(connection, enrolled, false, dialog, status));
    dialog.querySelector("[autofocus]").focus();
  }

  async function saveWorkloadAutoUpdates(connection, items, enabled, dialog, preview) {
    const entry = workloadAutoUpdates.get(connection.id);
    if (!entry || entry.writing) return;
    // A poll or replacement can change the batch while the dialog is open.
    const stale = !entry.status || (enabled && (!entry.status.available || entry.status.schedule_enabled !== preview.schedule_enabled))
      || items.some(item => {
        if (Boolean(workloadAutoUpdateEnrollment(entry.status, item.uid)) === enabled) return true;
        if (!enabled) return false;
        const current = observedDockerImageUpdateItem(connection.id, item.uid);
        return Boolean(workloadAutoUpdateEnrollmentBlock(current, true)) || current.name !== item.name || current.images?.[0] !== item.images?.[0];
      });
    const notice = dialog.querySelector("[data-auto-update-error]");
    const buttons = [...dialog.querySelectorAll("[data-auto-update-enable], [data-auto-update-disable]")];
    const button = dialog.querySelector(enabled ? "[data-auto-update-enable]" : "[data-auto-update-disable]");
    const label = button.textContent;
    const showError = message => {
      notice.textContent = message;
      notice.hidden = false;
      notice.scrollIntoView({ block: "nearest" });
    };
    if (stale) {
      showError("Auto-update settings or container state changed. Close this dialog and review the current status.");
      return;
    }
    entry.reading?.abort();
    entry.reading = null;
    entry.writing = true;
    buttons.forEach(control => { control.disabled = true; });
    const cancel = dialog.querySelector("[autofocus]");
    cancel.focus({ preventScroll: true });
    button.textContent = "Saving…";
    notice.hidden = true;
    let reload = false;
    try {
      const status = await api(workloadAutoUpdatePath(connection.id), {
        method: "PUT", body: JSON.stringify({ container_ids: items.map(item => item.uid), enabled }),
      });
      if (workloadAutoUpdates.get(connection.id) === entry) {
        entry.loadError = false;
        applyWorkloadAutoUpdateStatus(entry, status);
      }
      if (modalRoot.contains(dialog)) closeModal();
      toast(enabled ? (status.schedule_enabled ? "Auto-updates enabled." : "Auto-updates enrolled and paused.") : "Auto-updates turned off.");
    } catch (error) {
      if (!(error instanceof AuthenticationRequired)) {
        reload = error.status === 409;
        const message = reload ? `${error.message} Close this dialog to review current enrollment.` : error.message;
        if (modalRoot.contains(dialog)) showError(message);
        else toast(message, "error");
      }
    } finally {
      entry.writing = false;
      buttons.forEach(control => { control.disabled = false; });
      button.textContent = label;
      if (reload && workloadAutoUpdates.get(connection.id) === entry && state.route?.path === "/workloads") {
        await loadWorkloadAutoUpdates(connection);
      }
    }
  }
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
  let workloadUpdateHistory = null;

  const updateHistoryOutcomes = {
    running: ["In progress", "info"],
    updated: ["Updated", "good"],
    deferred: ["Deferred", "other"],
    failed: ["Failed", "bad"],
    rolled_back: ["Rolled back", "warn"],
    incomplete: ["Recovery incomplete", "bad"],
    interrupted: ["Interrupted", "warn"],
  };
  const updateHistoryTriggers = { manual: "Manual", automatic: "Automatic" };

  function updateHistoryConnections() {
    return state.connections.filter(directDockerConnection).sort((a, b) => a.name.localeCompare(b.name));
  }

  function updateHistoryFilters(params) {
    const requested = params?.get("history_connection") || "";
    const trigger = params?.get("history_trigger");
    return {
      connection: updateHistoryConnections().some(connection => connection.id === requested) ? requested : "",
      failures: params?.get("history_failures") === "1",
      trigger: Object.hasOwn(updateHistoryTriggers, trigger) ? trigger : "",
    };
  }

  function updateHistoryReturnPath({ connection, failures, trigger }) {
    const params = new URLSearchParams({ update_history: "1" });
    if (connection) params.set("history_connection", connection);
    if (failures) params.set("history_failures", "1");
    if (trigger) params.set("history_trigger", trigger);
    return `/workloads?${params}`;
  }

  function writeUpdateHistoryRoute(filters) {
    const path = updateHistoryReturnPath(filters);
    state.route.params = new URLSearchParams(path.split("?")[1]);
    if (location.hash !== `#${path}`) history.replaceState(history.state, "", `#${path}`);
  }

  function workloadUpdateHistoryView() {
    const { connection, failures, trigger } = updateHistoryFilters(state.route?.params);
    const options = [["all", "All connections"], ...updateHistoryConnections().map(item => [`connection:${item.id}`, item.name])];
    const connectionPicker = resourcePicker("update-history-connection", "History connection", "All connections", options,
      connection ? `connection:${connection}` : "all");
    const triggerPicker = resourcePicker("update-history-trigger", "Trigger", "All triggers",
      [["all", "All triggers"], ...Object.entries(updateHistoryTriggers)], trigger || "all");
    return `<section id="workload-update-history" class="fleet-surface" aria-label="Update history">
      <div class="update-history-controls">
        ${connectionPicker}
        ${triggerPicker}
        <label class="update-history-failure-filter"><input type="checkbox" data-update-history-failures ${failures ? "checked" : ""}>Failures only</label>
        <button type="button" class="btn" data-update-history-refresh>Refresh history</button>
      </div>
      <div class="update-history-results fleet-table-scroll" tabindex="0" role="region" aria-label="Update attempts" hidden>
        <table class="data-table fleet-table history-table" aria-label="Update attempts">
          <colgroup><col class="time-col"><col class="trigger-col"><col class="workload-col"><col><col class="outcome-col"><col class="actions-col"></colgroup>
          <thead><tr>${["Time", "Trigger", "Workload", "Image change", "Outcome", "Actions"].map(label => `<th scope="col">${label}</th>`).join("")}</tr></thead>
          <tbody class="update-history-list"></tbody>
        </table>
      </div>
      <footer class="update-history-footer">
        <p data-update-history-notice role="status"></p>
        <button type="button" class="btn ghost small" data-update-history-more hidden>Load more</button>
      </footer>
    </section>`;
  }

  function updateHistoryDigestLabel(type) {
    if (type === "oci_config_digest") return "config digest";
    if (type === "docker_image_id") return "Docker image ID";
    return "digest";
  }

  const historyDayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });
  const historyClockFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

  function updateHistoryRows(attempts, returnPath, previousTime) {
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    let lastDay = previousTime ? new Date(previousTime).toDateString() : "";
    return attempts.map(attempt => {
      const date = new Date(attempt.started_at);
      const day = date.toDateString();
      let heading = "";
      if (day !== lastDay && Number.isFinite(date.getTime())) {
        const label = historyDayFormat.format(date);
        heading = day === today.toDateString() ? `Today · ${label}` : day === yesterday.toDateString() ? `Yesterday · ${label}` : label;
      }
      lastDay = day;
      return updateHistoryAttemptRow(attempt, returnPath, heading);
    }).join("");
  }

  function historyOutcome(attempt) {
    return Object.hasOwn(updateHistoryOutcomes, attempt.outcome)
      ? updateHistoryOutcomes[attempt.outcome] : ["Unknown outcome", "other"];
  }

  function historyWorkloadName(attempt) {
    return attempt.workload_name || attempt.container_id?.slice(0, 12) || "Unknown container";
  }

  function historyImageChange(attempt) {
    const previous = attempt.reference || "";
    const next = attempt.attempted_reference || "";
    if (!previous || !next || previous === next) return html(previous || next || "Unknown");
    const oldTag = /^([^@]+):([^/:@]+)$/.exec(previous);
    const newTag = /^([^@]+):([^/:@]+)$/.exec(next);
    if (oldTag && newTag && oldTag[1] === newTag[1]) {
      return `<span class="history-repo">${html(oldTag[1])}:</span><span>${html(oldTag[2])} → ${html(newTag[2])}</span>`;
    }
    return `${html(previous)} → ${html(next)}`;
  }

  function updateHistoryAttemptRow(attempt, returnPath, heading = "") {
    const [label, tone] = historyOutcome(attempt);
    const name = html(historyWorkloadName(attempt));
    const connection = html(attempt.connection_name || attempt.connection_id || "");
    const logs = updateHistoryLogsLink(attempt, returnPath);
    const date = new Date(attempt.started_at);
    const exactTime = html(formatTime(attempt.started_at, true));
    return `${heading ? `<tr class="history-day"><th colspan="6">${html(heading)}</th></tr>` : ""}
      <tr class="update-history-attempt" tabindex="-1">
        <td><time datetime="${html(attempt.started_at)}" aria-label="${exactTime}" title="${exactTime}">${Number.isFinite(date.getTime()) ? html(historyClockFormat.format(date)) : "—"}</time></td>
        <td>${attempt.trigger === "manual" ? "Manual" : "Automatic"}</td>
        <td><span class="fleet-cell" title="${name}${connection ? ` · ${connection}` : ""}"><strong><bdi>${name}</bdi></strong>${connection ? ` <small>· ${connection}</small>` : ""}</span></td>
        <td><code class="fleet-cell history-image" title="${html([attempt.reference, attempt.attempted_reference !== attempt.reference && attempt.attempted_reference].filter(Boolean).join(" → "))}">${historyImageChange(attempt)}</code></td>
        <td><span class="status ${tone}">${label}</span></td>
        <td><div class="fleet-row-actions"><button type="button" class="table-text-action" data-history-details="${html(attempt.id)}" aria-label="Update details for ${name}">Details</button>
          ${logs ? `<a class="table-text-action" href="${html(logs)}" aria-label="View logs for ${name}">View logs</a>` : '<span>Logs unavailable</span>'}</div></td>
      </tr>`;
  }

  function showUpdateHistoryDetails(attempt) {
    const [outcome] = historyOutcome(attempt);
    const fields = [
      ["Workload", historyWorkloadName(attempt)],
      ["Outcome", outcome],
      ["Detail", attempt.detail],
      ["Started", formatTime(attempt.started_at, true)],
      ["Finished", attempt.finished_at && formatTime(attempt.finished_at, true)],
      ["Trigger", attempt.trigger === "manual" ? "Manual" : "Automatic"],
      ["Connection", attempt.connection_name || attempt.connection_id],
      ["Connection status", attempt.connection_current === false && "Connection no longer current"],
      ["Compose project", attempt.compose_project],
      ["Previous reference", attempt.reference, true],
      ["Attempted reference", attempt.attempted_reference, true],
      [`Previous ${updateHistoryDigestLabel(attempt.previous_digest_type)}`, attempt.previous_digest, true],
      [`Attempted ${updateHistoryDigestLabel(attempt.attempted_digest_type)}`, attempt.attempted_digest, true],
      ["Container ID", attempt.container_id, true],
      ["Replacement container ID", attempt.replacement_container_id, true],
    ];
    showModal(`<div class="modal-header"><h2 class="modal-title">Update details</h2>
        <button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close" autofocus>×</button></div>
      <div class="modal-body"><dl class="history-detail-fields">${fields.filter(([,value]) => value).map(([label, value, code]) =>
        `<dt>${html(label)}</dt><dd>${code ? `<code>${html(value)}</code>` : html(value)}</dd>`).join("")}</dl></div>`, "history-details-modal");
  }

  function stopWorkloadUpdateHistoryRequest() {
    if (!workloadUpdateHistory?.request) return;
    workloadUpdateHistory.request.abort();
    workloadUpdateHistory.request = null;
  }

  function clearWorkloadUpdateHistory() {
    stopWorkloadUpdateHistoryRequest();
    workloadUpdateHistory = null;
  }

  function newUpdateHistoryPage(filters) {
    return { path: updateHistoryReturnPath(filters), attempts: [], cursor: "", loaded: false, error: "", request: null };
  }

  function updateHistoryEmptyMessage({ connection, failures, trigger }) {
    if (!connection && !failures && !trigger) return "No update attempts recorded yet. The next manual or automatic update will appear here.";
    const failed = failures ? "failed " : "";
    const triggerType = trigger ? `${trigger} ` : "";
    const scope = connection ? " for this connection" : "";
    return `No ${failed}${triggerType}update attempts${scope}.`;
  }

  function updateHistoryNotice(section, page, filters) {
    const notice = section.querySelector("[data-update-history-notice]");
    const more = section.querySelector("[data-update-history-more]");
    const refresh = section.querySelector("[data-update-history-refresh]");
    notice.textContent = page.error || (page.request ? "Loading update history…" : !page.loaded ? ""
      : !page.attempts.length ? updateHistoryEmptyMessage(filters)
      : `${page.attempts.length.toLocaleString()} ${page.attempts.length === 1 ? "attempt" : "attempts"} shown`);
    notice.classList.toggle("workload-image-schedule-error", Boolean(page.error));
    more.hidden = !page.cursor;
    more.setAttribute("aria-disabled", String(Boolean(page.request)));
    refresh.setAttribute("aria-disabled", String(Boolean(page.request)));
  }

  function showUpdateHistoryRows(section, page) {
    const list = section.querySelector(".update-history-list");
    list.innerHTML = updateHistoryRows(page.attempts, page.path);
    section.querySelector(".update-history-results").hidden = !page.attempts.length;
    section.querySelector(".update-history-results").scrollTop = 0;
  }

  async function loadWorkloadUpdateHistory(section, filters, append = false) {
    if (workloadUpdateHistory?.request) return;
    if (!append && workloadUpdateHistory?.path !== updateHistoryReturnPath(filters)) {
      workloadUpdateHistory = newUpdateHistoryPage(filters);
      showUpdateHistoryRows(section, workloadUpdateHistory);
    }
    const page = workloadUpdateHistory;
    if (!page || (append && !page.cursor)) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ limit: "25" });
    if (filters.connection) query.set("connection_id", filters.connection);
    if (filters.failures) query.set("failures_only", "true");
    if (filters.trigger) query.set("trigger", filters.trigger);
    if (append) query.set("cursor", page.cursor);
    page.error = "";
    page.request = controller;
    updateHistoryNotice(section, page, filters);
    try {
      const result = await api(`/api/v1/docker/update-history?${query}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!append) page.attempts = [];
      const previous = new Set(page.attempts.map(attempt => attempt.id));
      const added = (result.attempts || []).filter(attempt => !previous.has(attempt.id));
      const previousTime = page.attempts.at(-1)?.started_at;
      page.attempts.push(...added);
      page.cursor = result.next_cursor || "";
      page.loaded = true;
      if (!append) {
        showUpdateHistoryRows(section, page);
        return;
      }
      const list = section.querySelector(".update-history-list");
      const previousCount = page.attempts.length - added.length;
      list.insertAdjacentHTML("beforeend", updateHistoryRows(added, page.path, previousTime));
      section.querySelector(".update-history-results").hidden = !page.attempts.length;
      if (!page.cursor && document.activeElement === section.querySelector("[data-update-history-more]")) {
        const attempts = list.querySelectorAll(".update-history-attempt");
        (attempts[previousCount] || attempts[attempts.length - 1])?.focus();
      }
    } catch (error) {
      if (controller.signal.aborted || error instanceof AuthenticationRequired) return;
      page.error = append ? "Could not load more attempts. Try Load more again." : "Could not load update history. Use Refresh history to try again.";
    } finally {
      if (!controller.signal.aborted) {
        page.request = null;
        updateHistoryNotice(section, page, filters);
      }
    }
  }

  function bindWorkloadUpdateHistory() {
    const section = document.getElementById("workload-update-history");
    if (!section) return;
    const filters = updateHistoryFilters(state.route.params);
    section.addEventListener("click", event => {
      const button = event.target.closest("[data-history-details]");
      if (!button) return;
      const attempt = workloadUpdateHistory?.attempts.find(item => item.id === button.dataset.historyDetails);
      if (attempt) {
        button.focus({ preventScroll: true });
        showUpdateHistoryDetails(attempt);
      }
    });
    const applyFilters = () => {
      writeUpdateHistoryRoute(filters);
      stopWorkloadUpdateHistoryRequest();
      void loadWorkloadUpdateHistory(section, filters);
    };
    document.getElementById("update-history-connection")?.addEventListener("valuechange", ({ detail }) => {
      const selected = detail.value;
      if (typeof selected !== "string" || !selected) return;
      const connection = selected === "all" ? "" : selected.slice("connection:".length);
      if (filters.connection === connection) return;
      filters.connection = connection;
      applyFilters();
    });
    document.getElementById("update-history-trigger")?.addEventListener("valuechange", ({ detail }) => {
      const selected = detail.value;
      if (selected !== "all" && !Object.hasOwn(updateHistoryTriggers, selected)) return;
      const trigger = selected === "all" ? "" : selected;
      if (filters.trigger === trigger) return;
      filters.trigger = trigger;
      applyFilters();
    });
    section.querySelector("[data-update-history-failures]").addEventListener("change", ({ target }) => {
      filters.failures = target.checked;
      applyFilters();
    });
    section.querySelector("[data-update-history-refresh]").addEventListener("click", () => void loadWorkloadUpdateHistory(section, filters));
    section.querySelector("[data-update-history-more]").addEventListener("click", () => void loadWorkloadUpdateHistory(section, filters, true));
    if (state.route.restoreUpdateHistory && workloadUpdateHistory?.loaded && workloadUpdateHistory.path === updateHistoryReturnPath(filters)) {
      showUpdateHistoryRows(section, workloadUpdateHistory);
      updateHistoryNotice(section, workloadUpdateHistory, filters);
    } else {
      void loadWorkloadUpdateHistory(section, filters);
    }
  }
  function deploymentNodes(exclude = "") {
    return state.connections.filter(node => directDockerConnection(node) && node.access_mode === "manage" && node.id !== exclude);
  }

  function drawDeployments() {
    state.deploymentRouting = null;
    state.deploymentNFS = null;
    const actions = `<div class="deployment-page-actions">
      <button type="button" class="btn" id="jump-storage" hidden>Storage &amp; backups</button>
      <button type="button" class="btn" id="refresh-deployments">Refresh</button>
      ${deploymentNodes().length ? '<button type="button" class="btn primary" id="create-deployment" disabled>Deploy application</button>' : '<a class="btn" href="#/connections">Manage connections</a>'}
    </div>`;
    shell(`<section class="page workload-management-page">
      ${workloadAreaNavigation("deployments", actions)}
      <section class="fleet-surface" aria-label="Deployments">
        <div id="deployment-results" aria-live="polite">Loading deployments…</div></section>
      <div id="deployment-backups" tabindex="-1"></div></section>`, "workloads");
    document.getElementById("create-deployment")?.addEventListener("click", showDeploymentCreate);
    document.getElementById("refresh-deployments").addEventListener("click", () => refreshDeploymentList());
    document.getElementById("jump-storage").onclick = () => {
      const panel = document.getElementById("deployment-backups");
      panel.focus();
      panel.scrollIntoView({block:"start"});
    };
    void refreshDeploymentList(state.route.params.get("app") || "");
  }

  async function refreshDeploymentList(openID = "") {
    const results = document.getElementById("deployment-results");
    if (!results) return;
    const refresh = document.getElementById("refresh-deployments");
    if (refresh.disabled) { results.dataset.refreshAgain = "1"; return; }
    refresh.disabled = true;
    try {
      const response = await api("/api/v1/deployments");
      const deployments = response.deployments.filter(item => item.status !== "retired");
      if (!results.isConnected) return;
      state.deploymentRouting = response.routing || null;
      state.deploymentNFS = response.storage_enabled ? new Set(deployments.map(item => item.nfs_volume).filter(Boolean)) : null;
      results.innerHTML = deployments.length ? deploymentTable(deployments)
        : response.storage_enabled ? "<p>No deployments yet.</p>"
        : `<div class="fleet-empty"><strong>No deployments yet</strong><p>${deploymentNodes().length ? "Deploy a public container image to get started." : "Add a direct Docker or Podman connection with Manage containers access to deploy an application."}</p></div>`;
      const panel = document.getElementById("deployment-backups");
      const jump = document.getElementById("jump-storage");
      if (jump) jump.hidden = !response.storage_enabled;
      if (response.storage_enabled) loadStorage(panel);
      else panel.innerHTML = deploymentBackups(response.backups);
      if (openID) {
        const item = deployments.find(row => row.id === openID);
        if (item) showDeploymentDetails(item);
      }
      results.onclick = event => {
        const button = event.target.closest("[data-deployment]");
        const item = button && deployments.find(row => row.id === button.dataset.deployment);
        if (item) button.hasAttribute("data-move") ? showDeploymentMove(item) : showDeploymentDetails(item);
      };
    } catch (error) {
      if (results.isConnected) results.textContent = `Could not load deployments. ${error.message} Use Refresh to try again.`;
    } finally {
      refresh.disabled = false;
      const create = results.isConnected && document.getElementById("create-deployment");
      if (create) create.disabled = false;
      if (results.isConnected && results.dataset.refreshAgain) {
        delete results.dataset.refreshAgain;
        void refreshDeploymentList();
      }
    }
  }

  function backupTime(value) {
    return value ? `<time datetime="${html(value)}">${html(formatTime(value, true))}</time>` : "—";
  }

  function backupStatus(item, failure = "Backup failed") {
    const labels = {ok: "Up to date", failed: failure, unavailable: "Unavailable"};
    const flags = item.status === "ok" && item.overdue
      ? ["overdue"] : [item.status, ...(item.overdue ? ["overdue"] : [])];
    return flags.map(flag => `<span class="deployment-status" data-status="${html(flag)}">${labels[flag] || "Overdue"}</span>`).join("");
  }

  function deploymentBackups(items) {
    if (!Array.isArray(items)) return "";
    const volumes = items.filter(item => item.name);
    return `<section class="fleet-surface deployment-backups" aria-labelledby="deployment-backup-heading">
      <header class="fleet-heading"><div><h2 id="deployment-backup-heading">Storage &amp; backups</h2><p>Operator-managed volumes</p></div></header>
      ${volumes.length ? `<div class="fleet-table-scroll" role="region" aria-labelledby="deployment-backup-heading" tabindex="0"><table class="data-table fleet-table deployment-backup-table">
        <thead><tr><th scope="col">Volume</th><th scope="col">Node</th><th scope="col">Schedule</th><th scope="col">Last backup</th><th scope="col">Last verified restore</th><th scope="col">Status</th></tr></thead>
        <tbody>${volumes.map(item => `<tr><th scope="row">${html(item.name)}</th><td>${html(item.node || "—")}</td><td>${item.node ? "Hourly" : "—"}</td>
          <td>${backupTime(item.last_backup)}</td><td>${backupTime(item.last_verified)}</td><td><div class="deployment-backup-status">${backupStatus(item)}</div></td></tr>`).join("")}</tbody>
      </table></div>` : '<p class="fleet-empty">Backup status unavailable.</p>'}
    </section>`;
  }

  function deploymentStatus(item) {
    switch (item.status) {
      case "reserving": return "Reserving URL";
      case "suspending": return "Draining requests";
      case "route_pending": return "Route pending";
      default: return String(item.status || "unknown").replaceAll("_", " ");
    }
  }

  function deploymentWorkload(item) {
    return { connection_id: item.connection_id, kind: "Container", name: item.container_name || item.container_id };
  }

  function deploymentTable(items) {
    const routes = items.some(item => item.route);
    return `<div class="fleet-table-scroll" role="region" aria-label="Deployments" tabindex="0"><table class="data-table fleet-table deployment-table">
      <thead><tr><th scope="col">Application</th><th scope="col">Last state</th><th scope="col">Node</th><th scope="col">Image</th>${routes ? '<th scope="col">Stable URL</th>' : ""}<th scope="col">Actions</th></tr></thead>
      <tbody>${items.map(item => `<tr><th scope="row"><button type="button" class="table-text-action" data-deployment="${html(item.id)}" title="${html(item.name)}">${html(item.name)}</button></th>
        <td><span class="deployment-status" data-status="${html(item.status)}">${html(deploymentStatus(item))}</span></td>
        <td><span class="fleet-cell" title="${html(connectionName(item.connection_id))}">${html(connectionName(item.connection_id))}</span></td>
        <td><code class="fleet-cell" title="${html(item.image)}">${html(item.image)}</code></td>
        ${routes ? `<td>${deploymentRouteLink(item.route) || "—"}</td>` : ""}
        <td><div class="fleet-row-actions">${item.container_id ? `<a class="table-text-action" href="#/activity?${html(activityQuery(deploymentWorkload(item), {view:"overview"}))}">Workload</a>` : ""}${deploymentCanMove(item) ? `<button type="button" class="table-text-action" data-move data-deployment="${html(item.id)}" aria-label="Move ${html(item.name)}">Move</button>` : ""}</div></td></tr>`).join("")}</tbody></table></div>`;
  }

  function deploymentRouteLink(route) {
    if (!route?.hostname || !/^[a-z0-9.-]+$/i.test(route.hostname)) return "";
    const url = "https://" + route.hostname;
    if (!["active", "maintenance"].includes(route.status)) return html(url);
    return `<a class="deployment-url" href="${html(url)}" title="${html(url)}" target="_blank" rel="noopener noreferrer">${html(url)}</a>`;
  }

  function deploymentTargets(item) {
    if (item.nfs_volume) return [];
    const nodes = deploymentNodes(item.connection_id);
    if (!item.route) return nodes;
    const routing = state.deploymentRouting;
    if (item.route.status !== "active" || !routing?.connection_ids?.includes(item.connection_id) ||
        item.host_port < routing.port_min || item.host_port > routing.port_max) return [];
    return nodes.filter(node => routing.connection_ids.includes(node.id));
  }

  function deploymentCanMove(item) {
    return item.status === "running" && deploymentNodes().some(node => node.id === item.connection_id) && deploymentTargets(item).length > 0;
  }

  function deploymentFact(label, value) {
    return `<dt>${html(label)}</dt><dd>${html(String(value || "—"))}</dd>`;
  }

  function showDeploymentDetails(item) {
    const request = deploymentWorkload(item);
    const canStart = item.nfs_volume && item.container_id && item.status === "running" && !item.pending;
    const placement = location => [
      connectionName(location.connection_id),
      location.container_id && `Container ${location.container_id}`,
      location.volume_name && `Volume ${location.volume_name}`,
    ].filter(Boolean).join(" · ");
    showModal(`<div class="modal-header"><h2 class="modal-title">${html(item.name)}</h2></div><div class="modal-body">
      <dl class="deployment-facts">${deploymentFact("Last recorded state", deploymentStatus(item))}${deploymentFact("Current node", connectionName(item.connection_id))}${item.container_id ? deploymentFact("Container", item.container_id) : ""}${deploymentFact("Image", item.image)}
      ${deploymentFact("TCP port", item.host_port ? `${item.host_port} → ${item.container_port}` : "Unpublished")}${deploymentFact("Data mount", item.volume_path || "None")}${item.nfs_volume ? deploymentFact("NFS volume", item.nfs_volume) : item.volume_name ? deploymentFact("Volume name", item.volume_name) : ""}
      ${item.route ? `<dt>Stable URL</dt><dd>${deploymentRouteLink(item.route)}</dd>${deploymentFact("Route status", item.route.status)}` : ""}
      ${item.pending ? deploymentFact("Pending placement", placement(item.pending)) : ""}${(item.retained || []).map(location => deploymentFact("Retained placement", placement(location))).join("")}</dl>
      ${item.message ? `<p class="notice">${html(item.message)}</p>` : ""}
      ${item.nfs_volume ? `<p class="hint">NFS pins this application to its current node and disables automatic restarts.${canStart ? " After a reboot, use Start if stopped to check the mount before startup." : ""}${item.status === "failed" ? " Check the mount in Storage &amp; backups. Remove this failed deployment to release the volume before trying again." : ""}</p>` : item.status === "running" && !deploymentCanMove(item) ? `<p class="hint">${item.route ? "Moving requires an active route, an allowed host port and two managed nodes configured for Routebell." : "Moving requires Manage containers access on the current node and another direct Docker or Podman connection."}</p>` : ""}
      ${canStart ? '<button type="button" class="btn small" id="detail-start">Start if stopped</button><p class="deployment-feedback" role="status"></p>' : ""}
      ${item.status === "route_pending" && item.route && !item.pending ? '<button type="button" class="btn small" id="detail-retry-route">Retry route</button><p class="deployment-feedback" role="status"></p>' : ""}
      ${deploymentCanRetire(item) ? '<details class="deployment-more"><summary>More actions</summary><button type="button" class="btn danger small" id="detail-retire">Remove application</button></details>' : ""}
      ${item.container_id ? `<div class="deployment-links"><a href="#/activity?${html(activityQuery(request, {view:"overview"}))}">Open workload</a><a href="#/activity?${html(activityQuery(request))}">Open logs</a></div>` : ""}</div>
      <div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Close</button>${deploymentCanMove(item) ? '<button type="button" class="btn primary" id="detail-move">Move application</button>' : ""}</div>`, "deployment-modal");
    modalRoot.querySelectorAll(".deployment-links a").forEach(link => link.addEventListener("click", closeModal));
    modalRoot.querySelector("#detail-start")?.addEventListener("click", async event => {
      const button = event.currentTarget;
      const feedback = button.nextElementSibling;
      const report = (message, failed = false) => {
        if (button.isConnected) feedback.textContent = message;
        else toast(message, failed ? "error" : undefined);
      };
      button.disabled = true;
      feedback.textContent = "Checking the NFS mount and application…";
      try {
        const result = await api(`/api/v1/deployments/${encodeURIComponent(item.id)}/start`, {
          method:"POST", body:JSON.stringify({generation:item.generation, container_id:item.container_id}),
        });
        report(result.started ? `Started ${item.name}.` : `${item.name} is already running.`);
      } catch (error) {
        if (!(error instanceof AuthenticationRequired)) report(error.message, true);
      } finally {
        button.disabled = false;
        void refreshDeploymentList();
      }
    });
    modalRoot.querySelector("#detail-retry-route")?.addEventListener("click", async event => {
      const button = event.currentTarget;
      const feedback = button.nextElementSibling;
      button.disabled = true;
      feedback.textContent = "Updating route…";
      try {
        const updated = await api(`/api/v1/deployments/${encodeURIComponent(item.id)}/route/retry`, {method:"POST", body:JSON.stringify({generation:item.generation})});
        if (button.isConnected) showDeploymentDetails(updated);
      } catch (error) {
        feedback.textContent = error.message;
      } finally {
        button.disabled = false;
        void refreshDeploymentList();
      }
    });
    modalRoot.querySelector("#detail-retire")?.addEventListener("click", () => showDeploymentRetire(item));
    modalRoot.querySelector("#detail-move")?.addEventListener("click", () => showDeploymentMove(item));
  }

  function deploymentPicker(nodes, label) {
    return resourcePicker("deployment-node", label, "Choose a node", nodes.map(node => [node.id, node.name]), nodes[0].id, true);
  }

  function deploymentForm(title, body, submit, confirm = false) {
    showModal(`<form class="deployment-form" autocomplete="off"><header class="modal-header"><h2 class="modal-title">${html(title)}</h2></header>
      <div class="modal-body deployment-fields">${body}<p class="deployment-feedback" role="status"></p></div>
      <footer class="modal-footer"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="submit" class="btn primary">${html(submit)}</button></footer></form>`, `deployment-modal${confirm ? " confirm-modal" : ""}`);
    return modalRoot.querySelector("form");
  }

  function deploymentSubmit(form, busy, handler) {
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const submit = form.querySelector('[type="submit"]');
      if (!submit || submit.disabled) return;
      const feedback = form.querySelector('[role="status"]');
      submit.disabled = true;
      feedback.textContent = busy;
      const dismiss = form.querySelector('[data-action="close-modal"]');
      dismiss.textContent = "Close";
      try { await handler(); }
      catch (error) {
        if (form.isConnected) {
          feedback.textContent = error.message;
          feedback.scrollIntoView({block:"nearest"});
        } else if (!(error instanceof AuthenticationRequired)) toast(error.message, "error");
      }
      finally {
        submit.disabled = false;
        if (submit.type === "submit") dismiss.textContent = "Cancel";
      }
    });
  }

  function deploymentEnvironment(form) {
    const env = Object.create(null);
    for (const row of form.querySelectorAll(".deployment-variable")) {
      const key = row.querySelector('[name="env_key"]').value.trim();
      if (Object.hasOwn(env, key)) throw new Error("Use a unique name for each environment variable.");
      env[key] = row.querySelector('[name="env_value"]').value;
    }
    return env;
  }

  function deploymentStorageOptions(snapshot, connectionID, attached) {
    const node = snapshot?.nodes?.find(item => connectionID && item.connection_id === connectionID);
    if (!node || snapshot.busy) return {create:false, volumes:[], hint:!snapshot ? "NFS unavailable. Refresh deployments and try again."
      : !node ? "NFS is unavailable on this node." : "Storage is busy. Refresh deployments when the operation finishes."};
    const volumes = (snapshot.volumes || []).filter(volume => volume.node === node.id && volume.profile === "nfs" &&
      volume.name !== "vaultwarden" && volume.state === "ready" && !attached.has(volume.name));
    const create = node.available > 0;
    return {create, volumes, hint:!create ? "No free slots for new volumes on this node." : !volumes.length ? "No unattached NFS volumes are ready on this node." : ""};
  }

  function deploymentStorageFields(enabled) {
    return `<div class="deployment-storage">
      <fieldset class="storage-schedule"><legend>Storage</legend>
        <label><input type="radio" name="storage" value="none" checked>None</label>
        <label><input type="radio" name="storage" value="local">Local volume</label>
        ${enabled ? `<label><input type="radio" name="storage" value="existing" disabled>Existing NFS</label>
        <label><input type="radio" name="storage" value="new" disabled>New NFS</label>` : ""}
      </fieldset>
      <p class="hint" aria-live="polite" id="deployment-storage-hint"></p>
      <div class="deployment-storage-fields" hidden>
        ${enabled ? `<div id="deployment-volume-picker" hidden></div>
        <label hidden>Volume name<input class="field" name="nfs_volume" disabled ${storageNameAttributes()}></label>` : ""}
        <label>Container path<input class="field" name="volume_path" required disabled placeholder="/data" pattern="/.+" title="Enter an absolute directory path inside the container." spellcheck="false"></label>
      </div>
      ${enabled ? `<div id="deployment-schedule" hidden>${storageSchedule("hourly")}</div>` : ""}
    </div>`;
  }

  function bindDeploymentStorage(form, attached) {
    const fields = form.elements;
    const node = form.querySelector("#deployment-node");
    const hint = form.querySelector("#deployment-storage-hint");
    const picker = form.querySelector("#deployment-volume-picker");
    let snapshot, options;
    function update() {
      const mode = fields.storage.value;
      const create = mode === "new";
      const existing = mode === "existing";
      form.querySelector(".deployment-storage-fields").hidden = fields.volume_path.disabled = mode === "none";
      if (attached) {
        fields.nfs_volume.closest("label").hidden = fields.nfs_volume.disabled = !create;
        picker.hidden = !existing;
        form.querySelector("#deployment-schedule").hidden = !create;
      }
      hint.textContent = mode === "local" ? "Runwake creates a named volume on the deployment node."
        : existing || create ? "Runwake mounts the volume before startup. NFS pins the app to this node and disables automatic restarts."
        : options?.hint || "";
    }
    function refresh(id) {
      options = deploymentStorageOptions(snapshot, id, attached);
      form.querySelector('[value="existing"]').disabled = !options.volumes.length;
      form.querySelector('[value="new"]').disabled = !options.create;
      const choices = options.volumes.map(volume => [volume.name, volume.name]);
      picker.innerHTML = choices.length ? resourcePicker("deployment-volume", "NFS volume", "Choose a volume", choices, "", true) : "";
      update();
      if ((fields.storage.value === "existing" && !choices.length) || (fields.storage.value === "new" && !options.create)) {
        hint.textContent = options.hint + " Choose another storage option or node.";
      }
    }
    form.querySelector(".deployment-storage fieldset").addEventListener("change", update);
    if (attached) {
      hint.textContent = "Checking NFS availability…";
      node.addEventListener("valuechange", event => refresh(event.detail.value));
      fields.nfs_volume.addEventListener("input", () => validateStorageName(fields.nfs_volume, snapshot, attached));
      api("/api/v1/storage").catch(() => null).then(result => {
        if (!form.isConnected) return;
        snapshot = result;
        refresh(node.value);
      });
    }
    return () => {
      const mode = fields.storage.value;
      if (mode === "none") return {};
      const volume_path = fields.volume_path.value.trim();
      if (!volume_path) throw new Error("Enter a container path.");
      if (mode === "local") return {volume_path};
      const available = deploymentStorageOptions(snapshot, node.value, attached);
      if (mode === "new") {
        if (!available.create) throw new Error(available.hint);
        return {volume_path, nfs_volume:fields.nfs_volume.value, nfs_create:true, nfs_schedule:fields.schedule.value};
      }
      const volume = picker.querySelector("#deployment-volume")?.value;
      if (!available.volumes.some(item => item.name === volume)) throw new Error("Choose an available NFS volume on this node.");
      return {volume_path, nfs_volume:volume};
    };
  }

  function showDeploymentCreate() {
    const nodes = deploymentNodes();
    if (!nodes.length) return;
    const routing = state.deploymentRouting;
    const form = deploymentForm("Deploy application", `
      <label>Application name<input autofocus class="field" name="name" required maxlength="63" pattern="[a-z0-9][a-z0-9\\-]*" title="Use lowercase letters, digits and hyphens." placeholder="e.g. web"></label>
      <label>Public image<input class="field" name="image" required placeholder="e.g. nginx:alpine" spellcheck="false"></label>
      ${deploymentPicker(nodes, "Deployment node")}
      ${routing ? `<div><label class="deployment-route-choice"><input type="checkbox" name="publish_route" aria-describedby="deployment-route-hint"> Publish a stable URL</label><p class="hint" id="deployment-route-hint"></p><output class="deployment-url-preview" id="deployment-route-preview"></output></div>` : ""}
      ${deploymentStorageFields(state.deploymentNFS)}
      <details><summary>Ports and environment</summary><div class="deployment-options">
        <fieldset class="deployment-ports"><legend>Published TCP port</legend><label>Host port<input type="number" class="field" name="host_port" min="1" max="65535"></label><label>Container port<input type="number" class="field" name="container_port" min="1" max="65535"></label></fieldset><p class="hint">Publishing a port makes it available on the host’s network interfaces. ${routing ? "Check firewall access on the deployment node." : "Configure external routes and firewall access separately."}</p>
        <div><div id="deployment-variables"></div><button class="btn small" type="button" id="add-variable">Add environment variable</button></div>
      </div></details>`, "Deploy");
    const storagePayload = bindDeploymentStorage(form, state.deploymentNFS);
    if (routing) {
      const fields = form.elements;
      const picker = form.querySelector("#deployment-node");
      const hint = form.querySelector("#deployment-route-hint");
      const preview = form.querySelector("#deployment-route-preview");
      const update = (node = picker.value) => {
        const eligible = routing.connection_ids?.includes(node);
        const publish = fields.publish_route.checked;
        fields.publish_route.disabled = !publish && !eligible;
        fields.publish_route.setCustomValidity(publish && !eligible ? "Choose a node configured for Routebell or clear the stable URL option." : "");
        fields.host_port.min = publish ? routing.port_min : 1;
        fields.host_port.max = publish ? routing.port_max : 65535;
        fields.host_port.required = fields.container_port.required = publish;
        fields.name.maxLength = publish ? Math.min(63 - routing.prefix.length, 252 - routing.suffix.length - routing.prefix.length) : 63;
        fields.name.setCustomValidity(publish && (fields.name.value.length > fields.name.maxLength || fields.name.value.endsWith("-")) ? "Use a shorter DNS name ending in a letter or digit." : "");
        hint.textContent = !eligible ? "Choose a node configured for Routebell to publish a URL." : publish ? `Publish a host port from ${routing.port_min} to ${routing.port_max} and enter the application’s container port.` : "Routebell assigns an HTTPS address based on the application name.";
        preview.textContent = publish && fields.name.validity.valid ? `https://${routing.prefix}${fields.name.value}.${routing.suffix}` : "";
      };
      picker.addEventListener("valuechange", event => update(event.detail.value));
      fields.name.addEventListener("input", () => update());
      fields.publish_route.addEventListener("change", () => {
        if (fields.publish_route.checked) form.querySelector("details").open = true;
        update();
      });
      update();
    }
    form.querySelector("#add-variable").onclick = () => {
      const group = form.querySelector("#deployment-variables");
      group.insertAdjacentHTML("beforeend", `<div class="deployment-variable"><label>Variable name<input class="field" name="env_key" pattern="[A-Za-z_][A-Za-z0-9_]*" required></label>
        <label>Value<input class="field" type="password" name="env_value" autocomplete="new-password"></label><button type="button" class="btn small">Remove</button></div>`);
      const row = group.lastElementChild;
      row.querySelector("button").onclick = () => { row.remove(); form.querySelector("#add-variable").focus(); };
      row.querySelector("input").focus();
    };
    form.addEventListener("invalid", event => { const details = event.target.closest("details"); if (details) details.open = true; }, true);
    deploymentSubmit(form, "Deploying application…", async () => {
      const fields = form.elements;
      const node = form.querySelector("#deployment-node").value;
      if (!node) throw new Error("Choose a deployment node.");
      const payload = { name: fields.name.value.trim(), image: fields.image.value.trim(), connection_id: node, env: deploymentEnvironment(form) };
      if (fields.publish_route?.checked) payload.publish_route = true;
      Object.assign(payload, storagePayload());
      if (fields.host_port.value || fields.container_port.value) {
        if (!fields.host_port.value || !fields.container_port.value) throw new Error("Enter both the host port and the container port.");
        payload.host_port = Number(fields.host_port.value);
        payload.container_port = Number(fields.container_port.value);
      }
      if (payload.nfs_volume) {
        const feedback = form.querySelector(".deployment-feedback");
        feedback.textContent = payload.nfs_create
          ? "Creating and mounting the NFS volume before startup…" : "Checking the NFS mount before startup…";
        feedback.scrollIntoView({block:"nearest"});
      }
      let item;
      try { item = await api("/api/v1/deployments", {method:"POST", body:JSON.stringify(payload)}); }
      catch (error) {
        if (!payload.nfs_volume || error instanceof AuthenticationRequired) throw error;
        throw new Error(`${error.message} Check Deployments and Storage & backups before retrying. If the volume was created, choose Existing NFS.`);
      } finally { void refreshDeploymentList(); }
      if (form.isConnected) showDeploymentDetails(item);
      else toast(`Deployed ${item.name}.`);
    });
  }

  function showDeploymentMove(item) {
    const nodes = deploymentTargets(item);
    if (!nodes.length) return;
    const form = deploymentForm(`Move ${item.name}`, `<p>Current node <strong>${html(connectionName(item.connection_id))}</strong></p>${deploymentPicker(nodes, "Destination node")}`, "Preview move");
    deploymentSubmit(form, "Checking destination…", async () => {
      const target = form.querySelector("#deployment-node").value;
      if (!target) throw new Error("Choose a destination node.");
      const plan = await api(`/api/v1/deployments/${encodeURIComponent(item.id)}/move/preview`, {method:"POST", body:JSON.stringify({connection_id:target})});
      if (form.isConnected) confirmDeploymentMove(item, plan);
    });
  }

  function confirmDeploymentMove(item, plan) {
    const route = plan.route || item.route;
    const form = deploymentForm(`Move ${item.name}?`, `<dl class="deployment-facts">${deploymentFact("From", connectionName(plan.source_connection_id))}${deploymentFact("To", connectionName(plan.target_connection_id))}</dl><details><summary>Image digest <code>${html(String(plan.image_digest || "").slice(0, 19))}…</code></summary><code class="deployment-digest">${html(plan.image_digest)}</code></details>
      <p><strong>Downtime</strong> ${route ? "begins when Routebell pauses new requests and lasts until the destination is ready to serve traffic." : "begins when the source stops and lasts until the destination is ready and traffic reaches it."}</p>
      <p><strong>Storage</strong> · ${plan.volume_path ? `Runwake copies the named volume mounted at <code>${html(plan.volume_path)}</code> while the source is stopped.` : "No managed data volume to copy."} Changes elsewhere in the container do not move.</p>
      <p><strong>Traffic</strong> · ${route ? `The stable URL ${deploymentRouteLink(route)} returns a temporary maintenance response during the move. Routebell switches traffic to the destination when the application is ready.` : `${item.host_port ? `The destination uses host TCP port ${html(String(item.host_port))}. ` : ""}Update DNS or proxy routes that point to the source and check firewall access on the destination.`}</p>`, "Approve move", true);
    deploymentSubmit(form, "Submitting move…", () => runDeploymentMove(form, item, plan));
  }

  async function runDeploymentMove(form, item, plan) {
    const status = form.querySelector('[role="status"]');
    const button = form.querySelector('[type="submit"]');
    const dismiss = form.querySelector('[data-action="close-modal"]');
    const phases = {staging:"Preparing the destination node", suspending:"Pausing new requests and waiting for existing requests to finish", stopping:"Stopping the source", copying:"Copying volume data", activating:"Starting and checking the application", rolling_back:"Restoring the source"};
    const controller = new AbortController();
    let timer, requestError, checking;
    button.type = "button";
    button.textContent = "Refresh status";
    status.textContent = "Submitting move… You can close this dialog while Runwake moves the application.";
    const stop = () => {
      clearTimeout(timer);
      controller.abort();
      observer.disconnect();
      window.removeEventListener("hashchange", leave);
      window.removeEventListener("pagehide", stop);
    };
    const leave = () => { stop(); if (form.isConnected) closeModal(); };
    const observer = new MutationObserver(() => { if (!form.isConnected) stop(); });
    observer.observe(modalRoot, {childList:true});
    window.addEventListener("hashchange", leave);
    window.addEventListener("pagehide", stop);
    const schedule = () => { clearTimeout(timer); timer = setTimeout(check, 4000); };
    function check() {
      if (controller.signal.aborted || checking) return checking;
      checking = readState().finally(() => { checking = null; });
      return checking;
    }
    async function readState() {
      clearTimeout(timer);
      button.disabled = true;
      try {
        const response = await api("/api/v1/deployments", {signal:controller.signal});
        if (controller.signal.aborted || !form.isConnected) return;
        const record = response.deployments.find(row => row.id === item.id);
        if (record?.pending?.connection_id === plan.target_connection_id && phases[record.status]) {
          status.textContent = phases[record.status] + "…";
          schedule();
          return;
        }
        if (!requestError) {
          if (record?.status === "route_pending") {
            status.textContent = `Waiting for Routebell to confirm the stable URL on ${connectionName(record.connection_id)}…`;
          }
          schedule();
          return;
        }
        const completed = record?.status === "running" && record.connection_id === plan.target_connection_id && record.generation === item.generation + 1;
        const retainedTarget = record?.retained?.some(target => target.connection_id === plan.target_connection_id && !(item.retained || []).some(old => old.placement_id === target.placement_id));
        if (completed || record?.status === "route_pending" || record?.status === "interrupted" || (retainedTarget && record.message)) {
          stop();
          showDeploymentDetails(record);
          void refreshDeploymentList();
          toast(completed ? `Move complete on ${connectionName(record.connection_id)}.` : record.status === "interrupted" ? "Move needs review. Check the recorded placements." : record.message);
          return;
        }
        if (requestError.status >= 400 && requestError.status < 500) {
          stop();
          status.textContent = requestError.message;
          button.textContent = "New preview";
          button.onclick = () => showDeploymentMove(item);
          return;
        }
        status.textContent = `Move outcome unconfirmed. ${record ? `Last recorded state is ${deploymentStatus(record)} on ${connectionName(record.connection_id)}.` : "Deployment record unavailable."} Refresh status to check again.`;
      } catch {
        if (controller.signal.aborted) return;
        status.textContent = "Move status unavailable. Refresh status to check again.";
        if (!requestError) schedule();
      } finally { button.disabled = false; }
    }
    button.onclick = check;
    schedule();
    try {
      const updated = await api(`/api/v1/deployments/${encodeURIComponent(item.id)}/move`, {method:"POST", body:JSON.stringify({token:plan.token})});
      if (!controller.signal.aborted && form.isConnected) showDeploymentDetails(updated);
      toast(`Move complete on ${connectionName(updated.connection_id)}.`);
      stop();
    } catch (error) {
      if (controller.signal.aborted || !form.isConnected) return;
      if (!item.route && error.status >= 400 && error.status < 500) {
        stop();
        status.textContent = error.message;
        button.textContent = "New preview";
        button.onclick = () => showDeploymentMove(item);
      } else {
        requestError = error;
        await check();
      }
    } finally {
      dismiss.textContent = "Close";
      void refreshDeploymentList();
    }
  }

  function deploymentCanRetire(item) {
    return !item.pending && ["running", "retiring", "failed", "route_pending"].includes(item.status);
  }

  function showDeploymentRetire(item) {
    const locations = [item, ...(item.retained || [])];
    const hasContainers = locations.some(location => location.container_id);
    const volumes = locations.filter(location => location.volume_name);
    const form = deploymentForm(`Remove ${item.name}?`, `
      <p>${hasContainers ? `Runwake stops and removes this application’s containers on ${html([...new Set(locations.map(location => connectionName(location.connection_id)))].join(", "))}.` : "Runwake checks the node for containers before removing the failed deployment record."}</p>
      ${item.route ? `<p>Runwake takes ${deploymentRouteLink(item.route)} offline and releases the route.</p>` : ""}
      ${item.nfs_volume ? `<p>NFS volume <strong>${html(item.nfs_volume)}</strong> and its backups are retained.</p>` : item.volume_path ? "<p>Named data volumes remain on their nodes.</p>" : hasContainers ? "<p>Removing containers discards files in their writable layers.</p>" : ""}
      ${volumes.length ? `<dl class="deployment-facts">${volumes.map(location => deploymentFact(connectionName(location.connection_id), location.volume_name)).join("")}</dl>` : ""}
      <label>Enter the application name to confirm<input class="field" name="confirmation" required autocomplete="off" spellcheck="false"></label>`, "Remove application", true);
    const button = form.querySelector('[type="submit"]');
    button.className = "btn danger";
    button.disabled = true;
    form.elements.confirmation.addEventListener("input", () => { button.disabled = form.elements.confirmation.value !== item.name; });
    deploymentSubmit(form, "Removing application…", async () => {
      if (form.elements.confirmation.value !== item.name) throw new Error("Enter the exact application name.");
      form.elements.confirmation.readOnly = true;
      let result;
      try {
        result = await api(`/api/v1/deployments/${encodeURIComponent(item.id)}/retire`, {method:"POST", body:JSON.stringify({name:item.name, generation:item.generation})});
      } finally {
        form.elements.confirmation.readOnly = false;
        void refreshDeploymentList();
      }
      if (!form.isConnected) { toast(`Removed ${item.name}.`); return; }
      const retained = result.retained_volumes || [];
      showModal(`<div class="modal-header"><h2 class="modal-title">Removed ${html(item.name)}</h2></div><div class="modal-body">
        ${item.nfs_volume ? `<p>Retained NFS volume <strong>${html(item.nfs_volume)}</strong> and its backups.</p>` : retained.length ? `<p>Data volumes retained on their nodes</p><dl class="deployment-facts">${retained.map(location => deploymentFact(connectionName(location.connection_id), location.volume_name)).join("")}</dl>` : "<p>The application has been removed.</p>"}</div>
        <div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Close</button></div>`, "deployment-modal");
    });
  }
  const storageSchedules = {off:"Off", hourly:"Hourly", daily:"Daily at 02:00 UTC"};
  const storageActions = {create:"Creation", check:"Mount check", mount:"Mount", "check-mount":"Mount check", repair:"Repair", schedule:"Schedule update", backup:"Backup", verify:"Restore verification"};

  function storageJob(volume) {
    const job = volume.job;
    if (!job) return volume.state === "ready" ? "Ready" : "Needs attention";
    return `${storageActions[job.action]} ${job.status}`;
  }

  function storageHealth(volume, backup, now = Date.now()) {
    if (backup?.status === "unavailable") return backupStatus(backup);
    if (!backup) return "No backup recorded";
    const age = now - Date.parse(backup.last_backup);
    const overdue = volume.schedule !== "off" && age >= (volume.schedule === "daily" ? 26 : 2) * 3600000;
    if (backup.status === "failed" || overdue) return backupStatus({...backup, overdue}, "Last attempt failed");
    if (!backup.last_backup) return "No backup yet";
    if (Date.parse(backup.last_verified) >= Date.parse(backup.last_backup)) {
      return '<span class="deployment-status" data-status="ok">Verified</span>';
    }
    return "Unverified";
  }

  function storageTable(snapshot) {
    const volumes = snapshot.volumes || [];
    const backups = new Map((snapshot.backups || []).filter(item => item.name).map(item => [item.name, item]));
    const unavailable = snapshot.backups?.find(item => !item.name && item.status === "unavailable");
    const rows = volumes.map(volume => {
      const backup = backups.get(volume.name) || unavailable;
      backups.delete(volume.name);
      const status = storageHealth(volume, backup);
      const needsRepair = volume.state === "failed" && volume.job?.action === "verify";
      const action = needsRepair ? "Mount needs attention" : storageJob(volume);
      const state = needsRepair ? "failed" : volume.job?.status || volume.state;
      return `<tr>
        <th scope="row"><button type="button" class="table-text-action" data-volume="${html(volume.name)}" aria-label="Manage ${html(volume.name)}">${html(volume.name)}</button></th>
        <td>${html(volume.node)}</td>
        <td><span class="deployment-status" data-status="${html(state)}">${html(action)}</span></td>
        <td>${html(storageSchedules[volume.schedule])}</td>
        <td>${backupTime(backup?.last_backup)}</td><td>${backupTime(backup?.last_verified)}</td>
        <td><div class="deployment-backup-status">${status}</div></td>
      </tr>`;
    });
    for (const item of backups.values()) {
      rows.push(`<tr><th scope="row">${html(item.name)}</th><td>${html(item.node || "—")}</td><td>Read only</td><td>—</td>
        <td>${backupTime(item.last_backup)}</td><td>${backupTime(item.last_verified)}</td><td><div class="deployment-backup-status">${backupStatus(item)}</div></td></tr>`);
    }
    if (!rows.length) return '<p class="fleet-empty">No NFS volumes yet. Create a volume to mount a shared data directory on a node.</p>';
    return `<div class="fleet-table-scroll" role="region" aria-label="Storage and backups" tabindex="0">
      <table class="data-table fleet-table deployment-backup-table storage-table">
        <thead><tr>${["Volume", "Node", "Last action", "Schedule", "Last backup", "Last verified restore", "Backup status"].map(label => `<th scope="col">${label}</th>`).join("")}</tr></thead>
        <tbody>${rows.join("")}</tbody>
      </table></div>`;
  }

  function loadStorage(panel) {
    panel.innerHTML = `<section class="fleet-surface deployment-backups" aria-labelledby="storage-heading">
      <header class="fleet-heading"><div><h2 id="storage-heading">Storage &amp; backups</h2><p role="status">Loading storage…</p></div>
        <button type="button" class="btn primary" disabled>Create NFS volume</button></header>
      <div class="storage-results"></div></section>`;
    const section = panel.firstElementChild;
    const create = section.querySelector("button");
    const feedback = section.querySelector('[role="status"]');
    const results = section.querySelector(".storage-results");
    let snapshot, pending = false;

    function render(next) {
      if (!section.isConnected) return;
      snapshot = next;
      const available = next.nodes.some(node => node.available > 0);
      const running = next.volumes?.find(item => item.job?.status === "running");
      create.disabled = next.busy || !available;
      feedback.textContent = next.busy ? (running ? `${running.name} · ${storageJob(running)}…` : "Storage operation in progress…")
        : !available ? "No free volume slots on the configured nodes." : next.volumes?.length ? "Select a volume to manage its mount and backups." : "";
      const focused = document.activeElement?.dataset.volume;
      const scroll = results.firstElementChild?.scrollLeft || 0;
      results.innerHTML = storageTable(next);
      results.firstElementChild.scrollLeft = scroll;
      if (focused) volumeButton(focused)?.focus({preventScroll:true});
      if (modalReturnFocus?.dataset.volume) modalReturnFocus = volumeButton(modalReturnFocus.dataset.volume);
      if (next.busy) setTimeout(refresh, 3000);
    }

    async function refresh() {
      if (!section.isConnected) return;
      try {
        const next = await api("/api/v1/storage");
        if (!section.isConnected) return;
        const active = snapshot?.volumes.find(item => item.job?.status === "running");
        if (!snapshot || JSON.stringify(snapshot) !== JSON.stringify(next)) render(next);
        else if (next.busy) setTimeout(refresh, 3000);
        if (active && !next.busy) {
          const done = next.volumes.find(item => item.name === active.name);
          if (done) {
            const message = done.job?.status === "succeeded" ? "" : done.job?.message || "";
            feedback.textContent = `${done.name} · ${storageJob(done)}. ${message}`;
          }
          const running = modalRoot.querySelector("[data-storage-busy]");
          if (running) {
            const item = next.volumes.find(volume => volume.name === running.dataset.storageBusy);
            if (item) showStorageVolume(item, false, submit);
          }
        }
      } catch (error) {
        if (!section.isConnected) return;
        feedback.textContent = `Could not refresh storage. ${error.message} Use Refresh to try again.`;
        feedback.classList.add("deployment-feedback");
        const waiting = modalRoot.querySelector("[data-storage-busy]");
        if (waiting) waiting.textContent = feedback.textContent;
      }
    }

    function volumeButton(name) {
      return results.querySelector(`[data-volume="${CSS.escape(name)}"]`);
    }

    async function submit(form, payload) {
      if (pending || !section.isConnected) throw new Error("Refresh storage before trying again.");
      pending = true;
      section.inert = true;
      try {
        const next = await api("/api/v1/storage", {method:"POST", body:JSON.stringify(payload)});
        render(next);
        if (form.isConnected) {
          modalReturnFocus = volumeButton(payload.name) || create;
          closeModal();
        }
        toast(`${payload.name} · ${storageActions[payload.action]} requested.`);
      } finally {
        pending = false;
        section.inert = false;
      }
    }

    create.onclick = () => showStorageCreate(snapshot, submit);
    results.onclick = event => {
      const button = event.target.closest("[data-volume]");
      const item = button && snapshot.volumes.find(volume => volume.name === button.dataset.volume);
      if (item) showStorageVolume(item, snapshot.busy, submit);
    };
    void refresh();
  }

  function storageSchedule(selected) {
    return `<fieldset class="storage-schedule"><legend>Backup schedule</legend>
      ${Object.entries(storageSchedules).map(([value, label]) => `<label><input type="radio" name="schedule" value="${value}" ${selected === value ? "checked" : ""}>${label}</label>`).join("")}
    </fieldset>`;
  }

  function storageNameAttributes() {
    return `required maxlength="32" pattern="[a-z]([a-z0-9\\-]*[a-z0-9])?" placeholder="e.g. photos" spellcheck="false" title="Use lowercase letters, digits or hyphens. Start with a letter and end with a letter or digit."`;
  }

  function validateStorageName(name, snapshot, attached) {
    const reserved = ["controller", "vaultwarden"].includes(name.value) || name.value.endsWith("-tunnel") ||
      attached?.has(name.value) || snapshot.volumes?.some(item => item.name === name.value) || snapshot.backups?.some(item => item.name === name.value);
    name.setCustomValidity(reserved ? "This volume name is already in use or reserved." : "");
  }

  function showStorageCreate(snapshot, submit) {
    const nodes = snapshot.nodes.filter(node => node.available > 0);
    const choices = nodes.map(node => [node.id, `${node.label || node.id} · ${node.available} free ${node.available === 1 ? "slot" : "slots"}`]);
    const form = deploymentForm("Create NFS volume", `
      <label>Volume name<input class="field" name="name" autofocus ${storageNameAttributes()} aria-describedby="volume-name-hint"></label>
      <p id="volume-name-hint" class="hint">Use up to 32 lowercase letters, digits or hyphens. Start with a letter and end with a letter or digit.</p>
      ${resourcePicker("storage-node", "Mount on node", "Choose a node", choices, nodes[0].id, true)}
      <div>Data directory<output class="deployment-url-preview"></output></div>
      ${storageSchedule("hourly")}
      <p class="hint">Runwake mounts the directory on the node. Choose Existing NFS when deploying an application on that node. For databases, use an application-aware backup.</p>`, "Create NFS volume");
    const name = form.elements.name;
    const preview = () => {
      validateStorageName(name, snapshot);
      form.querySelector("output").textContent = `/mnt/runwake/${name.validity.valid ? name.value : "<name>"}/data`;
    };
    name.addEventListener("input", preview);
    preview();
    deploymentSubmit(form, "Requesting volume…", () => {
      const node = form.querySelector("#storage-node").value;
      if (!nodes.some(item => item.id === node)) throw new Error("Choose a node with a free slot.");
      return submit(form, {action:"create", name:name.value, node, schedule:form.elements.schedule.value});
    });
  }

  function showStorageVolume(item, busy, submit) {
    const {name, node, port, schedule, job} = item;
    const base = `/mnt/runwake/${name}`;
    const ready = item.state === "ready";
    const paths = item.profile === "vaultwarden" ? `${base}/attachments · ${base}/sends` : `${base}/data`;
    const form = deploymentForm(name, `
      <dl class="deployment-facts">
        ${deploymentFact("Node", node)}${deploymentFact("Tunnel port", port)}${deploymentFact("NFS data", paths)}
        ${deploymentFact("Volume state", item.state)}${deploymentFact("Last action", storageJob(item))}
        ${job ? deploymentFact("Updated", formatTime(job.at, true)) + deploymentFact("Result", job.message) : ""}
      </dl>
      ${busy ? `<p role="status" data-storage-busy="${html(name)}">Waiting for the current storage operation to finish…</p>` : `
        <div class="storage-actions"><button type="button" class="btn" data-storage="check">Check mount</button><button type="button" class="btn" data-storage="repair">Repair mount</button></div>
        <div class="storage-actions">
          ${ready ? '<button type="button" class="btn" data-storage="backup">Back up now</button>' : ""}
          <button type="button" class="btn" data-storage="verify">Verify restore</button>
        </div>
        <p class="hint">Verification restores the latest backup in isolation. Live files stay untouched.</p>
        ${ready ? storageSchedule(schedule) : '<p class="hint">Check or repair the mount before running or scheduling backups.</p>'}
      `}`, "Save schedule");
    const save = form.querySelector('[type="submit"]');
    form.querySelector('[data-action="close-modal"]').textContent = "Close";
    save.hidden = busy || !ready;
    save.disabled = true;
    if (busy) return;
    form.onchange = () => { save.disabled = form.elements.schedule.value === schedule; };
    form.onclick = event => {
      const action = event.target.dataset.storage;
      if (!action) return;
      if (action === "repair") {
        const confirm = deploymentForm(`Repair ${name}?`, `<p>Reapply the NFS export, tunnel, mount on ${html(node)} and backup schedule. Applications using this volume may briefly lose access.</p>`, "Repair mount", true);
        deploymentSubmit(confirm, "Requesting repair…", () => submit(confirm, {action, name}));
        return;
      }
      void run({action, name});
    };
    form.onsubmit = event => {
      event.preventDefault();
      if (!save.disabled) void run({action:"schedule", name, schedule:form.elements.schedule.value});
    };
    async function run(payload) {
      const feedback = form.querySelector('[role="status"]');
      const controls = form.querySelectorAll(".modal-body button, .modal-body input, [type=submit]");
      controls.forEach(control => { control.disabled = true; });
      feedback.textContent = "Submitting…";
      try {
        await submit(form, payload);
      } catch (error) {
        if (form.isConnected) feedback.textContent = error.message;
        else if (!(error instanceof AuthenticationRequired)) toast(error.message, "error");
      } finally {
        controls.forEach(control => { control.disabled = false; });
        save.disabled = !ready || form.elements.schedule.value === schedule;
      }
    }
  }
  function openInspectionLogPreview(request, onUpdate) {
    const limit = 50;
    const lines = [];
    const query = new URLSearchParams({ events: "false", previous: "false", tail_lines: String(limit) });
    for (const field of ["connection_id", "kind", "namespace", "name", "pod", "container"]) {
      const value = request?.[field];
      if (typeof value === "string" && value.trim()) query.set(field, value.trim());
    }

    let source;
    let deadline;
    let idle;
    let closed = false;
    let opened = false;
    let count = 0;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(deadline);
      clearTimeout(idle);
      source?.close();
    };
    const finish = status => {
      if (closed) return;
      close();
      onUpdate({ status, lines: lines.map(({ time, ...line }) => line) });
    };
    const docker = query.get("kind")?.toLowerCase() === "container";
    if (!["connection_id", "kind", "name"].every(field => query.has(field)) || (!docker && !query.has("namespace"))) {
      deadline = setTimeout(() => finish("unavailable"), 0);
      return close;
    }

    const levels = { trace: "trace", debug: "debug", info: "info", warn: "warning", warning: "warning", error: "error", fatal: "error", critical: "error", stderr: "stderr" };
    try {
      source = new EventSource(`/api/v1/activity/stream?${query}`);
    } catch {
      deadline = setTimeout(() => finish("unavailable"), 0);
      return close;
    }

    deadline = setTimeout(() => finish(opened ? "ready" : "unavailable"), 8000);
    source.addEventListener("open", () => { opened = true; });
    source.addEventListener("activity-end", () => finish("ready"));
    source.addEventListener("error", () => finish("unavailable"));
    source.addEventListener("activity", event => {
      if (closed) return;
      if (++count > 512) {
        finish(lines.length ? "ready" : "unavailable");
        return;
      }
      if (typeof event.data !== "string" || event.data.length > 64 * 1024) return;
      let record;
      try { record = JSON.parse(event.data); } catch { return; }
      if (record?.type === "error") {
        finish("unavailable");
        return;
      }
      if (record?.type !== "log" || typeof record.message !== "string") return;
      const time = typeof record.timestamp === "string" && record.timestamp.length <= 40 ? Date.parse(record.timestamp) : NaN;
      const timestamp = Number.isFinite(time) ? record.timestamp : "";
      const origin = docker ? "" : [record.pod, record.container]
        .map(value => typeof value === "string" ? value.slice(0, 128).replace(/[\x00-\x1f\x7f-\x9f]/g, "") : "")
        .filter(Boolean).join("/");
      const rawLevel = typeof record.level === "string" ? record.level.slice(0, 16).trim().toLowerCase() : "";
      const level = Object.hasOwn(levels, rawLevel) ? levels[rawLevel] : "";
      const message = record.message.slice(0, 8192);
      // Cursor positioning can allocate a large screen from a short escape sequence.
      const bounded = message.replace(/\x1b\[[?>!]?[0-9;:]*[ -/]*[BCeEaGHf`]/g, "");
      const rendered = terminalLogText(bounded).replace(/[\x80-\x9f]/g, "");
      const parts = (rendered + (record.message.length > message.length ? "…" : "")).split("\n");
      const sortTime = Number.isFinite(time) ? time : Date.now();
      for (let index = Math.max(0, parts.length - limit); index < parts.length; index += 1) {
        const line = parts[index];
        const text = line.length > 2048 ? `${line.slice(0, 2047)}…` : line;
        lines.push({ time: sortTime, timestamp: index === 0 ? timestamp : "", text, ...(origin ? { source: origin } : {}), ...(level ? { level } : {}) });
      }
      lines.sort((a, b) => a.time - b.time);
      if (lines.length > limit) lines.splice(0, lines.length - limit);
      clearTimeout(idle);
      idle = setTimeout(() => finish("ready"), 800);
    });
    return close;
  }
  let activeWorkloadPreview = null;

  function closeWorkloadPreview() {
    activeWorkloadPreview?.api.close();
  }

  function openWorkloadPreview(request, trigger) {
    if (modalRoot.childElementCount) return;
    closeWorkloadPreview();
    const item = state.workloads.find(workload => matchesWorkloadRequest(workload, request));
    const dialog = document.createElement("ui-dialog");
    dialog.className = "workload-preview";
    dialog.innerHTML = workloadPreviewMarkup(request, item);
    activeWorkloadPreview = dialog;
    let cancelLogs;
    dialog.addEventListener("openchange", event => {
      if (event.detail.value) return;
      cancelLogs?.();
      if (activeWorkloadPreview === dialog) activeWorkloadPreview = null;
    });
    dialog.addEventListener("openchangecomplete", event => {
      if (event.detail.value) return;
      dialog.remove();
      if (activeWorkloadPreview || modalRoot.childElementCount || state.route?.path !== "/workloads") return;
      // Inventory refreshes can replace a virtualized row while its dialog is open.
      const row = trigger.isConnected ? null : [...document.querySelectorAll(".workload-table [data-metric-key]")]
        .find(candidate => candidate.dataset.metricKey === metricKey(request));
      const target = trigger.isConnected ? trigger : row?.querySelector('[data-action="open-workload-preview"]');
      (target || document.getElementById("workload-search"))?.focus({ preventScroll: true });
    });
    document.body.append(dialog);
    dialog.open = true;
    if (item) cancelLogs = openInspectionLogPreview(request, snapshot => {
      if (activeWorkloadPreview === dialog) renderWorkloadPreviewLogs(dialog, snapshot);
    });
  }

  function workloadPreviewMarkup(request, item) {
    const overview = `#/activity?${html(activityQuery(request, { view: "overview" }))}`;
    const scope = [item?.kind || request.kind, item?.connection || connectionName(request.connection_id), request.topology_project || request.namespace].filter(Boolean).join(" / ");
    return `<ui-dialog-backdrop class="preview-backdrop" hidden></ui-dialog-backdrop>
      <ui-dialog-content class="preview-panel" initial-focus="ui-dialog-close button" hidden>
        <header class="preview-toolbar">
          <ui-dialog-description title="${html(scope)}">${workloadIcon(item?.platform === "docker" ? "cluster" : "layers")}${html(scope)}</ui-dialog-description>
          <a href="${overview}">Overview ${workloadIcon("deployment")}</a>
          <ui-dialog-close><button type="button" class="btn ghost icon-button" aria-label="Close preview" title="Close preview (Esc)">${activityIcon("M6 6l12 12M18 6 6 18")}</button></ui-dialog-close>
        </header>
        <section class="preview-summary">
          <ui-dialog-title>${html(request.name)}</ui-dialog-title>
          ${item ? workloadPreviewFacts(item) : '<p role="status">This workload is no longer in the inventory.</p>'}
        </section>
        <section class="preview-console" aria-label="Recent logs">
          <header>${workloadIcon("logs")}<h2>Recent logs</h2>
            <span class="preview-count"></span>
            <a href="#/activity?${html(activityQuery(request))}">Full logs ${workloadIcon("deployment")}</a>
          </header>
          <div class="preview-message" role="status">${item ? "Loading recent logs…" : "Logs unavailable"}</div>
          <div class="preview-lines mono" role="region" aria-label="Log output" tabindex="0" hidden></div>
        </section>
      </ui-dialog-content>`;
  }

  function workloadPreviewFacts(item) {
    const docker = item.platform === "docker";
    const stateText = workloadStateText(item);
    const lifecycle = workloadLifecycleBucket(item);
    const health = lifecycle === "running" ? item.docker?.health : "";
    const status = health && !stateText.toLowerCase().includes(health.toLowerCase()) ? `${stateText} · ${health}` : stateText;
    const evidence = docker ? dockerWorkloadStateDetail(item) : item.desired ? `${item.ready || 0}/${item.desired} ready` : "";
    const images = docker ? [workloadImageReference(item).reference].filter(Boolean) : item.images || [];
    const routes = workloadRouteLinks(item);
    const key = metricKey(item);
    const inactive = docker && ["dormant", "terminal"].includes(lifecycle);
    const metric = workloadInventoryMetric(key, inactive);
    return `<div class="preview-state">
        <span class="workload-state-label ${statusBucket(item)}">${html(status)}</span>
        ${evidence && !status.includes(evidence) ? `<span>${html(evidence)}</span>` : ""}
      </div>
      <dl class="preview-location">
        ${images.length ? `<dt>${images.length > 1 ? "Images" : "Image"}</dt><dd>${images.map(image => `<code>${html(image)}</code>`).join("")}</dd>` : ""}
        ${routes.length ? `<dt>${routes.length > 1 ? "Routes" : "Route"}</dt><dd>${routes.map(({ url }) => workloadRouteLink(url, true)).join("")}</dd>` : ""}
      </dl>
      <dl class="preview-metrics" data-metric-key="${html(key)}"${inactive ? ' data-workload-metric-inactive="true"' : ""}>
        <div><dt>CPU</dt><dd data-metric-cell="cpu">${metricCPUCell(metric)}</dd></div>
        <div><dt>Memory</dt><dd data-metric-cell="memory">${metricMemoryCell(metric)}</dd></div>
        <div><dt>Restarts</dt><dd>${html(item.restarts ?? 0)}</dd></div>
      </dl>`;
  }

  function renderWorkloadPreviewLogs(dialog, { status, lines }) {
    const output = dialog.querySelector(".preview-lines");
    const message = dialog.querySelector(".preview-message");
    if (!lines.length) {
      message.textContent = status === "unavailable" ? "Couldn’t load recent logs. Try opening full logs." : "No recent log output";
      return;
    }
    message.hidden = true;
    output.hidden = false;
    dialog.querySelector(".preview-count").textContent = status === "unavailable" ? "Partial output"
      : `${lines.length} ${lines.length === 1 ? "line" : "lines"}`;
    for (const { timestamp, text, source, level } of lines) {
      const row = document.createElement("div");
      const time = document.createElement("time");
      if (timestamp) {
        time.dateTime = timestamp;
        time.title = formatTime(timestamp, true);
        time.textContent = formatTime(timestamp);
      }
      const entry = document.createElement("span");
      if (source) {
        const origin = document.createElement("bdi");
        origin.textContent = source;
        entry.append(origin, " ");
      }
      if (level === "warning" || level === "error") {
        row.dataset.level = level;
        const severity = document.createElement("strong");
        severity.textContent = level === "warning" ? "WARN" : "ERROR";
        entry.append(severity, " ");
      }
      entry.append(text);
      row.append(time, entry);
      output.append(row);
    }
    output.scrollTop = output.scrollHeight;
  }

  function renderTopology(params) {
    const renderID = ++state.topologyRenderID;
    const request = {
      connection_id: params.get("connection_id") || "",
      project: params.get("project") || "",
      focus: params.get("focus") || "",
    };
    if (!request.connection_id || !request.project) {
      navigate("/workloads");
      return;
    }
    const zoomKey = `${request.connection_id}|${request.project}`;
    if (state.topologyZoomKey !== zoomKey) {
      state.topologyZoomKey = zoomKey;
      state.topologyZoom = 1;
    }
    drawTopologyPage(request);
    hydrateTopology(request, renderID);
  }

  function drawTopologyPage(request, loaded = false) {
    const connection = state.connections.find(item => item.id === request.connection_id);
    const model = dockerTopologyModel(request);
    const connectionLabel = connection?.name || request.connection_id;
    const managed = canManageDockerConnection(request.connection_id);
    const activityRequest = topologyActivityRequest(request, model);
    shell(`<section class="page topology-page ${request.focus ? "topology-page-focused" : ""}">
      <header class="page-header activity-header topology-header">
        <div class="activity-identity">
          ${resourceBackLink() || workloadBackButton()}
          <h1 class="page-title activity-title" title="${html(request.focus || request.project)}">${html(request.focus || request.project)}</h1>
        </div>
        ${request.focus ? workloadViewTabs(activityRequest, "topology", model?.workloads.find(item => item.name === request.focus)) : ""}
        <div class="topology-header-actions">
          ${!request.focus && connection?.mode !== "agent" && !resourceReturnParams().resources_return ? `<a class="btn" href="#${html(openResourceScope(request.connection_id, { project: request.project }))}">Resources</a>` : ""}
          ${request.focus ? `<button type="button" class="btn ghost" data-action="show-full-topology" data-connection="${html(request.connection_id)}" data-project="${html(request.project)}">Full project</button>` : ""}
          ${!request.focus && model ? composeScopeButtons(request.connection_id, request.project) : ""}
          <button type="button" id="refresh-topology" class="btn" data-action="refresh-topology" data-connection="${html(request.connection_id)}" data-project="${html(request.project)}" data-focus="${html(request.focus)}" ${state.topologyRefreshing ? "disabled" : ""}>${state.topologyRefreshing ? "Refreshing…" : "Refresh"}</button>
        </div>
      </header>
      <div class="activity-context"><div class="activity-meta"><button type="button" class="activity-meta-link" data-action="filter-workloads-from-topology" data-connection="${html(request.connection_id)}" aria-label="Show workloads from ${html(connectionLabel)}">${html(connectionLabel)}</button>${request.focus ? `<span>${html(request.project)}</span>` : ""}<span>Docker Compose</span><span>${managed ? "Manage containers" : "View only"}</span></div></div>
      <div id="topology-content" aria-busy="${state.topologyRefreshing}">${topologyContent(model, request, loaded)}</div>
    </section>`, "workloads");
    bindTopologyCanvas();
  }

  async function hydrateTopology(request, renderID) {
    const hasProject = state.workloads.some(item => item.connection_id === request.connection_id && composeProjectName(item) === request.project);
    const pending = [];
    if (!state.connections.length) pending.push(loadConnections());
    if (!hasProject) pending.push(loadWorkloads(request.connection_id));
    if (!pending.length) return;
    try {
      await Promise.all(pending);
    } catch (error) {
      if (!(error instanceof AuthenticationRequired)) toast(`Topology: ${error.message}`, "error");
      return;
    }
    if (renderID !== state.topologyRenderID || state.route?.path !== "/topology") return;
    drawTopologyPage(request, true);
  }

  async function refreshTopology(request) {
    if (state.topologyRefreshing) return;
    state.topologyRefreshing = true;
    const button = document.getElementById("refresh-topology");
    const content = document.getElementById("topology-content");
    if (button) {
      button.disabled = true;
      button.textContent = "Refreshing…";
    }
    if (content) content.setAttribute("aria-busy", "true");
    try {
      await loadWorkloads(request.connection_id);
      if (state.route?.path !== "/topology") return;
      stopTopologyLayout();
      if (content) {
        content.innerHTML = topologyContent(dockerTopologyModel(request), request, true);
        content.setAttribute("aria-busy", "false");
      }
      bindTopologyCanvas();
    } catch (error) {
      if (!(error instanceof AuthenticationRequired)) toast(`Topology: ${error.message}`, "error");
    } finally {
      state.topologyRefreshing = false;
      if (button && document.body.contains(button)) {
        button.disabled = false;
        button.textContent = "Refresh";
      }
      if (content && document.body.contains(content)) content.setAttribute("aria-busy", "false");
    }
  }

  function composeProjectName(workload) {
    return workload?.docker?.compose_project || workload?.labels?.["com.docker.compose.project"] || "";
  }

  function composeServiceName(workload) {
    return workload.docker?.compose_service || workload.labels?.["com.docker.compose.service"] || workload.name;
  }

  function topologyActivityRequest(request, model) {
    const workload = model?.workloads.find(item => item.name === request.focus);
    return {
      connection_id: request.connection_id,
      kind: workload?.kind || "Container",
      namespace: workload?.namespace || "",
      name: request.focus,
      pod: "",
      container: "",
      topology_project: request.project,
      ...resourceReturnParams(),
    };
  }

  function dockerTopologyModel(request) {
    const workloads = state.workloads
      .filter(item => item.connection_id === request.connection_id && composeProjectName(item) === request.project)
      .sort((a, b) => composeServiceName(a).localeCompare(composeServiceName(b)) || String(a.name).localeCompare(String(b.name)));
    if (!workloads.length) return null;

    const servicesByName = new Map();
    const networksByName = new Map();
    const storageByKey = new Map();
    for (const workload of workloads) {
      const docker = workload.docker || {};
      const serviceName = composeServiceName(workload);
      let service = servicesByName.get(serviceName);
      if (!service) {
        service = { name: serviceName, workloads: [], images: new Set(), ports: new Map(), dependencies: new Set(), networkKeys: new Set(), storageKeys: new Set() };
        servicesByName.set(serviceName, service);
      }
      service.workloads.push(workload);
      for (const image of workload.images || []) if (image) service.images.add(image);
      for (const dependency of docker.depends_on || []) if (dependency) service.dependencies.add(dependency);
      for (const port of docker.ports || []) {
        const key = [port.container_port, port.protocol, port.host_ip, port.host_port].join("|");
        service.ports.set(key, port);
      }
      for (const network of docker.networks || []) {
        if (!network.name) continue;
        let resource = networksByName.get(network.name);
        if (!resource) {
          resource = { key: network.name, name: network.name, gateway: network.gateway || "", networkID: network.network_id || "", attachments: [] };
          networksByName.set(network.name, resource);
        }
        if (!resource.gateway && network.gateway) resource.gateway = network.gateway;
        if (!resource.networkID && network.network_id) resource.networkID = network.network_id;
        resource.attachments.push({
          service: serviceName,
          container: workload.name,
          containerNumber: docker.compose_container_number || "",
          address: network.ip_address || network.global_ipv6_address || "",
          aliases: network.aliases || [],
        });
        service.networkKeys.add(network.name);
      }
      for (const mount of docker.mounts || []) {
        const kind = mount.type || "mount";
        const identity = kind === "volume" ? (mount.name || mount.source || mount.destination) : (mount.source || mount.destination);
        const key = `${kind}:${identity}`;
        let resource = storageByKey.get(key);
        if (!resource) {
          resource = { key, kind, name: identity, source: mount.source || "", driver: mount.driver || "", attachments: [] };
          storageByKey.set(key, resource);
        }
        resource.attachments.push({
          service: serviceName,
          container: workload.name,
          containerNumber: docker.compose_container_number || "",
          destination: mount.destination || "",
          readOnly: Boolean(mount.read_only),
        });
        service.storageKeys.add(key);
      }
    }

    const services = [...servicesByName.values()].sort((a, b) => a.name.localeCompare(b.name));
    const networks = [...networksByName.values()].sort((a, b) => a.name.localeCompare(b.name));
    const storage = [...storageByKey.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    const networkIDs = new Map(networks.map((item, index) => [item.key, `topology-network-${index}`]));
    const storageIDs = new Map(storage.map((item, index) => [item.key, `topology-storage-${index}`]));
    const serviceIDs = new Map(services.map((item, index) => [item.name, `topology-service-${index}`]));
    services.forEach((service, index) => {
      service.nodeID = `topology-service-${index}`;
      service.targetIDs = [
        ...[...service.networkKeys].map(key => networkIDs.get(key)),
        ...[...service.storageKeys].map(key => storageIDs.get(key)),
      ].filter(Boolean);
      service.dependencyIDs = [...service.dependencies].map(name => serviceIDs.get(name)).filter(Boolean);
    });
    networks.forEach((item, index) => { item.nodeID = `topology-network-${index}`; });
    storage.forEach((item, index) => { item.nodeID = `topology-storage-${index}`; });

    const first = workloads[0].docker || {};
    return {
      project: request.project,
      connectionID: workloads[0].connection_id,
      connection: workloads[0].connection,
      workingDir: first.compose_working_dir || workloads[0].labels?.["com.docker.compose.project.working_dir"] || "",
      configFiles: first.compose_config_files || workloads[0].labels?.["com.docker.compose.project.config_files"] || "",
      composeVersion: first.compose_version || workloads[0].labels?.["com.docker.compose.version"] || "",
      services, networks, storage, workloads,
    };
  }

  function topologyContent(model, request, loaded = false) {
    if (!model) {
      if (loaded) return emptyState("Compose project not found", `${request.project} is no longer present on this Docker connection.`, "Workloads", "back-workloads");
      return `<div class="workload-discovery" role="status"><div class="discovery-track" aria-hidden="true"><span></span></div><strong>Loading topology</strong></div>`;
    }
    const focusedWorkload = request.focus ? model.workloads.find(item => item.name === request.focus) : null;
    const focusedService = focusedWorkload
      ? model.services.find(service => service.workloads.some(item => item.name === focusedWorkload.name))
      : null;
    if (focusedWorkload && focusedService) return focusedTopologyContent(model, focusedWorkload, focusedService);
    const resources = model.networks.length + model.storage.length;
    return `<div class="topology-toolbar"><div class="topology-summary" aria-label="Topology summary">
      <span><strong>${model.services.length}</strong> service${model.services.length === 1 ? "" : "s"}</span>
      <span><strong>${model.workloads.length}</strong> container${model.workloads.length === 1 ? "" : "s"}</span>
      <span><strong>${model.networks.length}</strong> network${model.networks.length === 1 ? "" : "s"}</span>
      <span><strong>${model.storage.length}</strong> storage source${model.storage.length === 1 ? "" : "s"}</span>
    </div>${topologyControls()}</div>
    <div id="topology-viewport" class="topology-viewport" tabindex="0" aria-label="Topology canvas. Use Control or Command with the mouse wheel to zoom.">
    <div id="topology-world" class="topology-world"><div class="topology-map">
      <svg class="topology-edge-layer" aria-hidden="true"></svg>
      <section class="topology-column topology-project-column" aria-labelledby="topology-project-label">
        <h2 id="topology-project-label" class="topology-column-label">Project</h2>
        ${topologyProjectNode(model, resources)}
      </section>
      <section class="topology-column topology-service-column" aria-labelledby="topology-service-label">
        <h2 id="topology-service-label" class="topology-column-label">Services</h2>
        <div class="topology-node-list">${model.services.map(service => topologyServiceNode(service)).join("")}</div>
      </section>
      <section class="topology-column topology-resource-column" aria-labelledby="topology-resource-label">
        <h2 id="topology-resource-label" class="topology-column-label">Runtime resources</h2>
        ${model.networks.length ? `<div class="topology-resource-group"><h3>Networks</h3><div class="topology-node-list">${model.networks.map(network => topologyNetworkNode(network, model.project)).join("")}</div></div>` : ""}
        ${model.storage.length ? `<div class="topology-resource-group"><h3>Storage and host paths</h3><div class="topology-node-list">${model.storage.map(item => topologyStorageNode(item)).join("")}</div></div>` : ""}
        ${resources ? "" : `<div class="topology-resource-empty">No networks or mounts reported.</div>`}
      </section>
    </div></div></div>`;
  }

  function topologyControls() {
    return `<div class="topology-controls" aria-label="Topology controls">
      <button type="button" class="btn small" data-action="toggle-all-topology-nodes" aria-pressed="false">Expand all</button>
      <div class="topology-zoom-controls" aria-label="Canvas zoom">
        <button type="button" class="btn small icon-button" data-action="zoom-topology" data-zoom="-0.1" aria-label="Zoom out" title="Zoom out (−)">−</button>
        <button type="button" id="topology-zoom-level" class="btn small topology-zoom-level" data-action="reset-topology-zoom" aria-label="Reset zoom to 100%" title="Reset zoom (0)">${Math.round(state.topologyZoom * 100)}%</button>
        <button type="button" class="btn small icon-button" data-action="zoom-topology" data-zoom="0.1" aria-label="Zoom in" title="Zoom in (+)">+</button>
      </div>
    </div>`;
  }

  function focusedTopologyContent(model, workload, service) {
    const networks = model.networks
      .filter(item => service.networkKeys.has(item.key))
      .map(item => ({ ...item, attachments: item.attachments.filter(attachment => attachment.container === workload.name) }));
    const storage = model.storage
      .filter(item => service.storageKeys.has(item.key))
      .map(item => ({ ...item, attachments: item.attachments.filter(attachment => attachment.container === workload.name) }));
    const dependencyNames = [...service.dependencies].sort();
    const dependencies = dependencyNames.map((name, index) => ({
      name,
      nodeID: `topology-focus-dependency-${index}`,
      service: model.services.find(item => item.name === name),
    }));
    const targetIDs = [...networks, ...storage].map(item => item.nodeID);
    const resources = networks.length + storage.length;
    return `<div class="topology-toolbar"><div class="topology-summary" aria-label="Focused topology summary">
      <span><strong>1</strong> selected container</span>
      <span><strong>${dependencies.length}</strong> dependenc${dependencies.length === 1 ? "y" : "ies"}</span>
      <span><strong>${networks.length}</strong> network${networks.length === 1 ? "" : "s"}</span>
      <span><strong>${storage.length}</strong> storage source${storage.length === 1 ? "" : "s"}</span>
    </div>${topologyControls()}</div>
    <div id="topology-viewport" class="topology-viewport" tabindex="0" aria-label="Topology canvas. Use Control or Command with the mouse wheel to zoom.">
    <div id="topology-world" class="topology-world"><div class="topology-map topology-map-focused" data-focus-container="${html(workload.name)}">
      <svg class="topology-edge-layer" aria-hidden="true"></svg>
      <section class="topology-column topology-focus-context-column" aria-labelledby="topology-context-label">
        <h2 id="topology-context-label" class="topology-column-label">Compose context</h2>
        <div class="topology-node-list">
          ${topologyProjectNode(model, model.networks.length + model.storage.length)}
          ${dependencies.map(item => topologyDependencyNode(item)).join("")}
        </div>
      </section>
      <section class="topology-column topology-focus-column" aria-labelledby="topology-focus-label">
        <h2 id="topology-focus-label" class="topology-column-label">Selected container</h2>
        ${topologyFocusNode(workload, service, targetIDs, dependencies.map(item => item.nodeID))}
      </section>
      <section class="topology-column topology-focus-resource-column" aria-labelledby="topology-connected-label">
        <h2 id="topology-connected-label" class="topology-column-label">Connected resources</h2>
        ${networks.length ? `<div class="topology-resource-group"><h3>Networks</h3><div class="topology-node-list">${networks.map(network => topologyNetworkNode(network, model.project)).join("")}</div></div>` : ""}
        ${storage.length ? `<div class="topology-resource-group"><h3>Storage and host paths</h3><div class="topology-node-list">${storage.map(item => topologyStorageNode(item)).join("")}</div></div>` : ""}
        ${resources ? "" : `<div class="topology-resource-empty">No networks or mounts reported.</div>`}
      </section>
    </div></div></div>`;
  }

  function topologyDependencyNode(item) {
    const workloads = item.service?.workloads || [];
    const workload = workloads.length === 1 ? workloads[0] : null;
    const good = workloads.filter(workload => statusBucket(workload) === "good").length;
    const bucket = workloads.some(workload => statusBucket(workload) === "bad")
      ? "bad"
      : workloads.some(workload => statusBucket(workload) === "warn")
        ? "warn"
        : workloads.length && good === workloads.length ? "good" : "other";
    return `<article id="${html(item.nodeID)}" class="topology-node topology-related-node" tabindex="0" data-topology-node data-topology-role="dependency" data-topology-label="${html(item.name)}" data-topology-connection="${html(workload?.connection_id || "")}" data-topology-project="${html(workload ? composeProjectName(workload) : "")}" data-topology-focus="${html(workload?.name || "")}" data-topology-openable="true" aria-label="${html(item.name)} service. Double-click to open when one container is available. Shift+F10 for actions.">
      <div class="topology-node-heading"><span class="topology-node-mark">S</span><div><strong>${html(item.name)}</strong><small>${workloads.length ? `${workloads.length} container${workloads.length === 1 ? "" : "s"}` : "Not observed"}</small></div>${workloads.length ? `<span class="topology-state ${bucket}">${good}/${workloads.length}</span>` : ""}</div>
    </article>`;
  }

  function topologyNodeToggle(label, expanded = false) {
    return `<button type="button" class="topology-node-toggle" data-action="toggle-topology-node" aria-expanded="${expanded}" aria-label="${expanded ? "Collapse" : "Expand"} ${html(label)} details"><span aria-hidden="true"></span></button>`;
  }

  function topologyNodeDetails(content, expanded = false) {
    return `<div class="topology-node-details" ${expanded ? "" : "hidden"}>${content}</div>`;
  }

  function topologyFocusNode(workload, service, targetIDs, dependencyIDs) {
    const image = workload.images?.[0] || "";
    const ports = [...new Set([...service.ports.values()].map(formatDockerPort))];
    const lifecycleAction = dockerContainerLifecycleAction(workload);
    const runtimeDetail = dockerWorkloadStateDetail(workload);
    const activityRequest = encodeURIComponent(JSON.stringify({
      connection_id: workload.connection_id,
      kind: workload.kind,
      namespace: workload.namespace || "",
      name: workload.name,
      pod: "",
      container: "",
      topology_project: composeProjectName(workload),
    }));
    return `<article id="topology-focus" class="topology-node topology-focus-node" tabindex="0" data-topology-node data-topology-role="focus" data-topology-label="${html(workload.name)}" data-topology-connection="${html(workload.connection_id)}" data-topology-project="${html(composeProjectName(workload))}" data-topology-container="${html(workload.uid || "")}" data-topology-lifecycle-action="${html(lifecycleAction)}" data-topology-request="${activityRequest}" data-topology-openable="true" data-topology-targets="${html(targetIDs.join(" "))}" data-topology-dependencies="${html(dependencyIDs.join(" "))}" aria-label="${html(workload.name)} container. Double-click to open logs. Shift+F10 for actions.">
      <div class="topology-node-heading"><span class="topology-node-mark">C</span><div><strong>${html(workload.name)}</strong><small>${html(service.name)}</small></div><span class="status ${statusBucket(workload)}">${html(workloadStateText(workload))}</span>${topologyNodeToggle(workload.name, true)}</div>
      ${topologyNodeDetails(`${image ? `<div class="topology-image" title="${html(image)}">${html(image)}</div>` : ""}${runtimeDetail ? `<div class="topology-inline-facts"><span>${html(runtimeDetail)}</span></div>` : ""}${ports.length ? `<div class="topology-inline-facts"><strong>Ports</strong>${ports.map(port => `<code>${html(port)}</code>`).join("")}</div>` : ""}`, true)}
    </article>`;
  }

  function topologyProjectNode(model, resourceCount) {
    const focused = Boolean(routeInfo().params.get("focus"));
    const facts = [
      model.configFiles ? `<div><dt>Compose file</dt><dd title="${html(model.configFiles)}">${html(model.configFiles)}</dd></div>` : "",
      model.workingDir ? `<div><dt>Working directory</dt><dd title="${html(model.workingDir)}">${html(model.workingDir)}</dd></div>` : "",
      model.composeVersion ? `<div><dt>Compose</dt><dd>v${html(model.composeVersion)}</dd></div>` : "",
    ].join("");
    const openHint = focused ? "Double-click to open the full project view." : "Double-click to expand all connected nodes.";
    return `<article id="topology-project" class="topology-node topology-project-node" tabindex="0" data-topology-node data-topology-role="project" data-topology-label="${html(model.project)}" data-topology-connection="${html(model.connectionID)}" data-topology-project="${html(model.project)}" data-topology-openable="true" aria-label="${html(model.project)} project. ${openHint} Shift+F10 for actions.">
      <div class="topology-node-heading"><span class="topology-node-mark">P</span><div><strong>${html(model.project)}</strong><small>${model.services.length} services · ${resourceCount} resources</small></div>${topologyNodeToggle(model.project)}</div>
      ${topologyNodeDetails(facts ? `<dl class="topology-project-facts">${facts}</dl>` : "")}
    </article>`;
  }

  function topologyServiceNode(service) {
    const workloads = [...service.workloads].sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const workload = workloads.length === 1 ? workloads[0] : null;
    const good = workloads.filter(item => statusBucket(item) === "good").length;
    const bucket = workloads.some(item => statusBucket(item) === "bad")
      ? "bad"
      : workloads.some(item => statusBucket(item) === "warn")
        ? "warn"
        : good === workloads.length ? "good" : "other";
    const images = [...service.images];
    const ports = [...new Set([...service.ports.values()].map(formatDockerPort))];
    const dependencies = [...service.dependencies].sort();
    return `<article id="${html(service.nodeID)}" class="topology-node topology-service-node" tabindex="0" data-topology-node data-topology-role="service" data-topology-label="${html(service.name)}" data-topology-connection="${html(workloads[0]?.connection_id || "")}" data-topology-project="${html(workloads[0] ? composeProjectName(workloads[0]) : "")}" data-topology-focus="${html(workload?.name || "")}" data-topology-openable="true" data-topology-targets="${html(service.targetIDs.join(" "))}" data-topology-dependencies="${html(service.dependencyIDs.join(" "))}" aria-label="${html(service.name)} service with ${workloads.length} container${workloads.length === 1 ? "" : "s"}. Double-click to ${workload ? "open its connected view" : "show its containers"}. Shift+F10 for actions.">
      <div class="topology-node-heading"><span class="topology-node-mark">S</span><div><strong>${html(service.name)}</strong><small>${workloads.length} container${workloads.length === 1 ? "" : "s"}</small></div><span class="topology-state ${bucket}">${good}/${workloads.length}</span>${topologyNodeToggle(service.name)}</div>
      ${topologyNodeDetails(`<div class="compose-service-actions">${composeScopeButtons(workloads[0].connection_id, composeProjectName(workloads[0]), service.name)}</div>${images.length ? `<div class="topology-image" title="${html(images.join(", "))}">${html(images.join(", "))}</div>` : ""}
      <div class="table-scroll" role="region" aria-label="${html(service.name)} containers" tabindex="0"><div class="topology-container-list">${workloads.map(workload => {
        const encoded = encodeURIComponent(JSON.stringify({ connection_id: workload.connection_id, kind: workload.kind, namespace: workload.namespace || "", name: workload.name, topology_project: composeProjectName(workload) }));
        return `<button type="button" class="topology-container-link" data-workload="${encoded}"><span class="topology-container-state ${statusBucket(workload)}" aria-hidden="true"></span><span>${html(workload.name)}</span><span>${html(workloadStateText(workload))}</span><span aria-hidden="true">→</span></button>`;
      }).join("")}</div></div>
      ${ports.length ? `<div class="topology-inline-facts"><strong>Ports</strong>${ports.map(port => `<code>${html(port)}</code>`).join("")}</div>` : ""}
      ${dependencies.length ? `<div class="topology-dependencies"><strong>Depends on</strong><span>${dependencies.map(html).join(" · ")}</span></div>` : ""}`)}
    </article>`;
  }

  function topologyNetworkNode(network, project) {
    const displayName = network.name.startsWith(`${project}_`) ? network.name.slice(project.length + 1) : network.name;
    return `<article id="${html(network.nodeID)}" class="topology-node topology-resource-node" tabindex="0" data-topology-node data-topology-role="network" data-topology-label="${html(displayName)}" data-topology-openable="true" aria-label="${html(displayName)} network with ${network.attachments.length} attachment${network.attachments.length === 1 ? "" : "s"}. Double-click to show attachments. Shift+F10 for actions.">
      <div class="topology-node-heading"><span class="topology-node-mark">N</span><div><strong>${html(displayName)}</strong><small>${html(network.name)} · ${network.attachments.length} attachment${network.attachments.length === 1 ? "" : "s"}</small></div>${topologyNodeToggle(displayName)}</div>
      ${topologyNodeDetails(`${network.gateway ? `<div class="topology-resource-path"><span>Gateway</span><code title="${html(network.networkID)}">${html(network.gateway)}</code></div>` : ""}
      ${topologyAttachmentTable(network.attachments, `${displayName} network attachments`, "Address", attachment => attachment.address || "attached", network.attachments.some(attachment => attachment.aliases?.length))}`)}
    </article>`;
  }

  function topologyStorageNode(item) {
    const typeLabel = item.kind === "bind" ? "Host path" : item.kind === "volume" ? "Named volume" : item.kind;
    const source = item.kind === "volume" ? item.name : item.source || item.name;
    const hostPath = item.kind === "bind" ? source : item.kind === "volume" && item.source !== item.name ? item.source : "";
    return `<article id="${html(item.nodeID)}" class="topology-node topology-resource-node" tabindex="0" data-topology-node data-topology-role="storage" data-topology-label="${html(source)}" data-topology-openable="true" aria-label="${html(source)} ${html(typeLabel.toLowerCase())} with ${item.attachments.length} attachment${item.attachments.length === 1 ? "" : "s"}. Double-click to show attachments. Shift+F10 for actions.">
      <div class="topology-node-heading"><span class="topology-node-mark">${item.kind === "bind" ? "H" : "V"}</span><div><strong title="${html(source)}">${html(source)}</strong><small>${html(typeLabel)} · ${item.attachments.length} attachment${item.attachments.length === 1 ? "" : "s"}</small></div>${topologyNodeToggle(source)}</div>
      ${topologyNodeDetails(`${hostPath ? `<div class="topology-resource-path"><span>Docker host path</span><code>${html(hostPath)}</code></div>` : ""}
      ${topologyAttachmentTable(item.attachments, `${source} storage attachments`, "Destination", attachment => `${attachment.destination}${attachment.readOnly ? " · read-only" : ""}`)}`)}
    </article>`;
  }

  function topologyAttachmentTable(attachments, label, destinationLabel, destination, aliases = false) {
    return `<div class="table-scroll topology-attachments" role="region" aria-label="${html(label)}" tabindex="0"><table class="data-table">
      <thead><tr><th scope="col">Service</th><th scope="col">${destinationLabel}</th><th scope="col">Container</th>${aliases ? '<th scope="col">Aliases</th>' : ""}</tr></thead>
      <tbody>${[...attachments].sort(compareTopologyAttachments).map(attachment => `<tr>
        <th scope="row">${html(topologyAttachmentLabel(attachment))}</th><td><code>${html(destination(attachment))}</code></td><td>${html(attachment.container)}</td>
        ${aliases ? `<td>${html(attachment.aliases?.join(", ") || "—")}</td>` : ""}</tr>`).join("")}</tbody></table></div>`;
  }

  function topologyAttachmentLabel(attachment) {
    return attachment.containerNumber ? `${attachment.service} #${attachment.containerNumber}` : attachment.service;
  }

  function compareTopologyAttachments(a, b) {
    return String(a.service).localeCompare(String(b.service))
      || Number(a.containerNumber || 0) - Number(b.containerNumber || 0)
      || String(a.container).localeCompare(String(b.container));
  }

  function formatDockerPort(port) {
    const protocol = port.protocol || "tcp";
    if (!port.host_port) return `${port.container_port}/${protocol}`;
    const host = !port.host_ip || port.host_ip === "0.0.0.0" || port.host_ip === "::" ? "" : `${port.host_ip}:`;
    return `${host}${port.host_port} → ${port.container_port}/${protocol}`;
  }

  function clampTopologyZoom(value) {
    return Math.min(1.6, Math.max(0.5, Math.round(value * 10) / 10));
  }

  function scheduleTopologyDraw() {
    if (state.topologyDrawFrame) cancelAnimationFrame(state.topologyDrawFrame);
    state.topologyDrawFrame = requestAnimationFrame(drawTopologyEdges);
  }

  function applyTopologyZoom(value) {
    const viewport = document.getElementById("topology-viewport");
    const world = document.getElementById("topology-world");
    const map = viewport?.querySelector(".topology-map");
    if (!viewport || !world || !map) return;
    state.topologyZoom = clampTopologyZoom(value);
    const naturalWidth = viewport.clientWidth;
    map.style.width = `${naturalWidth}px`;
    map.style.transform = `scale(${state.topologyZoom})`;
    world.style.width = `${naturalWidth * state.topologyZoom}px`;
    world.style.height = `${map.offsetHeight * state.topologyZoom}px`;
    const label = document.getElementById("topology-zoom-level");
    if (label) label.textContent = `${Math.round(state.topologyZoom * 100)}%`;
    scheduleTopologyDraw();
  }

  function updateTopologyExpandControl() {
    const toggles = [...document.querySelectorAll(".topology-node-toggle")];
    const allExpanded = toggles.length > 0 && toggles.every(button => button.getAttribute("aria-expanded") === "true");
    const button = document.querySelector('[data-action="toggle-all-topology-nodes"]');
    if (button) {
      button.textContent = allExpanded ? "Collapse all" : "Expand all";
      button.setAttribute("aria-pressed", String(allExpanded));
    }
  }

  function toggleTopologyNode(node, forceExpanded, deferLayout = false) {
    const button = node?.querySelector(":scope > .topology-node-heading .topology-node-toggle");
    const details = node?.querySelector(":scope > .topology-node-details");
    if (!node || !button || !details) return;
    const expanded = forceExpanded ?? button.getAttribute("aria-expanded") !== "true";
    button.setAttribute("aria-expanded", String(expanded));
    button.setAttribute("aria-label", `${expanded ? "Collapse" : "Expand"} ${node.querySelector(":scope > .topology-node-heading strong")?.textContent || "node"} details`);
    details.hidden = !expanded;
    updateTopologyExpandControl();
    if (!deferLayout) requestAnimationFrame(() => applyTopologyZoom(state.topologyZoom));
  }

  function toggleAllTopologyNodes() {
    const nodes = [...document.querySelectorAll(".topology-node")].filter(node => node.querySelector(":scope > .topology-node-details"));
    const shouldExpand = nodes.some(node => node.querySelector(":scope > .topology-node-details")?.hidden);
    setAllTopologyNodes(shouldExpand);
  }

  function setAllTopologyNodes(expanded) {
    const nodes = [...document.querySelectorAll(".topology-node")].filter(node => node.querySelector(":scope > .topology-node-details"));
    nodes.forEach(node => toggleTopologyNode(node, expanded, true));
    updateTopologyExpandControl();
    requestAnimationFrame(() => applyTopologyZoom(state.topologyZoom));
  }

  function openTopologyNodeView(node) {
    if (!node) return;
    const role = node.dataset.topologyRole || "";
    const connection = node.dataset.topologyConnection || routeInfo().params.get("connection_id") || "";
    const project = node.dataset.topologyProject || routeInfo().params.get("project") || "";
    const focus = node.dataset.topologyFocus || "";
    if (role === "project") {
      if (routeInfo().params.get("focus")) {
        navigate(`/topology?${new URLSearchParams({ connection_id: connection, project, ...resourceReturnParams() }).toString()}`);
      } else {
        setAllTopologyNodes(true);
      }
      return;
    }
    if (role === "focus" && node.dataset.topologyRequest) {
      const request = JSON.parse(decodeURIComponent(node.dataset.topologyRequest));
      navigate(`/activity?${new URLSearchParams({ ...request, ...resourceReturnParams() }).toString()}`);
      return;
    }
    if (focus && connection && project) {
      navigate(`/topology?${new URLSearchParams({ connection_id: connection, project, focus, ...resourceReturnParams() }).toString()}`);
      return;
    }
    if (node.querySelector(":scope > .topology-node-details")) toggleTopologyNode(node, true);
  }

  function topologyContextIcon(name) {
    const paths = {
      logs: '<path d="M3.5 4.5 6.5 8l-3 3.5M8.5 11.5h4"/>',
      topology: '<circle cx="3.5" cy="8" r="1.5"/><circle cx="12.5" cy="4" r="1.5"/><circle cx="12.5" cy="12" r="1.5"/><path d="M5 8h2.2c1.5 0 1.8-4 3.8-4M7.2 8c1.5 0 1.8 4 3.8 4"/>',
      workloads: '<rect x="3" y="3.5" width="10" height="3" rx="1"/><rect x="3" y="9.5" width="10" height="3" rx="1"/><path d="M5.5 5h.01M5.5 11h.01"/>',
      connected: '<rect x="2.5" y="5.5" width="4" height="5" rx="1"/><rect x="9.5" y="2.5" width="4" height="4" rx="1"/><rect x="9.5" y="9.5" width="4" height="4" rx="1"/><path d="M6.5 8h1c1.2 0 1-3.5 2-3.5M7.5 8c1.2 0 1 3.5 2 3.5"/>',
      expand: '<path d="m5.5 2.5-3 3m0-3v3h3M10.5 13.5l3-3m0 3v-3h-3"/>',
      collapse: '<path d="m2.5 5.5 3-3m0 3v-3h-3M13.5 10.5l-3 3m0-3v3h3"/>',
      containers: '<rect x="2.5" y="3" width="11" height="4" rx="1"/><rect x="2.5" y="9" width="11" height="4" rx="1"/><path d="M5 5h.01M5 11h.01"/>',
      attachments: '<path d="M6.4 9.6 4.8 11.2a2.1 2.1 0 0 1-3-3l2.5-2.5a2.1 2.1 0 0 1 3 0M9.6 6.4l1.6-1.6a2.1 2.1 0 0 1 3 3l-2.5 2.5a2.1 2.1 0 0 1-3 0M5.8 10.2l4.4-4.4"/>',
      copy: '<rect x="5.5" y="5.5" width="7" height="7" rx="1.3"/><path d="M10.5 5.5V4.2a1.7 1.7 0 0 0-1.7-1.7H4.2a1.7 1.7 0 0 0-1.7 1.7v4.6a1.7 1.7 0 0 0 1.7 1.7h1.3"/>',
      start: '<path d="m5 3.5 7 4.5-7 4.5z"/>',
      stop: '<rect x="4" y="4" width="8" height="8" rx="1"/>',
      restart: '<path d="M12.8 5.4V2.7l-1.7 1.7A5.3 5.3 0 1 0 13 9.8"/><path d="M12.8 2.7h-2.7"/>',
      delete: '<path d="M3.5 4.5h9M6 4.5V3h4v1.5M5 6.5l.5 6h5l.5-6"/>',
    };
    return `<svg viewBox="0 0 16 16" aria-hidden="true">${paths[name] || paths.topology}</svg>`;
  }

  function topologyContextAction(action, label, values = {}, icon = "topology") {
    const attributes = Object.entries(values)
      .map(([key, value]) => ` data-${key}="${html(value)}"`)
      .join("");
    return `<button type="button" role="menuitem" data-action="${html(action)}"${attributes}><span class="topology-context-action-icon">${topologyContextIcon(icon)}</span><span>${html(label)}</span></button>`;
  }

  function closeTopologyContextMenu(restoreFocus = false) {
    const menu = document.getElementById("topology-context-menu");
    if (!menu) return;
    const owner = document.getElementById(menu.dataset.owner || "");
    owner?.classList.remove("topology-node-context-active");
    menu.remove();
    if (restoreFocus) owner?.focus();
  }

  function showTopologyContextMenu(node, clientX, clientY, focusMenu = false) {
    if (!node || state.route?.path !== "/topology") return;
    closeTopologyContextMenu();
    const role = node.dataset.topologyRole || "resource";
    const label = node.dataset.topologyLabel || node.querySelector(":scope > .topology-node-heading strong")?.textContent || "Resource";
    const connection = node.dataset.topologyConnection || routeInfo().params.get("connection_id") || "";
    const project = node.dataset.topologyProject || routeInfo().params.get("project") || "";
    const focus = node.dataset.topologyFocus || "";
    const containerID = node.dataset.topologyContainer || "";
    const managed = canManageDockerConnection(connection);
    const details = node.querySelector(":scope > .topology-node-details");
    const expanded = details ? !details.hidden : false;
    const actions = [];
    const typeLabels = {
      project: "Compose project",
      focus: "Container",
      service: "Service",
      dependency: "Service",
      network: "Network",
      storage: "Storage",
    };
    const typeLabel = typeLabels[role] || "Resource";
    const mark = node.querySelector(":scope > .topology-node-heading .topology-node-mark")?.textContent?.trim() || "•";

    if (role === "project") {
      if (routeInfo().params.get("focus")) {
        actions.push(topologyContextAction("open-topology-project", "Open project topology", { connection, project }, "topology"));
      } else {
        const hasCollapsed = [...document.querySelectorAll(".topology-node-details")].some(item => item.hidden);
        actions.push(topologyContextAction("set-all-topology-nodes", hasCollapsed ? "Expand all details" : "Collapse all details", { expanded: hasCollapsed }, hasCollapsed ? "expand" : "collapse"));
      }
      actions.push(topologyContextAction("filter-topology-node-workloads", "Show project workloads", { connection, search: project }, "workloads"));
      actions.push(topologyContextAction("compose-logs", "Project logs", { connection, project }, "logs"));
      if (managed) actions.push(topologyContextAction("compose-preview", "Manage project", { connection, project }, "restart"));
    } else if (role === "focus") {
      actions.push(topologyContextAction("open-topology-logs", "Open logs", { request: node.dataset.topologyRequest || "" }, "logs"));
      actions.push(topologyContextAction("open-topology-project", "Open project topology", { connection, project }, "topology"));
      actions.push(topologyContextAction("filter-topology-node-workloads", "Show in workloads", { connection, search: label }, "workloads"));
      if (managed && containerID) {
        const lifecycleAction = node.dataset.topologyLifecycleAction;
        actions.push(`<div class="topology-context-separator" role="separator"></div>`);
        if (lifecycleAction) actions.push(topologyContextAction(`${lifecycleAction}-docker-container`, lifecycleAction === "start" ? "Start container" : "Stop container", { connection, container: containerID, name: label }, lifecycleAction));
        actions.push(topologyContextAction("restart-docker-container", "Restart container", { connection, container: containerID, name: label }, "restart"));
        actions.push(topologyContextAction("delete-docker-container", "Delete container", { connection, container: containerID, name: label }, "delete"));
      }
    } else if (role === "service" || role === "dependency") {
      if (focus) actions.push(topologyContextAction("open-topology-connected", "Open connected view", { connection, project, focus }, "connected"));
      if (details) actions.push(topologyContextAction("toggle-topology-context-node", expanded ? "Collapse details" : "Show containers", { node: node.id }, expanded ? "collapse" : "containers"));
      actions.push(topologyContextAction("compose-logs", "Service logs", { connection, project, service: label }, "logs"));
      if (managed) actions.push(topologyContextAction("compose-preview", "Manage service", { connection, project, service: label }, "restart"));
      actions.push(topologyContextAction("filter-topology-node-workloads", "Show service workloads", { connection, search: label }, "workloads"));
    } else if (details) {
      actions.push(topologyContextAction("toggle-topology-context-node", expanded ? "Hide attachments" : "Show attached containers", { node: node.id }, expanded ? "collapse" : "attachments"));
    }

    actions.push(`<div class="topology-context-separator" role="separator"></div>`);
    actions.push(topologyContextAction("copy-topology-node-name", `Copy ${role === "project" ? "project name" : "name"}`, { value: label }, "copy"));
    document.body.insertAdjacentHTML("beforeend", `<div id="topology-context-menu" class="topology-context-menu" role="menu" aria-label="${html(label)} actions" data-owner="${html(node.id)}">
      <div class="topology-context-heading"><span class="topology-context-node-mark" aria-hidden="true">${html(mark)}</span><span><strong title="${html(label)}">${html(label)}</strong><small>${html(typeLabel)}</small></span></div>
      ${actions.join("")}
    </div>`);
    const menu = document.getElementById("topology-context-menu");
    if (!menu) return;
    node.classList.add("topology-node-context-active");
    const bounds = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(clientX, window.innerWidth - bounds.width - 8));
    const top = Math.max(8, Math.min(clientY, window.innerHeight - bounds.height - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    if (focusMenu) menu.querySelector('[role="menuitem"]')?.focus();
  }

  function bindTopologyCanvas() {
    const map = document.querySelector(".topology-map");
    const viewport = document.getElementById("topology-viewport");
    if (!map || !viewport) return;
    state.topologyObserver = new ResizeObserver(() => applyTopologyZoom(state.topologyZoom));
    state.topologyObserver.observe(map);
    state.topologyObserver.observe(viewport);
    const highlight = event => {
      const node = event.target.closest?.("[data-topology-node]");
      if (!node || !map.contains(node)) return;
      map.dataset.highlightNode = node.id;
      map.querySelectorAll(".topology-edge").forEach(edge => {
        edge.classList.toggle("active", edge.dataset.from === node.id || edge.dataset.to === node.id);
      });
    };
    const clearHighlight = event => {
      const node = event.target.closest?.("[data-topology-node]");
      if (node && event.relatedTarget && node.contains(event.relatedTarget)) return;
      delete map.dataset.highlightNode;
      map.querySelectorAll(".topology-edge.active").forEach(edge => edge.classList.remove("active"));
    };
    map.addEventListener("pointerover", highlight);
    map.addEventListener("pointerout", clearHighlight);
    map.addEventListener("focusin", highlight);
    map.addEventListener("focusout", clearHighlight);
    viewport.addEventListener("wheel", event => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      applyTopologyZoom(state.topologyZoom + (event.deltaY < 0 ? 0.1 : -0.1));
    }, { passive: false });
    viewport.addEventListener("keydown", event => {
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        applyTopologyZoom(state.topologyZoom + 0.1);
      } else if (event.key === "-") {
        event.preventDefault();
        applyTopologyZoom(state.topologyZoom - 0.1);
      } else if (event.key === "0") {
        event.preventDefault();
        applyTopologyZoom(1);
      }
    });
    updateTopologyExpandControl();
    requestAnimationFrame(() => applyTopologyZoom(state.topologyZoom));
  }

  function drawTopologyEdges() {
    state.topologyDrawFrame = 0;
    const map = document.querySelector(".topology-map");
    const svg = map?.querySelector(".topology-edge-layer");
    const root = document.getElementById("topology-project");
    if (!map || !svg || !root) return;
    const mapRect = map.getBoundingClientRect();
    const scale = state.topologyZoom || 1;
    const mapWidth = map.offsetWidth;
    const mapHeight = map.offsetHeight;
    svg.setAttribute("viewBox", `0 0 ${mapWidth} ${mapHeight}`);
    svg.setAttribute("width", mapWidth);
    svg.setAttribute("height", mapHeight);
    const pathFor = (from, to, kind) => {
      const fromRect = from.getBoundingClientRect();
      const toRect = to.getBoundingClientRect();
      const startX = (fromRect.right - mapRect.left) / scale;
      const startY = (fromRect.top + fromRect.height / 2 - mapRect.top) / scale;
      const endX = (toRect.left - mapRect.left) / scale;
      const endY = (toRect.top + toRect.height / 2 - mapRect.top) / scale;
      const bend = Math.max(34, Math.abs(endX - startX) * .48);
      return `<path class="topology-edge ${kind}" data-from="${html(from.id)}" data-to="${html(to.id)}" d="M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${(startX + bend).toFixed(1)} ${startY.toFixed(1)}, ${(endX - bend).toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}"></path>`;
    };
    const dependencyPathFor = (from, to) => {
      const fromRect = from.getBoundingClientRect();
      const toRect = to.getBoundingClientRect();
      const startX = (fromRect.right - mapRect.left) / scale;
      const startY = (fromRect.top + fromRect.height / 2 - mapRect.top) / scale;
      const endX = (toRect.right - mapRect.left) / scale;
      const endY = (toRect.top + toRect.height / 2 - mapRect.top) / scale;
      const sideX = Math.max(startX, endX) + 20;
      return `<path class="topology-edge dependency-edge" data-from="${html(from.id)}" data-to="${html(to.id)}" d="M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${sideX.toFixed(1)} ${startY.toFixed(1)}, ${sideX.toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}"></path>`;
    };
    const paths = [];
    const focus = document.getElementById("topology-focus");
    if (focus) {
      paths.push(pathFor(root, focus, "project-edge"));
      for (const dependency of document.querySelectorAll('[data-topology-role="dependency"]')) {
        paths.push(pathFor(dependency, focus, "dependency-edge"));
      }
      for (const targetID of String(focus.dataset.topologyTargets || "").split(/\s+/).filter(Boolean)) {
        const target = document.getElementById(targetID);
        if (target) paths.push(pathFor(focus, target, "resource-edge"));
      }
      svg.innerHTML = paths.join("");
      return;
    }
    document.querySelectorAll('[data-topology-role="service"]').forEach(service => {
      paths.push(pathFor(root, service, "project-edge"));
      for (const targetID of String(service.dataset.topologyTargets || "").split(/\s+/).filter(Boolean)) {
        const target = document.getElementById(targetID);
        if (target) paths.push(pathFor(service, target, "resource-edge"));
      }
      for (const dependencyID of String(service.dataset.topologyDependencies || "").split(/\s+/).filter(Boolean)) {
        const dependency = document.getElementById(dependencyID);
        if (dependency) paths.push(dependencyPathFor(service, dependency));
      }
    });
    svg.innerHTML = paths.join("");
  }

  function stopTopologyLayout() {
    state.topologyObserver?.disconnect();
    state.topologyObserver = null;
    if (state.topologyDrawFrame) cancelAnimationFrame(state.topologyDrawFrame);
    state.topologyDrawFrame = 0;
  }
  const resourceKinds = {
    images: { label: "Images", item: "image", metadata: "Size" },
    volumes: { label: "Volumes", item: "volume", metadata: "Driver" },
    networks: { label: "Networks", item: "network", metadata: "Driver" },
  };
  const resourceUsage = { referenced: "Referenced", unused: "Unused", unknown: "Unknown" };
  const resourcePageSize = 60;
  const resourceRefreshAge = 30_000;
  const dockerResources = { connection: "", inventory: null, fetchedAt: 0, controller: null, focus: null };

  function resourcesRoute(params = {}) {
    const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value)).toString();
    return query ? `/resources?${query}` : "/resources";
  }

  function resourceRouteState(params) {
    const kind = params.get("kind");
    const usage = params.get("usage");
    const page = Number(params.get("page"));
    return {
      connection_id: (params.get("connection_id") || "").slice(0, 128),
      kind: Object.hasOwn(resourceKinds, kind) ? kind : "images",
      q: (params.get("q") || "").slice(0, 200),
      usage: Object.hasOwn(resourceUsage, usage) ? usage : "",
      project: (params.get("project") || "").slice(0, 512),
      workload: (params.get("workload") || "").slice(0, 512),
      resource: (params.get("resource") || "").slice(0, 512),
      page: Number.isSafeInteger(page) && page > 1 ? Math.min(page, 100) : "",
      from: resourceRelatedRoute(params.get("from"), ["/activity", "/topology"]),
    };
  }

  function resourceRelatedRoute(value, allowed) {
    if (!value || value.length > 6000) return "";
    return allowed.includes(value.split("?", 1)[0]) ? value : "";
  }

  function resourceReturnParams() {
    const returnTo = resourceRelatedRoute(routeInfo().params.get("resources_return"), ["/resources"]);
    return returnTo ? { resources_return: returnTo } : {};
  }

  function resourceBackLink() {
    const { resources_return: returnTo } = resourceReturnParams();
    return returnTo ? `<a class="btn ghost small activity-back" href="#${html(returnTo)}">← Resources</a>` : "";
  }

  function openResourceScope(connectionID, context) {
    if (!connectionID) return "";
    return resourcesRoute({ connection_id: connectionID, ...context, from: location.hash.slice(1) });
  }

  function resourceConnections() {
    return state.connections.filter(item => item.kind === "docker" && item.mode === "direct");
  }

  function stopResourceInventory() {
    dockerResources.controller?.abort();
    dockerResources.controller = null;
  }

  function clearResourceInventory() {
    stopResourceInventory();
    dockerResources.connection = "";
    dockerResources.inventory = null;
    dockerResources.fetchedAt = 0;
    dockerResources.focus = null;
  }

  function renderResourcePage(selection, content, connection, actions = "", tabs = "") {
    const origin = selection.from ? navigation.parseRoute(selection.from) : null;
    const back = origin ? `<a class="btn ghost small activity-back" href="#${html(selection.from)}">← ${origin.path === "/topology" ? "Compose topology" : "Workload"}</a>` : "";
    if (selection.workload && selection.connection_id) {
      const project = origin?.params.get("connection_id") === selection.connection_id
        ? origin.params.get(origin.path === "/topology" ? "project" : "topology_project") : "";
      const request = { connection_id: selection.connection_id, kind: "Container", name: selection.workload, topology_project: selection.project || project || "", targets: [] };
      const workload = state.workloads.find(item => matchesWorkloadRequest(item, request));
      shell(`<section class="page activity-page resources-page">
        ${workloadViewHeader(request, "resources", workload, connection, request.name, back, actions)}
        ${tabs}
        ${content}
      </section>`, "workloads");
      if (connection && !workload && !state.workloadCachedConnections.has(connection.id)) {
        hydrateActivityContext(request, ++state.activityRenderID, "resources");
      }
      return;
    }
    shell(`<section class="page resources-page">
      ${back}
      <header class="page-header resources-header">
        <h1 class="page-title">Resources</h1>
        ${tabs}
        ${actions ? `<div class="header-actions">${actions}</div>` : ""}
      </header>
      ${content}
    </section>`, "resources");
  }

  async function renderDockerResources(params) {
    const route = state.route;
    const selection = resourceRouteState(params);
    if (!state.connections.length) {
      renderResourcePage(selection, '<div class="loading" role="status">Loading…</div>');
      try {
        await loadConnections();
      } catch (error) {
        if (route !== state.route || error instanceof AuthenticationRequired) return;
        renderResourcePage(selection, `<div class="notice error" role="alert">${html(error.message)}</div><button type="button" class="btn" data-nav="${html(resourcesRoute(selection))}">Retry</button>`);
        return;
      }
      if (route !== state.route) return;
    }
    const connections = resourceConnections();
    if (!selection.connection_id && connections.length) {
      selection.connection_id = connections[0].id;
      history.replaceState(history.state, "", `#${resourcesRoute(selection)}`);
    }
    const connection = connections.find(item => item.id === selection.connection_id);
    const contextual = Boolean(selection.workload && selection.connection_id);
    const connectionPicker = !contextual && connections.length ? resourceConnectionControl(connections, selection.connection_id) : "";
    const tabs = connection ? `<nav class="view-tabs resource-kind-tabs" aria-label="Resource type">${Object.entries(resourceKinds).map(([kind, item]) => `<a class="view-tab ${kind === selection.kind ? "active" : ""}" ${kind === selection.kind ? 'aria-current="page"' : ""} href="#${html(resourcesRoute({ ...selection, kind, resource: "", page: "" }))}">${item.label}</a>`).join("")}</nav>` : "";
    renderResourcePage(selection, connection ? `
        <div class="resource-filter-bar">
          <label class="resource-search"><span class="sr-only">Search ${resourceKinds[selection.kind].label.toLowerCase()}</span><input id="resource-search" class="field" type="search" placeholder="Search ${resourceKinds[selection.kind].label.toLowerCase()}…" autocomplete="off" maxlength="200" value="${html(selection.q)}"></label>
          ${connectionPicker}
          ${resourceUsageControl(selection.usage)}
          ${!contextual && (selection.project || selection.workload) ? `<a class="resource-scope" title="Clear resource scope" href="#${html(resourcesRoute({ ...selection, workload: "", project: "", resource: "", page: "" }))}"><span>${html(selection.workload || selection.project)}</span><span aria-hidden="true">×</span><span class="sr-only">Clear resource scope</span></a>` : ""}
        </div>
        <div id="resource-results"></div>` : `
        ${connectionPicker ? `<div class="resource-filter-bar">${connectionPicker}</div>` : ""}
        <div class="resource-empty"><h2>${connections.length ? "Docker connection unavailable" : "No direct Docker connections"}</h2><p>${contextual ? "Resources require an available direct Docker connection." : connections.length ? "Choose a Docker connection to view its resources." : "Add a Docker connection from Connections to view its images, volumes, and networks."}</p>${connections.length ? "" : '<a class="btn" href="#/connections">Open connections</a>'}</div>`,
      connection, connection ? '<button type="button" class="btn" data-action="refresh-docker-resources">Refresh</button>' : "", tabs);
    bindResourceFilters(selection);
    if (!connection) return;
    if (dockerResources.connection === selection.connection_id && dockerResources.inventory) {
      drawResourceResults(selection);
      if (Date.now() - dockerResources.fetchedAt < resourceRefreshAge) return;
    }
    await fetchResourceInventory(selection);
  }

  function resourceConnectionControl(connections, selected) {
    return resourcePicker("resource-connection", "Docker connection", "Choose a Docker connection", connections.map(item => [item.id, item.name]), selected);
  }

  function resourceUsageControl(selected) {
    return resourcePicker("resource-usage", "Container reference usage", "Any usage", [["all", "Any usage"], ...Object.entries(resourceUsage)], selected || "all");
  }

  function resourcePicker(id, label, placeholder, options, selected, showLabel = false) {
    const selectedLabel = options.find(([value]) => value === selected)?.[1] || "";
    return `<ui-combobox id="${id}" class="resource-picker" auto-highlight="always" default-value="${html(selectedLabel ? selected : "")}">
      ${showLabel ? `<span class="resource-picker-label">${label}</span>` : ""}
      <div class="resource-picker-field">
        <ui-combobox-input><input class="field" aria-label="${label}" placeholder="${placeholder}" value="${html(selectedLabel)}" autocomplete="off"></ui-combobox-input>
        <ui-combobox-trigger><button type="button" aria-label="Show ${label.toLowerCase()} options"><span aria-hidden="true"></span></button></ui-combobox-trigger>
      </div>
      <ui-combobox-content class="resource-picker-popup" align="start" side-offset="5" hidden>
        <ui-combobox-empty>No options found</ui-combobox-empty>
        <ui-combobox-list>${options.map(([value, name]) => `<ui-combobox-item value="${html(value)}" label="${html(name)}"><span>${html(name)}</span><ui-combobox-item-indicator aria-hidden="true">✓</ui-combobox-item-indicator></ui-combobox-item>`).join("")}</ui-combobox-list>
      </ui-combobox-content>
    </ui-combobox>`;
  }

  function bindResourceFilters(selection) {
    document.getElementById("resource-connection")?.addEventListener("valuechange", ({ detail }) => {
      if (!detail.value || detail.value === selection.connection_id) return;
      const current = resourceRouteState(routeInfo().params);
      navigate(resourcesRoute({ ...current, connection_id: detail.value, workload: "", project: "", resource: "", page: "", from: "" }));
    });
    document.getElementById("resource-search")?.addEventListener("input", ({ target }) => {
      replaceResourceFilters({ q: target.value, resource: "" });
    });
    document.getElementById("resource-usage")?.addEventListener("valuechange", ({ detail }) => {
      if (!detail.value) return;
      replaceResourceFilters({ usage: detail.value === "all" ? "" : detail.value, resource: "" });
    });
    document.getElementById("resource-results")?.addEventListener("click", event => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const link = event.target.closest("[data-resource-focus]");
      if (!link) return;
      const { resourceFocus: id } = link.dataset;
      dockerResources.focus = id;
      if (link.hash === location.hash) focusResourceResult();
    });
  }

  function focusResourceResult() {
    const id = dockerResources.focus;
    if (!id) return;
    dockerResources.focus = null;
    (document.getElementById(id) || document.getElementById("resource-search"))?.focus();
  }

  function resourceSize(bytes) {
    return bytes === 0 ? "0 B" : formatBytes(bytes);
  }

  function replaceResourceFilters(changes) {
    const selection = { ...resourceRouteState(routeInfo().params), page: "", ...changes };
    const hash = `#${resourcesRoute(selection)}`;
    history.replaceState(history.state, "", hash);
    const currentTab = document.querySelector('#workload-view-tabs a[aria-current="page"]');
    if (currentTab) currentTab.href = hash;
    if (dockerResources.inventory && dockerResources.connection === selection.connection_id) drawResourceResults(selection);
  }

  async function fetchResourceInventory(selection) {
    const results = document.getElementById("resource-results");
    const button = document.querySelector('[data-action="refresh-docker-resources"]');
    stopResourceInventory();
    const controller = new AbortController();
    dockerResources.controller = controller;
    const retained = dockerResources.connection === selection.connection_id && dockerResources.inventory;
    results?.setAttribute("aria-busy", "true");
    if (!retained && results) results.innerHTML = '<div class="loading" role="status">Reading Docker resources…</div>';
    if (button) button.disabled = true;
    try {
      const response = await api(`/api/v1/connections/${encodeURIComponent(selection.connection_id)}/docker/resources`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      dockerResources.connection = selection.connection_id;
      dockerResources.inventory = response;
      dockerResources.fetchedAt = Date.now();
      drawResourceResults(resourceRouteState(routeInfo().params));
    } catch (error) {
      if (controller.signal.aborted || error instanceof AuthenticationRequired || !results) return;
      const message = retained ? `Refresh failed. Showing the last inventory. ${error.message}` : error.message;
      if (retained) drawResourceResults(resourceRouteState(routeInfo().params), message);
      else results.innerHTML = `<div class="notice error" role="alert">${html(message)}</div>`;
    } finally {
      if (dockerResources.controller === controller) dockerResources.controller = null;
      if (button?.isConnected) button.disabled = false;
      results?.removeAttribute("aria-busy");
    }
  }

  function resourceInScope(item, selection) {
    const references = item.references || [];
    if (selection.workload) return references.some(ref => ref.name === selection.workload);
    if (!selection.project) return true;
    return item.compose_project === selection.project || references.some(ref => ref.compose_project === selection.project);
  }

  function resourceMatches(item, selection) {
    if (selection.usage && selection.usage !== item.usage) return false;
    if (!resourceInScope(item, selection)) return false;
    const query = selection.q.trim().toLowerCase();
    if (!query) return true;
    return [item.id, item.name, item.driver, item.scope, item.compose_project, item.compose_name, ...(item.tags || [])]
      .some(value => value?.toLowerCase().includes(query));
  }

  function drawResourceResults(selection, error = "") {
    const target = document.getElementById("resource-results");
    if (!target) return;
    const inventory = dockerResources.inventory;
    const collection = inventory[selection.kind];
    const items = collection.items || [];
    const matched = items.filter(item => resourceMatches(item, selection));
    const pages = Math.max(1, Math.ceil(matched.length / resourcePageSize));
    const page = Math.min(selection.page || 1, pages);
    const start = (page - 1) * resourcePageSize;
    const pageItems = matched.slice(start, start + resourcePageSize);
    const selected = items.find(item => item.id === selection.resource && resourceInScope(item, selection));
    const limitedScope = (selection.workload || selection.project) && items.some(item => item.reference_count > (item.references || []).length);
    const warning = collection.status === "partial"
      ? "Inventory is incomplete. Usage and reference counts may be incomplete."
      : limitedScope ? "Some container references are omitted, so this scope may miss matches." : "";
    const available = collection.status !== "unavailable";
    const type = resourceKinds[selection.kind];
    target.innerHTML = `
      ${error ? `<div class="notice error" role="alert">${html(error)}</div>` : ""}
      ${warning ? `<div class="notice warning" role="status">${html(warning)}</div>` : ""}
      <div class="resource-result-summary">
        <span role="status">${available ? `${matched.length.toLocaleString()}${matched.length === items.length ? "" : ` of ${items.length.toLocaleString()}`} ${items.length === 1 && matched.length === 1 ? type.item : type.label.toLowerCase()}` : `${type.label} unavailable`}</span>
        <time datetime="${html(inventory.observed_at)}">Read ${html(formatTime(inventory.observed_at))}</time>
      </div>
      <div class="resource-content ${selected ? "resource-content-selected" : ""}">
        ${available ? resourceTable(pageItems, selection, type, collection.status === "partial") : `<div class="resource-empty"><h2>${type.label} unavailable</h2><p>Docker did not return the ${type.item} list. Refresh to try again.</p></div>`}
        ${selected ? resourceDetail(selected, selection, type, collection.status === "partial", pageItems.indexOf(selected)) : selection.resource && available ? '<p class="notice info">This resource is no longer in the current inventory.</p>' : ""}
      </div>
      ${pages > 1 ? resourcePagination(selection, page, pages) : ""}`;
    focusResourceResult();
  }

  function resourceTable(items, selection, type, partial) {
    if (!items.length) {
      const filtered = selection.q || selection.usage || selection.project || selection.workload;
      const clearable = selection.q || selection.usage || (!selection.workload && selection.project);
      const cleared = { ...selection, q: "", usage: "", resource: "", page: "", project: selection.workload ? selection.project : "" };
      return `<div class="resource-empty"><h2>${filtered ? `No matching ${type.label.toLowerCase()}` : `No ${type.label.toLowerCase()} returned`}</h2>${clearable ? `<a class="btn" href="#${html(resourcesRoute(cleared))}">Clear filters</a>` : ""}</div>`;
    }
    return `<div class="table-scroll" role="region" aria-label="${type.label} inventory" tabindex="0"><table class="data-table resource-table">
      <thead><tr><th scope="col" aria-label="${type.item} name">Name</th><th scope="col">Usage</th><th scope="col">${type.metadata}</th></tr></thead>
      <tbody>${items.map((item, index) => {
        const active = item.id === selection.resource;
        const id = item.id.startsWith("sha256:") ? item.id.slice(7, 19) : item.id.slice(0, 12);
        const subtitle = selection.kind === "images" || selection.kind === "networks" ? id : item.compose_project;
        const value = selection.kind === "images" ? (item.size_bytes == null ? "—" : resourceSize(item.size_bytes)) : item.driver || "—";
        return `<tr class="${active ? "resource-row-selected" : ""}">
          <th scope="row" title="${html(item.name)}${subtitle ? ` · ${html(subtitle)}` : ""}"><a id="resource-row-${index}" class="resource-name" data-resource-focus="resource-detail-title" href="#${html(resourcesRoute({ ...selection, resource: item.id }))}" ${active ? 'aria-current="true"' : ""}>${html(item.name)}</a>${subtitle ? ` <small>· ${html(subtitle)}</small>` : ""}</th>
          <td><span class="resource-usage-state ${html(item.usage)}">${html(resourceUsage[item.usage] || "Unknown")}</span>${item.reference_count ? ` <small>· ${partial ? "≥ " : ""}${item.reference_count.toLocaleString()} ${item.reference_count === 1 ? "container" : "containers"}</small>` : ""}</td>
          <td>${html(value)}</td>
        </tr>`;
      }).join("")}</tbody></table></div>`;
  }

  function resourceDetail(item, selection, type, partial, rowIndex) {
    const resourcePath = resourcesRoute(selection);
    const references = item.references || [];
    const projectLink = project => `/topology?${new URLSearchParams({ connection_id: selection.connection_id, project, resources_return: resourcePath })}`;
    const facts = [
      ["ID", item.id === item.name ? "" : item.id, "mono"],
      ["Driver", item.driver, ""],
      ["Scope", item.scope, ""],
      ["Size", item.size_bytes == null ? "" : resourceSize(item.size_bytes), ""],
      ["Created", item.created_at ? formatTime(item.created_at, true) : "", ""],
      ["Compose name", item.compose_name, ""],
    ];
    return `<aside class="resource-detail" aria-labelledby="resource-detail-title">
      <header>
        <div><div class="resource-detail-kind">${type.item}</div><h2 id="resource-detail-title" tabindex="-1">${html(item.name)}</h2></div>
        <a class="btn ghost small" data-resource-focus="${rowIndex >= 0 ? `resource-row-${rowIndex}` : "resource-search"}" href="#${html(resourcesRoute({ ...selection, resource: "" }))}" aria-label="Close resource details">Close</a>
      </header>
      ${facts.some(([, value]) => value) ? `<dl>${facts.filter(([, value]) => value).map(([label, value, format]) => `<div><dt>${label}</dt><dd class="${format}">${html(value)}</dd></div>`).join("")}</dl>` : ""}
      ${item.tags?.length > 1 ? `<section><h3>Tags</h3><ul class="resource-tags">${item.tags.map(tag => `<li><code>${html(tag)}</code></li>`).join("")}</ul></section>` : ""}
      ${item.compose_project ? `<section><h3>Compose project</h3><a href="#${html(projectLink(item.compose_project))}">${html(item.compose_project)}</a></section>` : ""}
      <section>
        <h3>Container references${item.reference_count ? ` <span>${partial ? "≥ " : ""}${item.reference_count.toLocaleString()}</span>` : ""}</h3>
        ${references.length ? `<div class="table-scroll resource-references" role="region" aria-label="Container references" tabindex="0"><table class="data-table">
          <thead><tr><th scope="col">Container</th><th scope="col">State</th><th scope="col">Compose project / service</th></tr></thead><tbody>${references.map(ref => {
          const activityPath = `/activity?${new URLSearchParams({ connection_id: selection.connection_id, kind: "Container", name: ref.name, topology_project: ref.compose_project || "", resources_return: resourcePath })}`;
          return `<tr><th scope="row"><a href="#${html(activityPath)}">${html(ref.name)}</a></th><td>${html(ref.state || "—")}</td>
            <td>${ref.compose_project ? `<a href="#${html(projectLink(ref.compose_project))}">${html([ref.compose_project, ref.compose_service].filter(Boolean).join(" / "))}</a>` : "—"}</td></tr>`;
        }).join("")}</tbody></table></div>` : `<p>${item.usage === "unused" ? "No containers on this connection reference this resource." : "Container references could not be verified."}</p>`}
        ${item.reference_count > references.length ? `<p>Showing ${references.length} of ${item.reference_count.toLocaleString()} observed references.</p>` : ""}
      </section>
    </aside>`;
  }

  function resourcePagination(selection, page, pages) {
    const link = (number, title) => `<a class="btn small" href="#${html(resourcesRoute({ ...selection, page: number === 1 ? "" : number, resource: "" }))}">${title}</a>`;
    return `<nav class="resource-pagination" aria-label="Resource pages"><span>Page ${page} of ${pages}</span><div>${page > 1 ? link(page - 1, "Previous") : ""}${page < pages ? link(page + 1, "Next") : ""}</div></nav>`;
  }

  registerActionHandler("docker resources", ["refresh-docker-resources"], async action => {
    switch (action) {
      case "refresh-docker-resources":
        await fetchResourceInventory(resourceRouteState(routeInfo().params));
        break;
    }
  });

  async function renderConnections() {
    loadingPage("connections", "Connections");
    await Promise.all([loadConnections(), state.settings ? Promise.resolve() : loadSettings()]);
    drawConnections();
  }

  function drawConnections() {
    const filterWasFocused = document.activeElement?.matches('[data-action="filter-connections"]');
    const remoteAgents = remoteAgentsAvailable();
    const availableConnections = remoteAgents ? state.connections : state.connections.filter(item => item.mode !== "agent");
    const filter = !remoteAgents && state.connectionFilter === "agents" ? "all" : state.connectionFilter || "all";
    state.connectionFilter = filter;
    const filtered = availableConnections.filter(item => {
      if (filter === "kubernetes") return item.kind === "kubernetes" && item.mode !== "agent";
      if (filter === "docker") return item.kind === "docker" && item.mode !== "agent";
      if (filter === "agents") return remoteAgents && item.mode === "agent";
      return true;
    });
    const attention = availableConnections.filter(item => ["bad", "warn"].includes(connectionStatusClass(item.status?.state))).length;
    shell(`<section class="page connections-page">
      <header class="page-header">
        <h1 class="page-title">Connections</h1>
        ${availableConnections.length ? `<div class="view-tabs connection-filters" role="group" aria-label="Filter connections">
          ${connectionFilterButton("all", "All")}
          ${connectionFilterButton("kubernetes", "Kubernetes")}
          ${connectionFilterButton("docker", "Docker")}
          ${remoteAgents ? connectionFilterButton("agents", "Agents") : ""}
        </div>` : ""}
        <div class="header-actions"><button type="button" class="btn primary" data-action="add-connection">Add connection</button></div>
      </header>
      ${availableConnections.length ? `
        <div class="connection-status-strip" aria-label="Connection overview">
          <span>${availableConnections.length} configured</span>
          ${attention ? `<span class="connection-attention">${attention} need attention</span>` : ""}
        </div>
        <section class="connection-registry">
          ${filtered.length ? `<div class="connection-registry-scroll" role="region" aria-label="Connection inventory" tabindex="0">
            <div class="connection-registry-table" role="table" aria-label="Connections">
              <div class="connection-registry-head" role="row"><span role="columnheader">Connection</span><span class="connection-route" role="columnheader">Route</span><span class="connection-access" role="columnheader">Access</span><span role="columnheader">State</span><span class="connection-contact" role="columnheader">Last contact</span><span role="columnheader" aria-label="Actions"></span></div>
              <div class="connection-registry-body" role="rowgroup">${filtered.map(connectionRegistryRow).join("")}</div>
            </div>
          </div>` : `<div class="connection-filter-empty">No connections match this view.</div>`}
        </section>` : connectionOnboarding()}
    </section>`, "connections");
    if (filterWasFocused) document.querySelector('.connection-filters .view-tab.active')?.focus();
  }

  function connectionFilterButton(value, label) {
    const active = state.connectionFilter === value;
    return `<button type="button" class="view-tab${active ? " active" : ""}" data-action="filter-connections" data-filter="${value}" aria-pressed="${active}">${label}</button>`;
  }

  function connectionOnboarding() {
    return `<section class="connection-onboarding">
      <h2>Connect your first runtime</h2>
      <div class="connection-choice-list">
        ${connectionChoice("Kubernetes", "Kubeconfig, OpenShift, EKS, GKE, or AKS", "kubernetes")}
        ${connectionChoice("Docker", "Local socket, SSH host, or remote Engine API", "docker")}
        ${remoteAgentsAvailable() ? connectionChoice("Remote agent", "Kubernetes and Docker", "agent") : ""}
      </div>
    </section>`;
  }

  function connectionChoice(title, copy, kind) {
    return `<button type="button" class="connection-choice" data-action="add-connection-kind" data-kind="${kind}">
      <span><strong>${title}</strong><small>${copy}</small></span><span class="connection-choice-arrow" aria-hidden="true">→</span>
    </button>`;
  }

  function connectionRegistryDetails(item) {
    const status = item.status || { state: "configured" };
    const route = item.mode === "agent"
      ? ((item.deployment?.mode === "temporary" || item.agent?.run_mode === "temporary") ? "Temporary agent" : item.ssh ? "SSH-managed agent" : "Remote agent")
      : item.ssh && item.http_proxy ? "SSH + HTTP proxy" : item.ssh ? "SSH" : item.http_proxy ? "HTTP proxy" : "Direct";
    const access = item.kind === "docker" && item.mode !== "agent" && item.access_mode === "manage" ? "Manage containers" : "View only";
    return {
      kind: item.kind === "kubernetes" ? "Kubernetes" : "Docker",
      access,
      route,
      scope: connectionScope(item),
      status: status.state || "configured",
      message: status.message,
      contact: item.mode === "agent" ? (status.last_seen ? relativeTime(status.last_seen) : "Waiting") : "On demand",
    };
  }

  function connectionRegistryRow(item) {
    const details = connectionRegistryDetails(item);
    const menuID = `connection-actions-${item.id}`;
    return `<div class="connection-registry-row" role="row">
      <div class="connection-runtime" role="rowheader"><button type="button" class="registry-record-name" data-action="view-connection-details" data-id="${html(item.id)}" aria-haspopup="dialog" title="${html(`${item.name} · ${details.kind}`)}">${html(item.name)}</button><span class="connection-kind">${details.kind}</span></div>
      <div class="connection-route" role="cell" title="${html(`${details.route} · ${details.scope}`)}"><span>${details.route}</span><span class="connection-target"> · ${html(details.scope)}</span></div>
      <span class="connection-access" role="cell">${details.access}</span>
      <div class="connection-state" role="cell"><span class="status ${connectionStatusClass(details.status)}" title="${html(details.message || details.status)}">${html(details.status)}</span></div>
      <span class="connection-contact" role="cell">${html(details.contact)}</span>
      <div class="connection-row-actions" role="cell">
        <div class="connection-action-menu">
          <button type="button" class="connection-menu-trigger" data-action="toggle-connection-menu" aria-label="Actions for ${html(item.name)}" aria-haspopup="menu" aria-controls="${html(menuID)}" aria-expanded="false">
            <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="4" cy="10" r="1.4"></circle><circle cx="10" cy="10" r="1.4"></circle><circle cx="16" cy="10" r="1.4"></circle></svg>
          </button>
          <div id="${html(menuID)}" class="connection-menu" role="menu" aria-label="${html(item.name)} actions" hidden>
            <button type="button" role="menuitem" data-action="edit-connection" data-id="${html(item.id)}">Edit</button>
            ${item.kind === "docker" ? `<button type="button" role="menuitem" data-action="view-watchtower" data-id="${html(item.id)}">Watchtower updates</button>` : ""}
            <button type="button" role="menuitem" data-action="view-connection-workloads" data-id="${html(item.id)}">View workloads</button>
            <button type="button" role="menuitem" data-action="test-connection" data-id="${html(item.id)}">Test</button>
            <div class="connection-menu-separator" role="separator"></div>
            <button type="button" class="danger" role="menuitem" data-action="delete-connection" data-id="${html(item.id)}">Delete</button>
          </div>
        </div>
      </div>
    </div>`;
  }

  function showConnectionRegistryDetails(item) {
    const details = connectionRegistryDetails(item);
    showRegistryRecordDetails(item.name, [
      ["Runtime", details.kind], ["Access", details.access], ["Route", details.route], ["Target", details.scope],
      ["State", details.status], ["Last contact", details.contact],
      ...(details.message ? [["Status message", details.message]] : []),
    ]);
  }

  function showRegistryRecordDetails(name, fields) {
    showModal(`<div class="modal-header"><h2 class="modal-title">${html(name)}</h2><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div>
      <div class="modal-body"><dl>${fields.map(([label, value]) => `<div><dt>${html(label)}</dt><dd>${html(value)}</dd></div>`).join("")}</dl></div>`, "registry-record-modal");
  }

  function closeConnectionMenus(restoreFocus = false) {
    let closedWorkloadMenu = false;
    document.querySelectorAll(".connection-action-menu").forEach(field => {
      const menu = field.querySelector(".connection-menu");
      const trigger = field.querySelector(".connection-menu-trigger");
      if (!menu || menu.hidden) return;
      if (field.classList.contains("workload-action-menu")) {
        closedWorkloadMenu = true;
        state.workloadPendingMenuFocus = restoreFocus && state.workloadViewPending ? menu.id : "";
      }
      menu.hidden = true;
      trigger?.setAttribute("aria-expanded", "false");
      if (restoreFocus) trigger?.focus();
    });
    if (closedWorkloadMenu) flushPendingWorkloadView();
  }

  function workloadActionMenuOpen() {
    return Boolean(document.querySelector("#workload-content .workload-action-menu .connection-menu:not([hidden])"));
  }

  function flushPendingWorkloadView() {
    if (!state.workloadViewPending) return;
    queueMicrotask(() => {
      if (!state.workloadViewPending || state.route?.path !== "/workloads" || state.workloadScrollActive || workloadActionMenuOpen()) return;
      const focusMenuID = state.workloadPendingMenuFocus;
      state.workloadPendingMenuFocus = "";
      state.workloadViewPending = false;
      updateWorkloadView();
      if (!focusMenuID) return;
      const trigger = [...document.querySelectorAll(".workload-action-menu .connection-menu-trigger")]
        .find(item => item.getAttribute("aria-controls") === focusMenuID);
      trigger?.focus();
    });
  }

  function positionConnectionActionMenu(menu) {
    const bounds = menu.parentElement.getBoundingClientRect();
    const gap = 6;
    const margin = 8;
    const { width, height } = menu.getBoundingClientRect();
    const roomBelow = window.innerHeight - bounds.bottom;
    const above = roomBelow < height + gap + margin && bounds.top > roomBelow;
    const top = above ? bounds.top - height - gap : bounds.bottom + gap;
    menu.style.top = `${Math.max(margin, Math.min(top, window.innerHeight - height - margin))}px`;
    menu.style.left = `${Math.max(margin, Math.min(bounds.right - width, window.innerWidth - width - margin))}px`;
  }

  function toggleConnectionMenu(field, focusFirst = false) {
    if (!field) return;
    const menu = field.querySelector(".connection-menu");
    const trigger = field.querySelector(".connection-menu-trigger");
    if (!menu || !trigger) return;
    const open = menu.hidden;
    closeConnectionMenus();
    if (!open) return;
    menu.hidden = false;
    positionConnectionActionMenu(menu);
    trigger.setAttribute("aria-expanded", "true");
    if (focusFirst) requestAnimationFrame(() => menu.querySelector('[role="menuitem"]')?.focus());
  }

  function connectionScope(item) {
    if (item.mode === "agent") {
      if (item.ssh?.host) return `${item.kind === "docker" ? "Docker" : "Kubernetes"} on ${sshTarget(item.ssh)}`;
      const namespaces = item.deployment?.namespaces || item.agent?.namespaces || [];
      return namespaces.length ? namespaces.join(", ") : "All permitted namespaces";
    }
    if (item.ssh?.host) {
      const remote = sshTarget(item.ssh);
      const target = item.kind === "docker" ? `${remote} · ${item.docker?.endpoint || "/var/run/docker.sock"}` : `${remote} · ${item.kubernetes?.kubeconfig_path || "~/.kube/config"}`;
      return item.http_proxy?.display_url ? `${target} · via ${item.http_proxy.display_url}` : target;
    }
    if (item.kind === "docker") {
      const target = item.docker?.endpoint || "Docker Engine";
      return item.http_proxy?.display_url ? `${target} · via ${item.http_proxy.display_url}` : target;
    }
    const source = item.kubernetes?.kubeconfig_source === "stored" ? "Stored kubeconfig" : item.kubernetes?.kubeconfig_path || "Kubeconfig";
    const target = item.kubernetes?.context ? `${source} · ${item.kubernetes.context}` : source;
    return item.http_proxy?.display_url ? `${target} · via ${item.http_proxy.display_url}` : target;
  }

  function sshTarget(value) {
    const user = value?.user ? `${value.user}@` : "";
    const port = value?.port && value.port !== 22 ? `:${value.port}` : "";
    return `${user}${value?.host || "SSH host"}${port}`;
  }

  function connectionStatusClass(value) {
    value = String(value || "").toLowerCase();
    if (/error|failed/.test(value)) return "bad";
    if (/connecting|expir|offline|disconnected/.test(value)) return "warn";
    if (/connected|ready/.test(value)) return "good";
    return "info";
  }

  async function renderSettings() {
    loadingPage("settings", "Settings");
    await Promise.all([loadSettings(), loadSSHProfiles()]);
    if (state.settingsTab === "ssh") {
      renderSSHProfileSettings();
      return;
    }
    const settings = state.settings;
    const version = state.meta?.version || "development";
    shell(`<section class="page settings-page">
      <header class="page-header">
        <h1 class="page-title">Settings</h1>
        ${settingsTabs("general")}
        <div class="header-actions"><button id="settings-save" class="btn primary" type="submit" form="settings-form" disabled>Saved</button></div>
      </header>
      <form id="settings-form" class="settings-instrument">
        <section class="settings-group">
          <div class="settings-group-heading">
            <div><h2>Live defaults</h2><p>Changes apply to new views.</p></div>
          </div>
          <div class="settings-row-list">
            <label class="settings-row">
              <span><strong>Initial log window</strong><small>Lines requested when a live log workbench opens.</small></span>
              <div class="field-with-unit"><input class="field" name="default_tail_lines" type="number" min="0" max="100000" value="${html(settings.default_tail_lines ?? 200)}"><span>lines</span></div>
            </label>
            <label class="settings-row">
              <span><strong>Workload overview refresh</strong><small>How often CPU and memory refresh on the workload list.</small></span>
              <div class="field-with-unit"><input class="field" name="overview_metrics_interval_seconds" type="number" min="10" max="3600" value="${html(settings.overview_metrics_interval_seconds ?? 30)}"><span>seconds</span></div>
            </label>
            <label class="settings-row">
              <span><strong>Open workload metrics</strong><small>Metric cadence while any workload is selected.</small></span>
              <div class="field-with-unit"><input class="field" name="selected_metrics_interval_seconds" type="number" min="1" max="300" value="${html(settings.selected_metrics_interval_seconds ?? 2)}"><span>seconds</span></div>
            </label>
          </div>
        </section>

        <section class="settings-group">
          <div class="settings-group-heading"><h2>Application</h2></div>
          <div class="settings-row-list">
            <div class="settings-row update-row"><span><strong title="${html(version)}">Runwake ${html(displayVersion(version))}</strong><small id="update-status" role="status">Check GitHub Releases for a newer signed build.</small></span><button type="button" class="btn" data-action="check-for-update">Check for update</button></div>
            <div class="settings-row"><span><strong>Diagnostics</strong><small>Export connection type, stream retry events, version, and status. Credentials and log content are excluded.</small></span><button type="button" class="btn" data-action="export-diagnostics">Export</button></div>
          </div>
        </section>

      </form>
    </section>`, "settings");
    const form = document.getElementById("settings-form");
    form.addEventListener("submit", saveSettings);
    const markDirty = () => {
      const button = document.getElementById("settings-save");
      if (!button) return;
      button.disabled = false;
      button.textContent = "Save changes";
    };
    form.addEventListener("input", markDirty);
    form.addEventListener("change", markDirty);
  }

  function settingsTabs(active) {
    return `<nav class="view-tabs settings-tabs" aria-label="Settings sections">
      <button type="button" class="view-tab ${active === "general" ? "active" : ""}" data-action="settings-tab" data-tab="general" aria-pressed="${active === "general"}">General</button>
      <button type="button" class="view-tab ${active === "ssh" ? "active" : ""}" data-action="settings-tab" data-tab="ssh" aria-pressed="${active === "ssh"}">SSH profiles</button>
    </nav>`;
  }

  async function checkForUpdate(button) {
    const status = document.getElementById("update-status");
    if (button) { button.disabled = true; button.textContent = "Checking…"; }
    try {
      const result = await api("/api/v1/update");
      const available = personal.compareVersions(result.latest, result.current) > 0;
      if (status) status.innerHTML = available
        ? `${html(displayVersion(result.latest || ""))} is available. <button type="button" class="table-text-action" data-action="open-release" data-url="${html(result.url)}">View release</button>`
        : `Latest release ${html(displayVersion(result.latest || result.current || ""))}.`;
    } catch (error) {
      if (status) status.textContent = `Update check failed: ${error.message}`;
    } finally {
      if (button) { button.disabled = false; button.textContent = "Check again"; }
    }
  }

  function renderSSHProfileSettings() {
    const profiles = state.sshProfiles;
    shell(`<section class="page settings-page">
      <header class="page-header">
        <h1 class="page-title">Settings</h1>
        ${settingsTabs("ssh")}
        <div class="header-actions"><button type="button" class="btn primary" data-action="add-ssh-profile">New profile</button></div>
      </header>
      <section class="ssh-profile-registry" aria-label="Saved SSH profiles">
        ${profiles.length ? `<div class="ssh-profile-list" role="region" aria-label="SSH profile inventory" tabindex="0">
          <div class="ssh-profile-table" role="table" aria-label="SSH profiles">
            <div class="ssh-profile-columns" role="row"><span role="columnheader">Profile</span><span class="ssh-profile-target" role="columnheader">Target</span><span class="ssh-profile-auth" role="columnheader">Authentication</span><span class="ssh-profile-verification" role="columnheader">Host verification</span><span class="ssh-profile-jump" role="columnheader">Jump host</span><span role="columnheader" aria-label="Actions"></span></div>
            <div role="rowgroup">${profiles.map(sshProfileRow).join("")}</div>
          </div>
        </div>` : `
          <div class="ssh-profile-empty">
            <h2>No SSH profiles yet</h2><p>Create a profile here or while adding a connection over SSH.</p>
          </div>`}
      </section>
    </section>`, "settings");
  }

  function sshProfileRegistryDetails(profile) {
    return {
      target: sshProfileTarget(profile),
      auth: profile.has_private_key ? "Stored key" : "SSH agent or default key",
      verification: profile.host_key_policy === "strict" ? "Known host required" : "Trust first use",
      jumpHost: profile.proxy_jump,
    };
  }

  function sshProfileRow(profile) {
    const details = sshProfileRegistryDetails(profile);
    return `<div class="ssh-profile-row" role="row">
      <div class="ssh-profile-identity" role="rowheader"><button type="button" class="registry-record-name" data-action="view-ssh-profile-details" data-id="${html(profile.id)}" aria-haspopup="dialog" title="${html(profile.name)}">${html(profile.name)}</button></div>
      <span class="ssh-profile-value ssh-profile-target mono" role="cell" title="${html(details.target)}">${html(details.target)}</span>
      <span class="ssh-profile-value ssh-profile-auth" role="cell">${details.auth}</span>
      <span class="ssh-profile-value ssh-profile-verification" role="cell">${details.verification}</span>
      <span class="ssh-profile-value ssh-profile-jump mono" role="cell"${details.jumpHost ? ` title="${html(details.jumpHost)}"` : ""}>${html(details.jumpHost || "—")}</span>
      <div class="ssh-profile-actions" role="cell"><button type="button" class="btn ghost small" data-action="test-ssh-profile" data-id="${html(profile.id)}" aria-label="Test ${html(profile.name)}">Test</button><button type="button" class="btn ghost small danger" data-action="delete-ssh-profile" data-id="${html(profile.id)}" aria-label="Remove ${html(profile.name)}">Remove</button></div>
    </div>`;
  }

  function showSSHProfileRegistryDetails(profile) {
    const details = sshProfileRegistryDetails(profile);
    showRegistryRecordDetails(profile.name, [
      ["Target", details.target], ["Authentication", details.auth], ["Host verification", details.verification],
      ...(details.jumpHost ? [["Jump host", details.jumpHost]] : []),
    ]);
  }

  function sshProfileTarget(profile) {
    const user = profile?.user ? `${profile.user}@` : "";
    const port = profile?.port && profile.port !== 22 ? `:${profile.port}` : "";
    return `${user}${profile?.host || "SSH host"}${port}`;
  }

  function showSSHProfileModal() {
    showModal(`<div class="modal-header"><div><h2 class="modal-title">New SSH profile</h2></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div>
      <div class="modal-body"><form id="ssh-profile-form">${sshProfileEditorFields()}</form></div>
      <div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="submit" form="ssh-profile-form" class="btn primary" id="ssh-profile-save">Save profile</button></div>`, "ssh-profile-modal");
    document.getElementById("ssh-profile-form").addEventListener("submit", event => {
      event.preventDefault();
      saveSSHProfile();
    });
  }

  function sshProfilePayload(data, prefix = "") {
    return {
      name: String(data.get(`${prefix}name`) || "").trim(),
      host: String(data.get(`${prefix}host`) || "").trim(),
      port: Number(data.get(`${prefix}port`) || 22),
      user: String(data.get(`${prefix}user`) || "").trim(),
      private_key: String(data.get(`${prefix}private_key`) || "").trim(),
      known_hosts_path: String(data.get(`${prefix}known_hosts_path`) || "").trim(),
      host_key_policy: String(data.get(`${prefix}host_key_policy`) || "accept-new"),
      proxy_jump: String(data.get(`${prefix}proxy_jump`) || "").trim(),
    };
  }

  async function saveSSHProfile() {
    const form = document.getElementById("ssh-profile-form");
    if (!form?.reportValidity()) return;
    const button = document.getElementById("ssh-profile-save");
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = "Saving…";
    try {
      const profile = await api("/api/v1/ssh-profiles", { method: "POST", body: JSON.stringify(sshProfilePayload(new FormData(form))) });
      state.sshProfiles.push(profile);
      state.sshProfiles.sort((a, b) => a.name.localeCompare(b.name));
      closeModal();
      toast("SSH profile saved");
      if (state.route?.path === "/settings") {
        renderSSHProfileSettings();
        document.querySelector('[data-action="add-ssh-profile"]')?.focus();
      }
    } catch (error) {
      toast(error.message, "error");
      button.disabled = false;
      button.textContent = "Save profile";
    }
  }

  async function saveInlineSSHProfile() {
    const fieldset = document.getElementById("ssh-inline-create");
    if (!fieldset) return;
    const controls = [...fieldset.querySelectorAll("input, textarea, select")];
    if (!controls.every(control => control.reportValidity())) return;
    const button = fieldset.querySelector('[data-action="save-inline-ssh-profile"]');
    const status = document.getElementById("ssh-profile-save-state");
    button.disabled = true;
    button.textContent = "Saving…";
    status.textContent = "Encrypting credentials…";
    try {
      const data = new FormData(document.getElementById("connection-form"));
      const profile = await api("/api/v1/ssh-profiles", { method: "POST", body: JSON.stringify(sshProfilePayload(data, "ssh_profile_")) });
      state.sshProfiles.push(profile);
      state.sshProfiles.sort((a, b) => a.name.localeCompare(b.name));
      const select = document.getElementById("ssh-profile-select");
      const createOption = select.querySelector('option[value="__new__"]');
      createOption.insertAdjacentHTML("beforebegin", `<option value="${html(profile.id)}">${html(profile.name)} — ${html(sshProfileTarget(profile))}</option>`);
      createOption.textContent = "New SSH profile…";
      select.value = profile.id;
      updateSSHProfileSelection();
      updateDockerConnectionName();
      invalidateConnectionTest();
      toast("SSH profile saved and selected");
    } catch (error) {
      status.textContent = error.message;
      button.disabled = false;
      button.textContent = "Save profile";
    }
  }

  async function saveSettings(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const button = document.getElementById("settings-save");
    button.disabled = true;
    button.textContent = "Saving…";
    let saved = false;
    try {
      const settings = {
        default_tail_lines: Number(data.get("default_tail_lines") || 0),
        overview_metrics_interval_seconds: Number(data.get("overview_metrics_interval_seconds") || 30),
        selected_metrics_interval_seconds: Number(data.get("selected_metrics_interval_seconds") || 2),
      };
      state.settings = await api("/api/v1/settings", { method: "PUT", body: JSON.stringify(settings) });
      toast("Settings saved");
      saved = true;
    } catch (error) {
      toast(error.message, "error");
    } finally {
      button.textContent = saved ? "Saved" : "Save changes";
      button.disabled = saved;
    }
  }
  function overviewFacts(title, rows) {
    const facts = rows.map(([label, value]) => {
      const entries = (Array.isArray(value) ? value : [value]).filter(item => item !== undefined && item !== null && item !== "");
      return entries.length ? `<div><dt>${html(label)}</dt><dd>${entries.map(item => `<span>${html(item)}</span>`).join("")}</dd></div>` : "";
    }).join("");
    return facts ? `<section class="overview-section"><h2>${html(title)}</h2><dl class="overview-facts">${facts}</dl></section>` : "";
  }

  function overviewTime(value) {
    if (!value || String(value).startsWith("0001-") || !Number.isFinite(Date.parse(value))) return "";
    return formatTime(value, true);
  }

  function workloadOverview(request, workload, pending = false, failure = "") {
    const error = failure || state.workloadErrors[request.connection_id];
    if (!workload) {
      const message = error || (pending ? "Looking up workload…" : "This workload was not found on the selected connection.");
      return `<p class="overview-message" role="status">${html(message)}</p>`;
    }
    const docker = workload.docker || {};
    const isContainer = String(workload.kind).toLowerCase() === "container";
    const imageUpdate = workloadImageUpdate(workload);
    const imageComparison = imageUpdate ? "At workload discovery, the local tag pointed to a different image on this Docker host."
      : isContainer ? "No local image change evidence available." : "";
    const registryCheck = workloadRegistryImageResult(workload);
    const registryStatus = workloadRegistryStatus(workload, registryCheck);
    const registryComparison = registryCheck?.status === "update_available"
      ? "New build. The configured tag pointed to a different image for this container’s platform."
      : registryCheck?.status === "current" ? "Tag current. The configured tag matched the running image for this container’s platform."
        : [registryStatus, registryCheck?.detail].filter(Boolean).join(". ");
    const registrySource = registryCheck?.registry_host
      || (registryCheck?.source === "registry" && registryCheck.status !== "unknown" ? "Public registry" : "");
    const imageChecks = overviewFacts("Image checks", [
      ["Image comparison", imageComparison],
      ["Local tag", imageUpdate?.reference],
      ["Container image ID", imageUpdate?.running_id],
      ["Local tag image ID", imageUpdate?.available_id],
      ["Registry check", registryComparison],
      ["Newer published tag", registryCheck?.newer_tag],
      ["Registry source", registrySource],
      ["Checked", overviewTime(registryCheck?.checked_at)],
      ["Running image config ID", registryCheck?.running_id],
      ["Registry image config ID", registryCheck?.registry_id],
    ]);
    const runtime = overviewFacts("Runtime", [
      ["Image", isContainer ? workloadImageReference(workload).reference : workload.images],
      ["Health", docker.health],
      ["Wake manager", docker.wake_manager === "routebell" ? "Routebell" : ""],
      ["Restart policy", docker.restart_policy],
      ["Stop reason", docker.stop_reason === "runwake" && dockerDormantState(workload) === "stopped" ? "Stopped by Runwake" : ""],
      ["Docker runtime error", docker.state_error ? "Reported by the Docker engine" : ""],
      ["Exit code", docker.exit_code],
      ["Termination", docker.oom_killed ? "Out of memory" : ""],
      ["Restarts", workload.restarts],
      ["Created", overviewTime(workload.created_at)],
      ["Started", overviewTime(docker.started_at) || overviewTime(workload.started_at)],
      ["Finished", overviewTime(docker.finished_at)],
      [isContainer ? "Container ID" : "UID", workload.uid],
    ]);
    const placement = isContainer ? overviewFacts("Container configuration", [
      ["Compose project", composeProjectName(workload)],
      ["Compose service", docker.compose_service || workload.labels?.["com.docker.compose.service"]],
      ["Depends on", docker.depends_on],
      ["Hostname", docker.hostname],
      ["Networks", docker.networks?.map(network => network.name)],
      ["Ports", docker.ports?.map(formatDockerPort)],
      ["Mounts", docker.mounts?.map(mount => [mount.name || mount.source, mount.destination].filter(Boolean).join(" → ") + (mount.read_only ? " (read-only)" : ""))],
    ]) : overviewFacts("Workload configuration", [
      ["Namespace", workload.namespace],
      ["Kind", workload.kind],
      ["Containers", workload.containers],
      ["Selector", workload.selector],
      ["Ready", workload.desired ? `${workload.ready || 0} of ${workload.desired}` : ""],
    ]);
    const sample = state.metrics.get(metricKey(workload));
    const readings = sample && !sample.error ? [
      ["CPU", formatCPU(sample)], ["Memory", formatMemory(sample)],
      ["Network received", sample.network_receive_bytes ? formatBytes(sample.network_receive_bytes) : ""],
      ["Processes", sample.pids],
    ].filter(([, value]) => value !== undefined && value !== null && value !== "") : [];
    const measuredAt = overviewTime(sample?.timestamp);
    const metricsURL = `#/activity?${activityQuery(request, { view: "metrics" })}`;
    const routes = workloadRouteLinks(workload);
    const routeSection = routes.length ? `<section class="overview-section overview-routes"><h2>Routes</h2><ul>${routes.map(({ url }) => `<li>${workloadRouteLink(url)}</li>`).join("")}</ul></section>` : "";
    return `${error ? `<p class="overview-message" role="status">Workload details unavailable · ${html(error)}</p>` : ""}
      <section class="overview-usage"><header><h2>Resource usage</h2><a href="${html(metricsURL)}">Live metrics <span aria-hidden="true">→</span></a></header>
      ${readings.length ? `<dl class="overview-readings">${readings.map(([label, value]) => `<div><dt>${html(label)}</dt><dd>${html(value)}</dd></div>`).join("")}</dl>${measuredAt ? `<p>Sampled ${html(measuredAt)}</p>` : ""}` : `<p>${html(sample?.error || "No resource sample available.")}</p>`}
      </section>
      <div class="overview-columns">
        ${runtime || imageChecks ? `<div>${runtime}${imageChecks}</div>` : ""}
        ${placement || routeSection ? `<div>${placement}${routeSection}</div>` : ""}
      </div>`;
  }

  function normalizedActivityMeta(value) {
    return String(value || "")
      .trim()
      .toLowerCase()
      .replace(/\s*\/\s*/g, "/")
      .replace(/\s+/g, " ");
  }

  function activityMetaLink(label, request, namespace = "", search = "", ariaLabel = "") {
    return `<button type="button" class="activity-meta-link" data-action="filter-workloads-from-activity" data-connection="${html(request.connection_id)}" data-namespace="${html(namespace)}" data-search="${html(search)}" aria-label="${html(ariaLabel)}">${html(label)}</button>`;
  }

  function activityMetaHTML(request, connection, workload) {
    if (request.targets?.length > 1) {
      const connections = new Set(request.targets.map(item => item.connection_id));
      const namespaces = new Set(request.targets.map(item => item.namespace).filter(Boolean));
      return `<span>${request.targets.length} workloads</span><span>${connections.size} connection${connections.size === 1 ? "" : "s"}</span>${namespaces.size ? `<span>${namespaces.size} namespace${namespaces.size === 1 ? "" : "s"}</span>` : ""}<span class="status good">Merged live stream</span>`;
    }
    const stateText = workload ? workloadStateText(workload, "State unavailable") : "State unavailable";
    const ready = workload?.desired && !dockerDormantState(workload) ? `${Number(workload.ready || 0)}/${workload.desired} ready` : "";
    const connectionName = connection?.name || request.connection_id;
    const showReady = ready && normalizedActivityMeta(ready) !== normalizedActivityMeta(stateText);
    return [
      activityMetaLink(connectionName, request, "", "", `Show workloads from ${connectionName}`),
      request.namespace
        ? activityMetaLink(request.namespace, request, request.namespace, "", `Show workloads in ${request.namespace}`)
        : "",
      activityMetaLink(request.kind, request, request.namespace, request.kind, `Show ${request.kind} workloads`),
      `<span class="status ${workload ? statusBucket(workload) : "other"}">${html(stateText)}</span>`,
      showReady ? `<span>${html(ready)}</span>` : "",
      workload?.restarts ? `<span>${workload.restarts} restarts</span>` : "",
    ].join("");
  }

  function activityTargets(params) {
    return navigation.activityTargets(params);
  }

  function activityQuery(request, extra = {}) {
    return navigation.activityQuery(request, extra);
  }

  function activityIcon(path) {
    return `<svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="${path}"/></svg>`;
  }

  function workloadBackButton() {
    return `<button type="button" class="btn ghost icon-button activity-back" data-action="back-workloads" title="Back to workloads" aria-label="Back to workloads">${activityIcon("M20 12H4m7-7-7 7 7 7")}</button>`;
  }

  function renderActivity(params) {
    const renderID = ++state.activityRenderID;
    const targets = activityTargets(params);
    const request = {
      connection_id: targets[0]?.connection_id || params.get("connection_id") || "",
      kind: targets[0]?.kind || params.get("kind") || "",
      namespace: targets[0]?.namespace || params.get("namespace") || "",
      name: targets[0]?.name || params.get("name") || "",
      pod: params.get("pod") || "",
      container: params.get("container") || "",
      topology_project: params.get("topology_project") || "",
      compose_logs: params.get("compose_logs") || "",
      update_attempt: params.get("update_attempt") || "",
      history_uid: params.get("history_uid") || "",
      history_time: params.get("history_time") || "",
      history_source: params.get("history_source") || "",
      history_return: resourceRelatedRoute(params.get("history_return"), ["/workloads"]),
      resources_return: resourceRelatedRoute(params.get("resources_return"), ["/resources"]),
      targets,
    };
    const view = request.update_attempt || targets.length > 1 ? "activity" : activityView(params);
    if (!request.connection_id || !request.kind || !request.name) {
      navigate("/workloads");
      return;
    }
    const workload = request.update_attempt ? null : state.workloads.find(item => matchesWorkloadRequest(item, request));
    const connection = state.connections.find(item => item.id === request.connection_id);
    const title = request.compose_logs || (targets.length > 1 ? `${targets.length} workloads` : workload?.name || request.name);
    personal.addRecent(state.personal, { key: targets.length > 1 ? `activity:${JSON.stringify(targets)}` : `workload:${metricKey(request)}`, label: title, detail: targets.length > 1 ? "Merged live logs" : `${connection?.name || request.connection_id} · ${request.namespace || request.kind}`, route: location.hash.replace(/^#/, "") });
    savePersonalState();
    const scopeEnabled = targets.length < 2 && supportsLogScope(request, connection);
    const targetProfile = logTargetProfile(request, workload);
    const content = view === "overview" ? `<div id="workload-overview" class="activity-overview">${workloadOverview(request, workload, true)}</div>` : view === "metrics" ? `
      <div id="metric-status" class="notice info stream-status">Opening metrics stream…</div>
      <dl class="metric-strip">
        <div><dt>CPU</dt><dd id="metric-cpu">—</dd></div>
        <div><dt>Memory</dt><dd id="metric-memory">—</dd></div>
        <div><dt>Network received</dt><dd id="metric-network-rx">—</dd></div>
        <div><dt>Processes</dt><dd id="metric-pids">—</dd></div>
      </dl>
      <div class="metric-plots">
        <section class="metric-plot"><div class="section-head"><h2 class="section-title">CPU</h2><span id="metric-cpu-unit" class="hint"></span></div><div id="metric-cpu-chart" class="metric-chart"><div class="stream-state">Waiting for samples…</div></div></section>
        <section class="metric-plot"><div class="section-head"><h2 class="section-title">Memory</h2><span id="metric-memory-unit" class="hint">Working set</span></div><div id="metric-memory-chart" class="metric-chart"><div class="stream-state">Waiting for samples…</div></div></section>
      </div>
      <section class="metric-containers"><div class="section-head"><h2 id="metric-containers-heading" class="section-title">Containers</h2><span id="metric-source" class="hint"></span></div><div id="metric-container-table" class="table-wrap table-scroll" role="region" aria-labelledby="metric-containers-heading" tabindex="0"><div class="stream-state">Waiting for samples…</div></div></section>` : `
      <section class="log-workbench inspector-collapsed" aria-label="Log workbench">
        <div class="log-command-layer">
        <div class="log-commandbar">
          <div class="log-find">
            <span class="log-find-icon" aria-hidden="true">${activityIcon("M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6")}</span>
            <input id="stream-search" class="field" type="search" autocomplete="off" placeholder="Find in logs" aria-label="Find in logs">
            <span id="log-match-count" class="log-match-count" hidden></span>
          </div>
          <div class="log-match-navigation" aria-label="Match navigation">
            <button type="button" class="btn small icon-button" data-action="previous-log-match" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled>${activityIcon("M12 20V4m-7 7 7-7 7 7")}</button>
            <button type="button" class="btn small icon-button" data-action="next-log-match" aria-label="Next match" title="Next match (Enter)" disabled>${activityIcon("M12 4v16m-7-7 7 7 7-7")}</button>
            <button type="button" class="btn small icon-button" data-action="log-jump-back" aria-label="Back to previous log position" title="Back to previous log position (Alt+Left)" disabled>${activityIcon("M20 12H4m7-7-7 7 7 7")}</button>
            <button type="button" class="btn small icon-button" data-action="log-jump-forward" aria-label="Forward to next log position" title="Forward to next log position (Alt+Right)" disabled>${activityIcon("M4 12h16m-7-7 7 7-7 7")}</button>
          </div>
          ${renderLogFormatMenu(logFormatterProfile(request).mode)}
          <label class="toggle log-follow" ${request.update_attempt ? "hidden" : ""}><input id="stream-follow" type="checkbox" checked> Follow</label>
          <button type="button" class="btn small" data-action="toggle-log-filters" aria-controls="log-filter-panel" aria-expanded="false">${activityIcon("M3 6h9m4 0h5M3 18h4m4 0h10M12 4h4v4h-4zM7 16h4v4H7z")} Filters <span id="log-filter-count" class="log-filter-badge" hidden></span></button>
          <button type="button" class="btn small" data-action="toggle-log-inspector" aria-controls="log-inspector" aria-expanded="false">${activityIcon("M3 4h18v16H3zM14 4v16")} Inspector</button>
          <button type="button" class="btn small" data-action="toggle-log-formatter" aria-expanded="false" aria-controls="log-formatter-panel" title="Edit custom format rule" aria-label="Format rule">${activityIcon("M8 6l-6 6 6 6M16 6l6 6-6 6M14 3l-4 18")}<span>Format rule</span></button>
          <button type="button" class="btn small icon-button" data-action="toggle-log-shortcuts" aria-label="Keyboard shortcuts" aria-controls="log-shortcut-panel" aria-expanded="false" title="Keyboard shortcuts">${activityIcon("M2 5h20v14H2zM6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15.5h8")}</button>
        </div>
        <div id="log-filter-panel" class="log-tool-panel log-filter-popover" aria-label="Log filters" hidden>
          <div class="log-tool-panel-heading"><div><strong>Filter logs</strong><small>Show only matching records in this stream.</small></div><button type="button" class="btn ghost small" data-action="clear-log-filters" disabled>Reset</button></div>
          <div class="log-filter-grid">
            <div class="log-filter-primary">
              <label>Level<select id="log-level-filter"><option value="">All levels</option><option value="error">Errors</option><option value="warning">Warnings</option><option value="info">Info</option><option value="debug">Debug / trace</option><option value="system">Runtime events</option></select></label>
              <label>Source<select id="log-source-filter"><option value="">All sources</option></select></label>
            </div>
            <div class="log-filter-builder">
              <div id="log-filter-row-path" class="log-filter-condition" hidden>
                <label>HTTP path<input id="log-http-path-filter" class="field mono" placeholder="/v1/auth"></label>
                <button type="button" class="btn ghost icon-button" data-action="remove-log-filter" data-filter="path" aria-label="Remove HTTP path filter" title="Remove filter">×</button>
              </div>
              <div id="log-filter-row-method" class="log-filter-condition" hidden>
                <label>Method<select id="log-http-method-filter"><option value="">Any method</option><option>GET</option><option>POST</option><option>PUT</option><option>PATCH</option><option>DELETE</option><option>OPTIONS</option><option>HEAD</option></select></label>
                <button type="button" class="btn ghost icon-button" data-action="remove-log-filter" data-filter="method" aria-label="Remove method filter" title="Remove filter">×</button>
              </div>
              <div id="log-filter-row-status" class="log-filter-condition" hidden>
                <label>Status<select id="log-http-status-filter"><option value="">Any status</option><option value="2xx">2xx</option><option value="3xx">3xx</option><option value="4xx">4xx</option><option value="5xx">5xx</option></select></label>
                <button type="button" class="btn ghost icon-button" data-action="remove-log-filter" data-filter="status" aria-label="Remove status filter" title="Remove filter">×</button>
              </div>
              <div id="log-filter-row-regex" class="log-filter-condition" hidden>
                <label>Find mode<select id="log-find-mode"><option value="text">Plain text</option><option value="regex">Regular expression</option></select></label>
                <button type="button" class="btn ghost icon-button" data-action="remove-log-filter" data-filter="regex" aria-label="Remove find mode filter" title="Remove filter">×</button>
              </div>
              <div id="log-filter-row-context" class="log-filter-condition context" hidden>
                <label>Before<input id="log-context-before" class="field" type="number" min="0" max="100" value="0"></label>
                <label>After<input id="log-context-after" class="field" type="number" min="0" max="100" value="0"></label>
                <button type="button" class="btn ghost icon-button" data-action="remove-log-filter" data-filter="context" aria-label="Remove match context filter" title="Remove filter">×</button>
              </div>
              <div class="log-filter-add-wrap">
                <button type="button" class="log-filter-add-button" data-action="toggle-log-filter-picker" aria-controls="log-filter-picker" aria-expanded="false"><span aria-hidden="true">+</span> Add filter</button>
                <div id="log-filter-picker" class="log-filter-picker" hidden>
                  <button type="button" data-action="add-log-filter" data-filter="path"><span>HTTP path</span><small>Match part of a request path</small></button>
                  <button type="button" data-action="add-log-filter" data-filter="method"><span>Method</span><small>GET, POST, PUT, and more</small></button>
                  <button type="button" data-action="add-log-filter" data-filter="status"><span>Status</span><small>Filter by HTTP status class</small></button>
                  <button type="button" data-action="add-log-filter" data-filter="regex"><span>Regular expression</span><small>Interpret the search query as regex</small></button>
                  <button type="button" data-action="add-log-filter" data-filter="context"><span>Match context</span><small>Show lines before and after matches</small></button>
                </div>
              </div>
            </div>
            <details class="log-filter-stream" ${request.update_attempt ? "hidden" : ""}>
              <summary><span><strong>Stream</strong><small>Previous logs · ${html(state.settings?.default_tail_lines ?? 200)} lines</small></span><span class="log-filter-stream-action">Change <span aria-hidden="true">›</span></span></summary>
              <div class="log-filter-stream-body">
                <label class="toggle"><input id="stream-previous" type="checkbox" checked> Previous logs</label>
                <label>Initial tail<input id="stream-tail" class="field" type="number" min="0" max="100000" value="${html(state.settings?.default_tail_lines ?? 200)}"></label>
                <div class="log-stream-actions"><button type="button" class="btn small" data-action="reconnect-stream">Reconnect</button><button type="button" class="btn small danger" data-action="clear-stream">Clear buffer</button></div>
              </div>
            </details>
          </div>
          <div id="log-filter-error" class="log-inline-error" hidden></div>
        </div>
        </div>
        <div id="log-formatter-panel" class="log-tool-panel" hidden>
          <div class="log-tool-panel-heading"><div><strong>Custom formatter</strong><small>Use named regular-expression captures in the output template.</small></div><button type="button" class="btn ghost small" data-action="reset-log-formatter">Reset</button></div>
          <div class="log-formatter-grid">
            <label>Pattern<input id="log-custom-pattern" class="field mono" placeholder="^(?&lt;time&gt;\\S+) (?&lt;level&gt;\\w+) (?&lt;message&gt;.*)$"></label>
            <label>Output template<input id="log-custom-template" class="field mono" placeholder="$level · $message"></label>
          </div>
          <div id="log-formatter-preview" class="log-formatter-preview">Select a record to preview this rule.</div>
        </div>
        <div id="log-shortcut-panel" class="log-shortcut-panel" hidden>
          <span><kbd>⌘/Ctrl F</kbd> Find</span><span><kbd>Enter</kbd> Next</span><span><kbd>Shift Enter</kbd> Previous</span><span><kbd>Alt ←</kbd> Back</span><span><kbd>/</kbd> Find</span><span><kbd>Esc</kbd> Clear</span><span><kbd>End</kbd> Latest</span>
        </div>
        <div class="log-stage-grid">
          <div class="log-evidence">
            <div id="event-log-window" class="event-log-window" hidden>
              <div class="event-log-window-details">
                <div><strong>Nearby logs</strong><time></time><span class="event-log-origin"></span></div>
                <span id="event-log-window-summary" role="status"></span>
              </div>
              <button type="button" class="btn small" data-action="close-event-log-window" ${request.update_attempt ? "hidden" : ""}>Back to stream</button>
            </div>
            <div class="log-canvas">
              <div id="stream" class="stream" tabindex="0" aria-label="Live log records"><div class="stream-state">Waiting for records…</div></div>
              <div id="log-position-rail" class="log-position-rail" aria-hidden="true"><span id="log-position-thumb"></span><div id="log-match-markers"></div></div>
            </div>
          </div>
          <aside id="log-inspector" class="log-inspector matches-idle" aria-label="Log navigation and record details" hidden>
            <section class="log-results-section">
              <div class="log-inspector-heading"><div><strong>Matches</strong><small id="log-results-summary">Add a query or filter</small></div><button type="button" class="btn ghost small" data-action="toggle-log-inspector">Close</button></div>
              <div id="log-results" class="log-results"><div class="log-inspector-empty">Search or apply filters to build a jump list.</div></div>
            </section>
            <section id="log-record-inspector" class="log-record-inspector">
              <div class="log-inspector-heading"><div><strong>Record details</strong></div>${investigationsAvailable() ? `<button type="button" class="btn ghost small" data-action="pin-selected-record" disabled>Pin</button>` : ""}</div>
              <div id="log-record-detail" class="log-record-detail"><div class="log-inspector-empty">Select a line in the log to see its details.</div></div>
            </section>
          </aside>
        </div>
        <div class="log-stream-state"><div class="log-stream-primary"><span id="stream-status" class="log-status" role="status" aria-live="polite" aria-atomic="true">${request.update_attempt ? "Loading recorded log window…" : "Opening live stream…"}</span><label class="log-events-toggle" title="Include runtime events" ${request.update_attempt ? "hidden" : ""}><input id="stream-events" type="checkbox"> Events</label></div><div class="log-stream-meta"><span id="log-buffer-count">0 records</span><output id="log-position" class="log-position">0%</output></div></div>
      </section>`;
    const actions = `${view === "activity" ? '<button type="button" class="btn" data-action="save-activity-view">Save view</button>' : ""}${investigationsAvailable() ? activeInvestigation() ? `<button type="button" class="btn" data-nav="/investigations">${html(activeInvestigation().name)} · ${activeInvestigation().evidence.length}</button>` : `<button type="button" class="btn" data-action="new-investigation">Start investigation</button>` : ""}${view === "metrics" && investigationsAvailable() ? `<button type="button" class="btn primary" data-action="pin-latest-metric">Pin latest sample</button>` : ""}`;
    shell(`<section class="page activity-page ${view === "activity" ? "activity-page-live" : ""}">
      ${workloadViewHeader(request, view, workload, connection, title, (request.history_return ? `<a class="btn ghost small activity-back" href="#${html(request.history_return)}" aria-label="Back to update history">← Update history</a>` : "") || resourceBackLink() || composeLogsBackLink(request), actions, view === "activity" && scopeEnabled ? renderLogScope(targetProfile) : "")}
      ${content}
    </section>`, "workloads");
    if (view === "metrics") {
      startMetricStream(request);
    } else if (view === "activity") {
      bindActivityControls(request);
      startActivityStream(request);
      openUpdateHistoryLogWindow(request);
      applyPendingActivityView();
    }
    hydrateActivityContext(request, renderID, view);
  }

  function workloadViewHeader(request, view, workload, connection, title, back, actions, scope = "") {
    return `<header class="page-header activity-header">
      <div class="activity-identity">${back || workloadBackButton()}<h1 id="activity-title" class="page-title activity-title" title="${html(title)}">${html(title)}</h1></div>
      ${workloadViewTabs(request, view, workload)}
      ${actions ? `<div class="header-actions">${actions}</div>` : ""}
    </header>
    <div class="activity-context"><div id="activity-meta" class="activity-meta">${activityMetaHTML(request, connection, workload)}</div>${scope}</div>`;
  }

  async function hydrateActivityContext(request, renderID, view) {
    const route = state.route;
    const pending = [];
    if (!state.settings && view !== "resources") pending.push(loadSettings());
    if (!state.connections.length) pending.push(loadConnections());
    if (!request.update_attempt && request.targets.length < 2 && !state.workloads.some(item => matchesWorkloadRequest(item, request))) pending.push(loadWorkloads([request.connection_id]));
    if (!pending.length && view !== "overview") return;
    const results = await Promise.allSettled(pending);
    const failure = results.find(result => result.status === "rejected")?.reason;
    if (renderID !== state.activityRenderID || state.route !== route) return;
    const workload = request.update_attempt ? null : state.workloads.find(item => matchesWorkloadRequest(item, request));
    const connection = state.connections.find(item => item.id === request.connection_id);
    if (failure instanceof AuthenticationRequired) return;
    const overview = document.getElementById("workload-overview");
    if (overview) overview.innerHTML = workloadOverview(request, workload, false, failure?.message);
    else if (failure) toast(`Workload details: ${failure.message}`, "error");
    const title = document.getElementById("activity-title");
    const meta = document.getElementById("activity-meta");
    const tabs = document.getElementById("workload-view-tabs");
    if (title) title.title = title.textContent = request.compose_logs || (request.targets?.length > 1 ? `${request.targets.length} workloads` : workload?.name || request.name);
    if (meta) meta.innerHTML = activityMetaHTML(request, connection, workload);
    if (tabs) tabs.outerHTML = workloadViewTabs(request, view, workload);
    if (view === "activity") updateLogTargetOptions(null, logTargetProfile(request, workload));
    if (!overview || !workload || !connection || !directDockerConnection(connection) || !workloadImageCheckIdentity(workload)) return;
    const schedule = workloadImageSchedules.get(connection.id);
    if (schedule && schedule.updatedAt === connection.updated_at && schedule.refreshAt > Date.now()) return;
    await loadWorkloadImageSchedule(connection);
    if (renderID === state.activityRenderID && state.route === route) {
      overview.innerHTML = workloadOverview(request, workload, false, failure?.message);
    }
  }

  function activityView(params) {
    const view = params.get("view");
    return view === "metrics" || view === "overview" ? view : "activity";
  }

  function workloadViewTabs(request, view, workload) {
    if (request.update_attempt) return "";
    const encodedRequest = encodeURIComponent(JSON.stringify(request));
    const project = request.topology_project || composeProjectName(workload);
    const topologyRequest = project && String(request.kind || "").toLowerCase() === "container"
      ? encodeURIComponent(JSON.stringify({ connection_id: request.connection_id, project, focus: workload?.name || request.name, ...(request.resources_return ? { resources_return: request.resources_return } : {}) }))
      : "";
    const connection = state.connections.find(item => item.id === request.connection_id);
    let resourceRoute = "";
    if (view === "resources") resourceRoute = location.hash.slice(1);
    else if (String(request.kind || "").toLowerCase() === "container" && connection && connection.mode !== "agent" && !resourceReturnParams().resources_return) {
      resourceRoute = openResourceScope(request.connection_id, { workload: workload?.name || request.name, project });
    }
    return `<nav id="workload-view-tabs" class="view-tabs" aria-label="Workload view">
      ${request.targets?.length > 1 ? "" : `<a class="view-tab ${view === "overview" ? "active" : ""}" ${view === "overview" ? 'aria-current="page"' : ""} href="#/activity?${html(activityQuery(request, { view: "overview" }).toString())}">Overview</a>`}
      <button type="button" class="view-tab ${view === "activity" ? "active" : ""}" ${view === "activity" ? 'aria-current="page"' : ""} data-action="show-activity-view" data-request="${encodedRequest}">Logs</button>
      ${request.targets?.length > 1 ? "" : `<button type="button" class="view-tab ${view === "metrics" ? "active" : ""}" ${view === "metrics" ? 'aria-current="page"' : ""} data-action="show-metrics-view" data-request="${encodedRequest}">Metrics</button>`}
      ${request.targets?.length > 1 ? "" : topologyRequest ? `<button type="button" class="view-tab ${view === "topology" ? "active" : ""}" ${view === "topology" ? 'aria-current="page"' : ""} data-action="show-topology-view" data-topology-request="${topologyRequest}">Topology</button>` : ""}
      ${request.targets?.length > 1 || !resourceRoute ? "" : `<a class="view-tab ${view === "resources" ? "active" : ""}" ${view === "resources" ? 'aria-current="page"' : ""} href="#${html(resourceRoute)}">Resources</a>`}
    </nav>`;
  }

  function bindActivityControls(request) {
    document.getElementById("stream-events")?.addEventListener("change", event => {
      const level = document.getElementById("log-level-filter");
      if (!event.target.checked && level?.value === "system") level.value = "";
      const retained = (state.stream?.records || []).filter(record => event.target.checked || !isRuntimeEventRecord(record));
      startActivityStream(request, retained, { liveOnly: true });
    });
    document.getElementById("stream-previous")?.addEventListener("change", () => startActivityStream(request));
    document.getElementById("stream-tail")?.addEventListener("change", () => startActivityStream(request));
    const profile = logFormatterProfile(request);
    const formatter = document.getElementById("log-formatter");
    const pattern = document.getElementById("log-custom-pattern");
    const template = document.getElementById("log-custom-template");
    if (formatter) formatter.value = profile.mode;
    updateLogFormatMenu(profile.mode);
    if (pattern) pattern.value = profile.pattern;
    if (template) template.value = profile.template;
    document.getElementById("stream-search")?.addEventListener("input", () => scheduleActivityRender(true));
    for (const id of ["log-level-filter", "log-source-filter", "log-http-path-filter", "log-http-method-filter", "log-http-status-filter", "log-find-mode", "log-context-before", "log-context-after"]) {
      document.getElementById(id)?.addEventListener("input", () => scheduleActivityRender(true));
      document.getElementById(id)?.addEventListener("change", () => scheduleActivityRender(true));
    }
    document.getElementById("log-level-filter")?.addEventListener("change", event => {
      const events = document.getElementById("stream-events");
      if (event.target.value === "system" && events && !events.checked) {
        events.checked = true;
        events.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    document.querySelectorAll("[data-log-menu-search]").forEach(input => {
      input.addEventListener("input", event => filterLogMenuOptions(event.target.closest(".log-menu-field"), event.target.value));
    });
    formatter?.addEventListener("change", event => {
      profile.mode = event.target.value;
      updateLogFormatMenu(profile.mode);
      if (profile.mode === "custom") setLogToolPanel("formatter", true);
      scheduleActivityRender(true);
    });
    const updateCustomFormatter = () => {
      profile.pattern = pattern?.value || "";
      profile.template = template?.value || "";
      profile.mode = "custom";
      if (formatter) formatter.value = "custom";
      updateLogFormatMenu("custom");
      scheduleActivityRender(true);
      renderLogFormatterPreview();
    };
    pattern?.addEventListener("input", debounce(updateCustomFormatter, 120));
    template?.addEventListener("input", debounce(updateCustomFormatter, 120));
    document.getElementById("stream-follow")?.addEventListener("change", event => {
      if (event.target.checked) {
        if (state.stream?.eventLogPivot) {
          closeEventLogWindow({ resume: true, restoreFocus: false });
          return;
        }
        scrollLogToLatest();
        setStreamStatus("Live · following latest", "info");
      } else {
        setStreamStatus("Paused · live logs still buffering", "warning");
      }
    });
    const stream = document.getElementById("stream");
    stream?.addEventListener("scroll", () => scheduleLogPositionUpdate(true), { passive: true });
  }

  function matchesWorkloadRequest(item, request) {
    return String(item.connection_id || "") === String(request.connection_id || "")
      && String(item.kind || "").trim().toLowerCase() === String(request.kind || "").trim().toLowerCase()
      && String(item.namespace || "") === String(request.namespace || "")
      && String(item.name || "") === String(request.name || "");
  }
  function logFormatterProfile(request) {
    const key = activityWorkloadKey(request);
    let profile = state.logFormatterByWorkload.get(key);
    if (!profile) {
      profile = { mode: "auto", pattern: "", template: "$message", overrides: new Map() };
      state.logFormatterByWorkload.set(key, profile);
    }
    return profile;
  }

  function activityWorkloadKey(request) {
    return [request.connection_id, request.namespace, request.kind, request.name].join("|");
  }

  function supportsLogScope(request, connection) {
    if (connection?.kind === "docker") return false;
    return !["container", "composeproject", "compose project"].includes(String(request.kind || "").trim().toLowerCase());
  }

  function logTargetProfile(request, workload) {
    const key = activityWorkloadKey(request);
    let profile = state.logTargetsByWorkload.get(key);
    if (!profile) {
      profile = { pods: new Set(), containers: new Set(), selectedPod: "", selectedContainer: "" };
      state.logTargetsByWorkload.set(key, profile);
    }
    if (String(request.kind || "").toLowerCase() === "pod" && request.name) profile.pods.add(request.name);
    for (const container of workload?.containers || []) if (container) profile.containers.add(container);
    if (request.pod) profile.pods.add(request.pod);
    if (request.container) profile.containers.add(request.container);
    profile.selectedPod = request.pod || "";
    profile.selectedContainer = request.container || "";
    return profile;
  }

  function renderLogScope(profile) {
    return `<div class="log-scope-bar">
      <small id="log-scope-summary">${html(logScopeSummary(profile))}</small>
      <div class="log-scope-controls">
        ${renderLogTargetMenu("pod", "Pod", profile.pods, profile.selectedPod, "All pods")}
        ${renderLogTargetMenu("container", "Container", profile.containers, profile.selectedContainer, "All containers")}
        <button type="button" class="btn ghost small" data-action="reset-log-scope" ${profile.selectedPod || profile.selectedContainer ? "" : "hidden"}>Reset</button>
      </div>
    </div>`;
  }

  function renderLogTargetMenu(target, label, values, selected, allLabel) {
    const menuID = `log-${target}-menu`;
    const optionsID = `${menuID}-options`;
    const optionCount = values.size + 1;
    return `<div class="log-menu-field" data-log-target="${target}">
      <span class="log-menu-caption">${html(label)}</span>
      <input id="stream-${target}" type="hidden" value="${html(selected)}">
      <button type="button" class="log-menu-trigger" data-action="toggle-log-menu" aria-label="${html(label)}: ${html(selected || allLabel)}" aria-haspopup="dialog" aria-controls="${menuID}" aria-expanded="false">
        <span data-log-menu-label>${html(selected || allLabel)}</span><span class="log-menu-chevron" aria-hidden="true"></span>
      </button>
      <div id="${menuID}" class="log-menu" role="dialog" aria-label="Choose ${html(label.toLowerCase())}" hidden>
        ${renderLogMenuSearch(`Search ${label.toLowerCase()}…`, optionsID)}
        <div class="log-menu-results-meta" data-log-menu-summary>${optionCount} options</div>
        <div id="${optionsID}" role="listbox" aria-label="${html(label)} options" data-log-menu-options>${logTargetOptions(values, selected, allLabel, target)}</div>
        ${renderLogMenuEmpty()}
      </div>
    </div>`;
  }

  function renderLogFormatMenu(selected) {
    const options = logFormatOptions();
    const menuID = "log-format-menu";
    const optionsID = `${menuID}-options`;
    return `<div class="log-menu-field log-formatter-control" data-log-format-menu>
      <span class="log-menu-caption">Format</span>
      <input id="log-formatter" type="hidden" value="${html(selected)}">
      <button type="button" class="log-menu-trigger" data-action="toggle-log-menu" aria-label="Format: ${html(logFormatLabel(selected))}" aria-haspopup="dialog" aria-controls="${menuID}" aria-expanded="false">
        <span data-log-menu-label>${html(logFormatLabel(selected))}</span><span class="log-menu-chevron" aria-hidden="true"></span>
      </button>
      <div id="${menuID}" class="log-menu log-format-menu" role="dialog" aria-label="Choose log format" hidden>
        ${renderLogMenuSearch("Search formats…", optionsID)}
        <div class="log-menu-results-meta" data-log-menu-summary>${options.length} options</div>
        <div id="${optionsID}" role="listbox" aria-label="Log format options" data-log-menu-options>
          ${options.map(option => `<button type="button" class="log-menu-option ${option.value === selected ? "selected" : ""}" role="option" aria-selected="${option.value === selected}" data-action="select-log-format" data-value="${option.value}" data-search="${html(`${option.label} ${option.value}`.toLowerCase())}"><span>${html(option.label)}</span><span class="log-menu-check" aria-hidden="true">✓</span></button>`).join("")}
        </div>
        ${renderLogMenuEmpty()}
      </div>
    </div>`;
  }

  function renderLogMenuSearch(placeholder, optionsID) {
    return `<label class="log-menu-search">
      <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.5"></circle><path d="m12.6 12.6 4 4"></path></svg>
      <input type="search" role="combobox" aria-autocomplete="list" aria-controls="${optionsID}" aria-expanded="true" autocomplete="off" placeholder="${html(placeholder)}" aria-label="${html(placeholder)}" data-log-menu-search>
      <button type="button" class="log-menu-search-clear" data-action="clear-log-menu-search" aria-label="Clear search" hidden>×</button>
    </label>`;
  }

  function renderLogMenuEmpty() {
    return `<div class="log-menu-empty" data-log-menu-empty hidden>
      <span class="log-menu-empty-icon" aria-hidden="true"><svg viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.5"></circle><path d="m12.6 12.6 4 4"></path></svg></span>
      <strong>No results</strong>
      <span>Try another search.</span>
    </div>`;
  }

  function logFormatOptions() {
    return [
      { value: "auto", label: "Auto" },
      { value: "raw", label: "Raw" },
      { value: "json", label: "JSON" },
      { value: "logfmt", label: "Key/value" },
      { value: "stack", label: "Stack trace" },
      { value: "custom", label: "Custom rule" },
    ];
  }

  function logFormatLabel(value) {
    return logFormatOptions().find(option => option.value === value)?.label || "Auto";
  }

  function logTargetOptions(values, selected, allLabel, target) {
    const items = [["", allLabel], ...[...values].sort((a, b) => a.localeCompare(b)).map(value => [value, value])];
    return items.map(([value, label]) => `<button type="button" class="log-menu-option ${value === selected ? "selected" : ""}" role="option" aria-selected="${value === selected}" data-action="select-log-target" data-target="${target}" data-value="${html(value)}" data-search="${html(String(label).toLowerCase())}"><span>${html(label)}</span><span class="log-menu-check" aria-hidden="true">✓</span></button>`).join("");
  }

  function filterLogMenuOptions(field, query) {
    if (!field) return [];
    const needle = String(query || "").trim().toLowerCase();
    const visible = [];
    field.querySelectorAll(".log-menu-option").forEach(option => {
      const matches = !needle || String(option.dataset.search || option.textContent || "").toLowerCase().includes(needle);
      option.hidden = !matches;
      if (matches) visible.push(option);
    });
    const empty = field.querySelector("[data-log-menu-empty]");
    if (empty) empty.hidden = visible.length > 0;
    const summary = field.querySelector("[data-log-menu-summary]");
    if (summary) {
      const total = field.querySelectorAll(".log-menu-option").length;
      summary.textContent = needle
        ? `${visible.length} result${visible.length === 1 ? "" : "s"}`
        : `${total} option${total === 1 ? "" : "s"}`;
    }
    const clear = field.querySelector(".log-menu-search-clear");
    if (clear) clear.hidden = !needle;
    return visible;
  }

  function focusLogMenuSearch(field, initialValue = "") {
    const search = field?.querySelector("[data-log-menu-search]");
    if (!search) {
      const options = [...(field?.querySelectorAll(".log-menu-option, .workload-selection-action") || [])].filter(option => !option.hidden && !option.disabled);
      const needle = String(initialValue || "").toLowerCase();
      const match = needle
        ? options.find(option => String(option.dataset.search || option.textContent || "").trim().toLowerCase().startsWith(needle))
        : options.find(option => option.classList.contains("selected"));
      requestAnimationFrame(() => (match || options[0])?.focus());
      return;
    }
    search.value = initialValue;
    filterLogMenuOptions(field, initialValue);
    requestAnimationFrame(() => {
      search.focus();
      search.setSelectionRange(search.value.length, search.value.length);
    });
  }

  function closeLogMenus(restoreFocus = false) {
    document.querySelectorAll(".log-menu-field").forEach(field => {
      const menu = field.querySelector(".log-menu");
      const trigger = field.querySelector(".log-menu-trigger");
      if (!menu || menu.hidden) return;
      menu.hidden = true;
      field.classList.remove("opens-up");
      field.classList.remove("aligns-right");
      trigger?.setAttribute("aria-expanded", "false");
      if (restoreFocus) trigger?.focus();
    });
  }

  function toggleLogMenu(field, forceOpen, focusSearch = false) {
    if (!field) return;
    const menu = field.querySelector(".log-menu");
    const trigger = field.querySelector(".log-menu-trigger");
    if (!menu || !trigger) return;
    const open = forceOpen ?? menu.hidden;
    closeLogMenus();
    if (!open) return;
    const bounds = field.getBoundingClientRect();
    const roomBelow = window.innerHeight - bounds.bottom;
    const requiredRoom = field.dataset.multiple === "true" ? Math.min(440, window.innerHeight * 0.7) : 240;
    field.classList.toggle("opens-up", roomBelow < requiredRoom && bounds.top > roomBelow);
    resetWorkloadFilterDraft(field);
    menu.hidden = false;
    const menuBounds = menu.getBoundingClientRect();
    field.classList.toggle("aligns-right", menuBounds.right > window.innerWidth - 12 && bounds.right - menuBounds.width >= 12);
    trigger.setAttribute("aria-expanded", "true");
    if (focusSearch) focusLogMenuSearch(field);
  }

  function updateLogFormatMenu(value) {
    const field = document.querySelector("[data-log-format-menu]");
    if (!field) return;
    const input = field.querySelector("#log-formatter");
    const label = field.querySelector("[data-log-menu-label]");
    const trigger = field.querySelector(".log-menu-trigger");
    if (input) input.value = value;
    if (label) label.textContent = logFormatLabel(value);
    if (trigger) trigger.setAttribute("aria-label", `Format: ${logFormatLabel(value)}`);
    field.querySelectorAll(".log-menu-option").forEach(option => {
      const selected = option.dataset.value === value;
      option.classList.toggle("selected", selected);
      option.setAttribute("aria-selected", String(selected));
    });
  }

  function selectLogFormat(value) {
    const formatter = document.getElementById("log-formatter");
    if (!formatter || !logFormatOptions().some(option => option.value === value)) return;
    formatter.value = value;
    updateLogFormatMenu(value);
    closeLogMenus(true);
    formatter.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function logScopeSummary(profile) {
    const discovered = [];
    if (profile.pods.size) discovered.push(`${profile.pods.size} pod${profile.pods.size === 1 ? "" : "s"}`);
    if (profile.containers.size) discovered.push(`${profile.containers.size} container${profile.containers.size === 1 ? "" : "s"}`);
    return discovered.length ? `${discovered.join(" · ")} seen` : "Stream scope";
  }

  function updateLogTargetOptions(record, suppliedProfile) {
    const stream = state.stream;
    const profile = suppliedProfile || stream?.targetProfile;
    if (!profile) return;
    if (record?.pod) profile.pods.add(record.pod);
    if (record?.container) profile.containers.add(record.container);
    const pod = document.getElementById("stream-pod");
    const container = document.getElementById("stream-container");
    const update = (input, values, selected, allLabel, target) => {
      if (!input) return;
      const signature = [...values].sort().join("\n");
      const field = input.closest(".log-menu-field");
      if (!field) return;
      const unchanged = input.dataset.targets === signature && input.value === selected;
      input.dataset.targets = signature;
      input.value = selected;
      field.querySelector("[data-log-menu-label]").textContent = selected || allLabel;
      if (unchanged) return;
      const trigger = field.querySelector(".log-menu-trigger");
      if (trigger) trigger.setAttribute("aria-label", `${target === "pod" ? "Pod" : "Container"}: ${selected || allLabel}`);
      const options = field.querySelector("[data-log-menu-options]");
      if (options) options.innerHTML = logTargetOptions(values, selected, allLabel, target);
      const search = field.querySelector("[data-log-menu-search]");
      if (search?.value) filterLogMenuOptions(field, search.value);
    };
    update(pod, profile.pods, profile.selectedPod, "All pods", "pod");
    update(container, profile.containers, profile.selectedContainer, "All containers", "container");
    const summary = document.getElementById("log-scope-summary");
    if (summary) summary.textContent = logScopeSummary(profile);
    const reset = document.querySelector('[data-action="reset-log-scope"]');
    if (reset) reset.hidden = !profile.selectedPod && !profile.selectedContainer;
  }

  function recordMatchesScope(record, pod, container) {
    if (pod && record.pod && record.pod !== pod) return false;
    if (container && record.container && record.container !== container) return false;
    return true;
  }

  function applyLogScope(request, selectedPod, selectedContainer) {
    const stream = state.stream;
    const profile = logTargetProfile(request);
    const pod = selectedPod ?? document.getElementById("stream-pod")?.value ?? "";
    const container = selectedContainer ?? document.getElementById("stream-container")?.value ?? "";
    if (pod) profile.pods.add(pod);
    if (container) profile.containers.add(container);
    if (request.pod === pod && request.container === container) return;
    const retained = (stream?.records || []).filter(record => recordMatchesScope(record, pod, container));
    profile.selectedPod = pod;
    profile.selectedContainer = container;
    request.pod = pod;
    request.container = container;
    const route = routeInfo();
    route.params.set("pod", pod);
    route.params.set("container", container);
    if (!pod) route.params.delete("pod");
    if (!container) route.params.delete("container");
    history.replaceState(null, "", `#/activity?${route.params.toString()}`);
    startActivityStream(request, retained);
    updateLogTargetOptions(null, profile);
    setStreamStatus(`Opening ${pod || "all pods"} · ${container || "all containers"}…`, "info");
  }
  function startActivityStream(request, retainedRecords = [], options = {}) {
    closeEventLogWindow({ restoreFocus: false });
    stopActivityStream();
    const events = document.getElementById("stream-events")?.checked === true;
    const previous = document.getElementById("stream-previous")?.checked !== false;
    const configuredTail = Math.max(0, Number(document.getElementById("stream-tail")?.value || state.settings?.default_tail_lines || 200));
    const tail = options.liveOnly ? -1 : configuredTail;
    const targets = request.targets?.length > 1 ? request.targets : [{ connection_id: request.connection_id, kind: request.kind, namespace: request.namespace, name: request.name, pod: request.pod, container: request.container, ...(request.update_attempt ? { update_attempt: request.update_attempt } : {}) }];
    const targetProfile = logTargetProfile(request);
    const retained = retainedRecords.slice(-3000);
    state.stream = {
      source: null,
      eventSources: new Map(),
      reconnectTimers: new Map(),
      records: retained,
      seen: new Set(retained.flatMap(activityRecordKeys)),
      sources: new Set(),
      request,
      targets,
      targetProfile,
      connected: false,
      historyLoading: Boolean(request.update_attempt),
      arrivalSequence: retained.length,
      lastSequence: new Map(),
      renderFrame: 0,
      renderedCount: 0,
      matchedCount: 0,
      lastNeedle: "",
      fullRender: true,
      filterSignature: "",
      matchIndexes: [],
      visibleIndexes: [],
      activeMatch: -1,
      selectedKey: "",
      jumpHistory: [],
      jumpIndex: -1,
      positionFrame: 0,
      positionFromUser: false,
      renderedVisibleMax: -1,
      expandedEntries: new Set(),
      profile: logFormatterProfile(request),
    };
    for (const record of retained) {
      const origin = displayLogOrigin(record);
      if (origin) state.stream.sources.add(origin);
    }
    updateLogSourceOptions();
    updateLogTargetOptions(null, targetProfile);
    scheduleActivityRender(true);
    if (Number.isFinite(options.scrollTop)) requestAnimationFrame(() => {
      const container = document.getElementById("stream");
      const follow = document.getElementById("stream-follow");
      if (container && follow && !options.follow) {
        follow.checked = false;
        container.scrollTop = options.scrollTop;
      }
    });
    setStreamStatus(request.update_attempt ? "Loading recorded log window…" : targets.length > 1 ? `Opening ${targets.length} live streams…` : "Opening live stream…", "info");
    targets.forEach((target, index) => openActivitySource(state.stream, target, index, { events, previous, tail }));
  }

  function activityTargetKey(target, index) {
    return `${index}:${target.connection_id}|${target.namespace || ""}|${target.kind}|${target.name}`;
  }

  function openActivitySource(stream, target, index, options, attempt = 0) {
    if (state.stream !== stream) return;
    const key = activityTargetKey(target, index);
    const query = new URLSearchParams({ ...target, events: String(options.events), previous: String(attempt ? false : options.previous), tail_lines: String(attempt ? -1 : options.tail) });
    const source = new EventSource(`/api/v1/activity/stream?${query.toString()}`);
    const status = { source, target, attempt, state: "connecting", ended: false };
    stream.eventSources.set(key, status);
    if (!stream.source) stream.source = source;
    personal.addDiagnostic(state.personal, { type: attempt ? "stream_reconnect" : "stream_open", route: location.hash, connectionID: target.connection_id, source: target.name, attempt });
    source.addEventListener("open", () => {
      if (state.stream !== stream || stream.eventSources.get(key)?.source !== source) return;
      status.state = "connected";
      status.attempt = 0;
      stream.connected = [...stream.eventSources.values()].some(item => item.state === "connected");
      const connected = [...stream.eventSources.values()].filter(item => item.state === "connected").length;
      setStreamStatus(stream.request.update_attempt ? "Loading recorded log window…" : stream.targets.length > 1 ? `Live · ${connected}/${stream.targets.length} sources` : stream.records.length ? "Live" : "Live · waiting for logs", connected === stream.targets.length ? "info" : "warning");
    });
    source.addEventListener("activity", event => {
      if (state.stream !== stream || stream.eventSources.get(key)?.source !== source) return;
      let record;
      try { record = JSON.parse(event.data); } catch { return; }
      if (stream.request.update_attempt && record.type === "error") stream.historyError = true;
      record.workload = target.name;
      record.connection_id = target.connection_id;
      record.namespace = record.namespace || target.namespace || "";
      record._sourceKey = key;
      record._arrival = ++stream.arrivalSequence;
      const sequence = Number(record.sequence);
      const previousSequence = stream.lastSequence.get(key);
      if (Number.isFinite(sequence)) {
        if (Number.isFinite(previousSequence) && sequence > previousSequence + 1) {
          const missing = sequence - previousSequence - 1;
          const notice = { timestamp: record.timestamp, type: "system", level: "warning", source: "runwake-stream", workload: target.name, connection_id: target.connection_id, message: `${missing} record${missing === 1 ? "" : "s"} missing from ${target.name} between sequence ${previousSequence} and ${sequence}`, _sourceKey: key, _arrival: ++stream.arrivalSequence };
          notice._runwakeKey = activityRecordDedupeKey(notice);
          notice._coalescedKeys = [notice._runwakeKey];
          notice._lineCount = 1;
          stream.records.push(notice);
          stream.seen.add(notice._runwakeKey);
          personal.addDiagnostic(state.personal, { type: "stream_gap", route: location.hash, connectionID: target.connection_id, source: target.name, message: notice.message });
        }
        if (!Number.isFinite(previousSequence) || sequence > previousSequence) stream.lastSequence.set(key, sequence);
      }
      const dedupeKey = activityRecordDedupeKey(record);
      if (stream.seen.has(dedupeKey)) return;
      record._runwakeKey = dedupeKey;
      record._coalescedKeys = [dedupeKey];
      record._lineCount = Math.max(1, String(record.message || "").split("\n").length);
      stream.seen.add(dedupeKey);
      const coalesced = stream.targets.length === 1 && coalesceActivityRecord(stream, record);
      if (!coalesced) stream.records.push(record);
      if (stream.targets.length > 1) stream.records.sort(compareMergedRecords);
      trimActivityBuffer(stream);
      setStreamStatus(stream.request.update_attempt ? "Loading recorded log window…" : stream.targets.length > 1 ? `Live · ${[...stream.eventSources.values()].filter(item => item.state === "connected").length}/${stream.targets.length} sources · latest ${formatTime(record.timestamp)}` : `Live · latest ${formatTime(record.timestamp)}`, "info");
      updateLogSourceOptions(record);
      updateLogTargetOptions(record);
      scheduleActivityRender(stream.targets.length > 1 || coalesced);
    });
    source.addEventListener("activity-end", () => {
      if (state.stream !== stream || stream.eventSources.get(key)?.source !== source) return;
      status.ended = true;
      stream.historyLoading = false;
      status.state = "ended";
      source.close();
      const active = [...stream.eventSources.values()].filter(item => item.state === "connected").length;
      setStreamStatus(stream.request.update_attempt ? (stream.historyError ? "Recorded container logs are unavailable" : "Recorded log window loaded") : active ? `Live · ${active}/${stream.targets.length} sources` : "Stream ended · showing buffered records", stream.historyError || active ? "warning" : "info");
      if (stream.request.update_attempt) scheduleActivityRender(true);
    });
    source.addEventListener("error", async () => {
      const isCurrent = () => state.stream === stream && stream.eventSources.get(key) === status && !status.ended;
      if (!isCurrent()) return;
      source.close();
      await refreshAuth({ background: true, isCurrent });
      if (!isCurrent()) return;
      if (stream.request.update_attempt) {
        status.state = "ended";
        stream.historyLoading = false;
        setStreamStatus("Recorded connection or logs are unavailable. Return to update history for details.", "warning");
        scheduleActivityRender(true);
        return;
      }
      status.state = "reconnecting";
      status.attempt += 1;
      stream.connected = [...stream.eventSources.values()].some(item => item.state === "connected");
      const delay = personal.reconnectDelay(status.attempt);
      personal.addDiagnostic(state.personal, { type: "stream_error", route: location.hash, connectionID: target.connection_id, source: target.name, attempt: status.attempt, delayMs: delay, message: "Activity stream interrupted" });
      setStreamStatus(stream.targets.length > 1 ? `${target.name} interrupted · retrying in ${Math.ceil(delay / 1000)}s` : `Stream interrupted · retrying in ${Math.ceil(delay / 1000)}s`, "warning");
      const timer = setTimeout(() => openActivitySource(stream, target, index, options, status.attempt), delay);
      stream.reconnectTimers.set(key, timer);
    });
  }

  function compareMergedRecords(a, b) {
    const time = new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime();
    return time || Number(a._arrival || 0) - Number(b._arrival || 0);
  }

  function trimActivityBuffer(stream) {
    if (stream.records.length <= 3000) return;
    const removed = stream.records.splice(0, 500);
    const removedKeys = new Set();
    removed.forEach(item => {
      for (const key of activityRecordKeys(item)) {
        removedKeys.add(key);
        stream.seen.delete(key);
      }
      stream.profile.overrides.delete(activityRecordKey(item, 0));
      stream.expandedEntries.delete(activityRecordKey(item, 0));
    });
    stream.jumpHistory.forEach(anchor => { anchor.indexHint = Math.max(0, anchor.indexHint - removed.length); });
    if (removedKeys.has(stream.selectedKey)) stream.selectedKey = "";
    stream.fullRender = true;
  }

  function stopActivityStream() {
    if (state.stream?.renderFrame) cancelAnimationFrame(state.stream.renderFrame);
    if (state.stream?.positionFrame) cancelAnimationFrame(state.stream.positionFrame);
    state.stream?.eventSources?.forEach(item => item.source?.close());
    state.stream?.reconnectTimers?.forEach(timer => clearTimeout(timer));
    if (state.stream?.source && !state.stream?.eventSources) state.stream.source.close();
    state.stream = null;
  }

  function startMetricStream(request) {
    stopMetricStream();
    const interval = Math.max(1, Number(state.settings?.selected_metrics_interval_seconds || 2));
    const query = new URLSearchParams({ ...request, interval_seconds: String(interval) });
    const source = new EventSource(`/api/v1/metrics/stream?${query.toString()}`);
    state.metricStream = { source, samples: [], request, connected: false };
    setMetricStatus("Opening metrics stream…", "info");
    source.addEventListener("open", () => {
      if (!state.metricStream || state.metricStream.source !== source) return;
      state.metricStream.connected = true;
      setMetricStatus("Metrics stream connected", "info", true);
    });
    source.addEventListener("metric", event => {
      if (!state.metricStream || state.metricStream.source !== source) return;
      let sample;
      try { sample = JSON.parse(event.data); } catch { return; }
      if (sample.error) {
        source.close();
        state.metricStream.connected = false;
        setMetricStatus(sample.error, "warning");
        return;
      }
      state.metrics.set(metricKey(sample), sample);
      state.metricStream.samples.push(sample);
      const cutoff = Date.now() - 10 * 60 * 1000;
      state.metricStream.samples = state.metricStream.samples.filter(item => new Date(item.timestamp).getTime() >= cutoff).slice(-600);
      renderMetricSamples();
    });
    source.addEventListener("error", () => {
      if (!state.metricStream || state.metricStream.source !== source) return;
      state.metricStream.connected = false;
      if (!state.metricStream.samples.length) setMetricStatus("Metrics stream unavailable. Kubernetes requires metrics.k8s.io; Docker requires access to the Engine stats endpoint.", "warning");
    });
  }

  function stopMetricStream() {
    if (state.metricStream?.source) state.metricStream.source.close();
    state.metricStream = null;
  }

  function setMetricStatus(message, kind = "info", hide = false) {
    const node = document.getElementById("metric-status");
    if (!node) return;
    node.className = `notice ${kind} stream-status`;
    node.textContent = message;
    node.classList.toggle("is-hidden", hide);
  }

  function renderMetricSamples() {
    const samples = state.metricStream?.samples || [];
    if (!samples.length) return;
    const latest = samples[samples.length - 1];
    const set = (id, value) => { const node = document.getElementById(id); if (node) node.textContent = value; };
    set("metric-cpu", formatCPU(latest));
    set("metric-memory", formatMemory(latest));
    set("metric-network-rx", latest.network_receive_bytes ? formatBytes(latest.network_receive_bytes) : "—");
    set("metric-pids", latest.pids ? String(latest.pids) : "—");
    const interval = Math.max(1, Number(state.settings?.selected_metrics_interval_seconds || 2));
    const ageSeconds = Math.max(0, Math.round((Date.now() - new Date(latest.timestamp).getTime()) / 1000));
    const stale = ageSeconds > Math.max(8, interval * 3);
    set("metric-source", `${latest.source || "metrics"} · ${stale ? `${ageSeconds}s old` : "fresh"} · ${interval}s cadence · ${samples.length} samples`);
    setMetricStatus(stale ? `Metric samples are stale · last update ${ageSeconds}s ago` : "Metrics stream connected", stale ? "warning" : "info", !stale);
    const cpuPercent = latest.cpu_percent !== undefined && latest.cpu_percent !== null;
    set("metric-cpu-unit", cpuPercent ? "Percent of one or more CPUs" : "Millicores");
    const memoryPercent = latest.memory_limit_bytes ? Math.min(999, Number(latest.memory_bytes || 0) / Number(latest.memory_limit_bytes) * 100) : null;
    set("metric-memory-unit", memoryPercent === null ? "Working set" : `${memoryPercent.toFixed(memoryPercent >= 10 ? 0 : 1)}% of ${formatBytes(latest.memory_limit_bytes)} limit`);
    const cpuValues = samples.map(item => cpuPercent ? Number(item.cpu_percent || 0) : Number(item.cpu_cores || 0) * 1000);
    const memoryValues = samples.map(item => Number(item.memory_bytes || 0) / (1024 * 1024));
    const cpuChart = document.getElementById("metric-cpu-chart");
    const memoryChart = document.getElementById("metric-memory-chart");
    if (cpuChart) cpuChart.innerHTML = metricChart(cpuValues, cpuPercent ? "%" : "m", samples);
    if (memoryChart) memoryChart.innerHTML = metricChart(memoryValues, "MiB", samples);
    bindSynchronizedMetricMarkers();
    renderContainerMetrics(latest);
  }

  function metricChart(values, unit, samples = []) {
    const clean = values.filter(Number.isFinite);
    if (!clean.length) return `<div class="stream-state">No samples.</div>`;
    const width = 620, height = 150, padX = 12, padY = 16;
    const max = Math.max(...clean, 0.0001);
    const min = Math.min(...clean, 0);
    const range = Math.max(max - min, max * 0.1, 0.0001);
    const points = clean.map((value, index) => {
      const x = clean.length === 1 ? width / 2 : padX + index / (clean.length - 1) * (width - padX * 2);
      const y = height - padY - (value - min) / range * (height - padY * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(" ");
    const latest = clean[clean.length - 1];
    const number = value => value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2);
    const markers = clean.map((value, index) => {
      const x = clean.length === 1 ? width / 2 : padX + index / (clean.length - 1) * (width - padX * 2);
      const y = height - padY - (value - min) / range * (height - padY * 2);
      return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3" tabindex="0" data-sample-index="${index}"><title>${number(value)} ${unit} · ${formatTime(samples[index]?.timestamp || "", true)}</title></circle>`;
    }).join("");
    const cadence = Math.max(1, Number(state.settings?.selected_metrics_interval_seconds || 2)) * 1000;
    const gaps = samples.slice(1).filter((sample, index) => new Date(sample.timestamp).getTime() - new Date(samples[index].timestamp).getTime() > cadence * 2.5).length;
    return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Last ten minutes, current ${number(latest)} ${unit}, minimum ${number(min)} ${unit}, maximum ${number(max)} ${unit}"><line x1="${padX}" y1="${height - padY}" x2="${width - padX}" y2="${height - padY}" class="chart-axis"></line><polyline points="${points}" class="chart-line"></polyline><g class="chart-markers">${markers}</g></svg><div class="chart-caption"><span>${clean.length} samples · ${gaps ? `${gaps} sampling gap${gaps === 1 ? "" : "s"}` : "continuous"}</span><span>${number(min)} min · ${number(latest)} current · ${number(max)} max ${unit}</span></div>`;
  }

  function bindSynchronizedMetricMarkers() {
    const charts = document.querySelectorAll(".metric-chart");
    const highlight = index => document.querySelectorAll("[data-sample-index]").forEach(marker => marker.classList.toggle("linked", marker.dataset.sampleIndex === index));
    charts.forEach(chart => {
      chart.addEventListener("mouseover", event => { if (event.target.dataset?.sampleIndex) highlight(event.target.dataset.sampleIndex); });
      chart.addEventListener("focusin", event => { if (event.target.dataset?.sampleIndex) highlight(event.target.dataset.sampleIndex); });
      chart.addEventListener("mouseout", event => { if (event.target.dataset?.sampleIndex) highlight(""); });
      chart.addEventListener("focusout", event => { if (event.target.dataset?.sampleIndex) highlight(""); });
    });
  }

  function renderContainerMetrics(metric) {
    const target = document.getElementById("metric-container-table");
    if (!target) return;
    const items = metric.containers || [];
    if (!items.length) {
      target.innerHTML = `<div class="stream-state">No container-level samples.</div>`;
      return;
    }
    target.innerHTML = `<table class="data-table metric-table">
      <thead><tr><th scope="col">Container</th><th scope="col">CPU</th><th scope="col">Memory</th><th scope="col">Network</th></tr></thead>
      <tbody>${items.map(item => {
        const source = item.pod || metric.name;
        const network = item.network_receive_bytes || item.network_transmit_bytes
          ? `${formatBytes(item.network_receive_bytes)} in · ${formatBytes(item.network_transmit_bytes)} out` : "—";
        return `<tr><th scope="row">${html(item.container)}${source && source !== item.container ? ` <small>· ${html(source)}</small>` : ""}</th>
          <td>${html(formatCPU(item))}</td><td>${html(formatMemory(item))}</td><td>${html(network)}</td></tr>`;
      }).join("")}</tbody></table>`;
  }

  function setStreamStatus(message, kind = "info", hide = false) {
    const node = document.getElementById("stream-status");
    if (!node) return;
    node.className = `log-status ${kind}`;
    node.textContent = message;
    node.classList.toggle("is-hidden", hide);
  }
  function scheduleActivityRender(fullRender = false) {
    const stream = state.stream;
    if (!stream) return;
    if (fullRender) stream.fullRender = true;
    if (stream.renderFrame) return;
    stream.renderFrame = requestAnimationFrame(() => {
      if (state.stream !== stream) return;
      stream.renderFrame = 0;
      renderActivityRecords();
    });
  }

  function renderActivityRecords() {
    const container = document.getElementById("stream");
    if (!container || !state.stream) return;
    const stream = state.stream;
    if (stream.eventLogPivot) {
      renderEventLogWindow(stream, container, stream.renderedCount !== stream.records.length);
      return;
    }
    const filter = currentLogFilter();
    const signature = JSON.stringify([filter.needle, filter.mode, filter.level, filter.source, filter.httpPath, filter.httpMethod, filter.httpStatus, filter.before, filter.after, stream.profile.mode, stream.profile.pattern, stream.profile.template]);
    const active = logFilterActive(filter);
    const filterChanged = stream.filterSignature !== signature;
    const rebuild = stream.fullRender || filterChanged || stream.renderedCount > stream.records.length;
    const previousMatchCount = stream.matchIndexes.length;
    let matchIndexes = [];
    if (active && !filter.error) {
      if (rebuild) {
        stream.records.forEach((record, index) => {
          if (recordMatchesLogFilter(record, filter)) matchIndexes.push(index);
        });
      } else {
        matchIndexes = stream.matchIndexes.slice();
        for (let index = stream.renderedCount; index < stream.records.length; index += 1) {
          if (recordMatchesLogFilter(stream.records[index], filter)) matchIndexes.push(index);
        }
      }
    }
    const visibleIndexes = active
      ? expandLogContext(matchIndexes, stream.records.length, filter.before, filter.after)
      : stream.records.map((_, index) => index);
    const previousTop = container.scrollTop;

    if (rebuild) {
      if (!visibleIndexes.length) {
        container.innerHTML = `<div class="stream-state">${stream.records.length ? filter.error || "No records match the active filters." : "Waiting for records…"}</div>`;
      } else {
        const fragment = document.createDocumentFragment();
        const matched = new Set(matchIndexes);
        for (const index of visibleIndexes) fragment.append(activityRow(stream.records[index], index, matched.has(index)));
        container.replaceChildren(fragment);
      }
      stream.matchedCount = matchIndexes.length;
      stream.renderedVisibleMax = visibleIndexes.at(-1) ?? -1;
      if (!document.getElementById("stream-follow")?.checked) container.scrollTop = previousTop;
    } else if (stream.records.length > stream.renderedCount) {
      const fragment = document.createDocumentFragment();
      if (active) {
        const matched = new Set(matchIndexes);
        for (const index of visibleIndexes) {
          if (index > stream.renderedVisibleMax) fragment.append(activityRow(stream.records[index], index, matched.has(index)));
        }
      } else {
        for (let index = stream.renderedCount; index < stream.records.length; index += 1) {
          fragment.append(activityRow(stream.records[index], index, false));
        }
      }
      if (fragment.childNodes.length) {
        container.querySelector(".stream-state")?.remove();
        container.append(fragment);
      }
      stream.renderedVisibleMax = visibleIndexes.at(-1) ?? stream.renderedVisibleMax;
    } else if (!stream.matchedCount) {
      container.innerHTML = `<div class="stream-state">${stream.records.length ? "No records match this filter." : "Waiting for records…"}</div>`;
    }

    stream.matchIndexes = matchIndexes;
    stream.visibleIndexes = visibleIndexes;
    if (stream.activeMatch >= matchIndexes.length) stream.activeMatch = matchIndexes.length ? matchIndexes.length - 1 : -1;
    stream.renderedCount = stream.records.length;
    stream.lastNeedle = filter.needle;
    stream.filterSignature = signature;
    stream.matchedCount = matchIndexes.length;
    stream.fullRender = false;
    renderLogFilterState(filter);
    updateLogResultsSummary(filter);
    if (rebuild || previousMatchCount !== matchIndexes.length) {
      renderLogResults(rebuild);
      renderLogMatchMarkers();
    }
    if (rebuild) refreshSelectedLogInspector();
    updateLogNavigationButtons();
    restoreLogViewAfterEvent(stream, container);
    if (document.getElementById("stream-follow")?.checked) scrollLogToLatest();
    scheduleLogPositionUpdate();
  }

  function refreshSelectedLogInspector() {
    const target = document.getElementById("log-record-detail");
    const stream = state.stream;
    if (!target || !stream || document.getElementById("log-inspector")?.hidden) return;
    const selected = selectedLogRecord();
    if (!selected) {
      stream.selectedKey = "";
      target.innerHTML = `<div class="log-inspector-empty">Select a log line.</div>`;
      return;
    }
    renderLogRecordInspector(selected.index);
    renderLogFormatterPreview();
  }

  function currentLogFilter() {
    const needle = String(document.getElementById("stream-search")?.value || "").trim();
    const mode = document.getElementById("log-find-mode")?.value || "text";
    const filter = {
      needle,
      mode,
      level: document.getElementById("log-level-filter")?.value || "",
      source: document.getElementById("log-source-filter")?.value || "",
      httpPath: String(document.getElementById("log-http-path-filter")?.value || "").trim(),
      httpMethod: document.getElementById("log-http-method-filter")?.value || "",
      httpStatus: document.getElementById("log-http-status-filter")?.value || "",
      before: Math.max(0, Math.min(100, Number(document.getElementById("log-context-before")?.value || 0))),
      after: Math.max(0, Math.min(100, Number(document.getElementById("log-context-after")?.value || 0))),
      regex: null,
      error: "",
    };
    if (needle && mode === "regex") {
      try {
        const safetyError = regexSafetyError(needle);
        if (safetyError) throw new Error(safetyError);
        filter.regex = new RegExp(needle, "i");
      } catch (error) {
        filter.error = error.message;
      }
    }
    return filter;
  }

  function logFilterActive(filter) {
    return Boolean(filter.needle || filter.level || filter.source || filter.httpPath || filter.httpMethod || filter.httpStatus);
  }

  function regexSafetyError(pattern) {
    if (pattern.length > 240) return "Regular expressions are limited to 240 characters.";
    if (/\\[1-9]/.test(pattern)) return "Backreferences are not supported.";
    if (/\(\?<([=!])/.test(pattern)) return "Lookbehind is not supported.";
    if (/(\.\*){2,}|(\.\+){2,}/.test(pattern)) return "Repeated wildcard groups are not supported.";
    if (/\([^)]*\|[^)]*\)\s*(?:[*+{])/.test(pattern)) return "Repeated alternation groups are not supported.";
    if (/\((?:\?:|\?<\w+>)?[^)]*(?:[*+?}]|\{\d+(?:,\d*)?\})[^)]*\)\s*(?:[*+?{])/.test(pattern)) {
      return "Nested repetition is not supported.";
    }
    return "";
  }

  function recordMatchesLogFilter(record, filter) {
    const structured = structuredLogForRecord(record);
    const enrichedFields = { ...(record.fields || {}), ...(structured?.fields || {}) };
    const classification = activityClass({ ...record, level: structured?.level || record.level, fields: enrichedFields });
    if (filter.level === "error" && classification !== "error") return false;
    if (filter.level === "warning" && classification !== "warning") return false;
    if (filter.level === "system" && !["system", "event"].includes(classification)) return false;
    if (filter.level === "info" && (classification !== "log" || !/\binfo\b/i.test(`${structured?.level || ""} ${record.level || ""} ${record.type || ""}`))) return false;
    if (filter.level === "debug" && !/\b(debug|trace)\b/i.test(`${structured?.level || ""} ${record.level || ""} ${record.type || ""}`)) return false;
    const origin = displayLogOrigin(record);
    if (filter.source && origin !== filter.source) return false;
    const httpPath = String(enrichedFields.http_path || "");
    const httpMethod = String(enrichedFields.http_method || "").toUpperCase();
    const httpStatus = String(enrichedFields.http_status_class || (enrichedFields.http_status ? `${String(enrichedFields.http_status)[0]}xx` : ""));
    if (filter.httpPath && !httpPath.toLowerCase().includes(filter.httpPath.toLowerCase())) return false;
    if (filter.httpMethod && httpMethod !== filter.httpMethod) return false;
    if (filter.httpStatus && httpStatus !== filter.httpStatus) return false;
    if (!filter.needle) return true;
    const haystack = [terminalLogText(record.message), record.type, record.level, origin, JSON.stringify(enrichedFields)].join(" ").slice(0, 65536);
    return filter.regex ? filter.regex.test(haystack) : haystack.toLowerCase().includes(filter.needle.toLowerCase());
  }

  function expandLogContext(matches, total, before, after) {
    const indexes = new Set();
    for (const index of matches) {
      const start = Math.max(0, index - before);
      const end = Math.min(total - 1, index + after);
      for (let cursor = start; cursor <= end; cursor += 1) indexes.add(cursor);
    }
    return [...indexes].sort((a, b) => a - b);
  }

  function renderLogFilterState(filter) {
    const error = document.getElementById("log-filter-error");
    if (error) {
      error.hidden = !filter.error;
      error.textContent = filter.error;
    }
    const stream = state.stream;
    const active = logFilterActive(filter);
    const count = document.getElementById("log-match-count");
    if (count) {
      count.hidden = !filter.error && !active;
      count.textContent = filter.error ? "Invalid query" : `${stream.matchIndexes.length.toLocaleString()} match${stream.matchIndexes.length === 1 ? "" : "es"}`;
    }
    const activeFilterCount = [filter.needle, filter.level, filter.source, filter.httpPath, filter.httpMethod, filter.httpStatus, active && filter.before > 0, active && filter.after > 0].filter(Boolean).length;
    const badge = document.getElementById("log-filter-count");
    const button = document.querySelector('[data-action="toggle-log-filters"]');
    if (badge) {
      badge.hidden = activeFilterCount === 0;
      badge.textContent = String(activeFilterCount);
    }
    button?.classList.toggle("has-active-filters", activeFilterCount > 0);
    button?.setAttribute("aria-label", activeFilterCount ? `Filters, ${activeFilterCount} active` : "Filters");
    const reset = document.querySelector('[data-action="clear-log-filters"]');
    if (reset) reset.disabled = activeFilterCount === 0;
    document.getElementById("log-inspector")?.classList.toggle("matches-idle", !active);
    const buffer = document.getElementById("log-buffer-count");
    if (buffer) {
      const shown = stream.visibleIndexes.length;
      const buffered = logBufferSummary(stream.records);
      buffer.textContent = `${buffered} buffered${shown !== stream.records.length ? ` · ${logBufferSummary(stream.records, stream.visibleIndexes)} shown` : ""}`;
    }
  }

  function activityRecordKey(record, index) {
    return record._runwakeKey || (record.sequence ? `s:${record.sequence}` : `${index}:${record.timestamp || ""}:${record.message || ""}`);
  }

  function activityRecordDedupeKey(record) {
    // Sequence numbers identify one upstream stream only. A reconnect may
    // restart that stream and assign new sequences to the same tailed logs.
    const content = [record._sourceKey, record.connection_id, record.namespace, record.workload, record.timestamp, record.type, record.level, record.source, record.pod, record.container, record.runtime_uid, record.message];
    return content.some(value => value !== undefined && value !== null && value !== "")
      ? `c:${JSON.stringify(content)}`
      : `s:${record.sequence || ""}`;
  }

  function activityRecordKeys(record) {
    return record._coalescedKeys?.length ? record._coalescedKeys : [activityRecordDedupeKey(record)];
  }

  function displayLogOrigin(record) {
    const requestName = String(state.stream?.request?.name || "");
    const parts = state.stream?.targets?.length > 1 ? [record.workload, record.source] : [record.source];
    if (record.pod && record.pod !== requestName) parts.push(record.pod);
    if (record.container && record.container !== requestName && record.container !== record.pod) parts.push(record.container);
    return parts.filter(Boolean).join(" · ");
  }

  function coalesceActivityRecord(stream, record) {
    const previous = stream.records.at(-1);
    if (!previous || record.source !== "kubernetes-log" || previous.source !== record.source) return false;
    if (record.type !== "log" || previous.type !== "log") return false;
    if (record.timestamp !== previous.timestamp || record.pod !== previous.pod || record.container !== previous.container) return false;
    if (record.runtime_uid !== previous.runtime_uid) return false;
    if (parseStructuredLog(record.message)) return false;
    if (Number(previous._lineCount || 1) >= 400 || String(previous.message || "").length + String(record.message || "").length > 512 * 1024) return false;
    previous.message = `${previous.message || ""}\n${record.message || ""}`;
    previous._lineCount = Number(previous._lineCount || 1) + Number(record._lineCount || 1);
    previous._coalescedKeys = [...activityRecordKeys(previous), ...activityRecordKeys(record)];
    return true;
  }

  function logBufferSummary(records, indexes) {
    const selected = indexes ? indexes.map(index => records[index]).filter(Boolean) : records;
    const entries = selected.length;
    const lines = selected.reduce((total, record) => total + Number(record._lineCount || Math.max(1, String(record.message || "").split("\n").length)), 0);
    const entryLabel = `${entries.toLocaleString()} ${entries === 1 ? "entry" : "entries"}`;
    return lines === entries ? entryLabel : `${entryLabel} · ${lines.toLocaleString()} lines`;
  }

  function activityRow(record, index, isMatch) {
    const row = document.createElement("div");
    const display = formatLogRecord(record, index);
    const structured = display.structured;
    const effectiveLevel = structured?.level || record.level;
    const level = activityClass({ ...record, level: effectiveLevel, fields: { ...(record.fields || {}), ...(structured?.fields || {}) } });
    const key = activityRecordKey(record, index);
    const selected = key === state.stream?.selectedKey;
    const longEntry = Number(record._lineCount || 1) > 8 || String(record.message || "").length > 700;
    const expanded = state.stream?.expandedEntries.has(key);
    row.className = `stream-row ${level}${isMatch ? " match" : ""}${selected ? " selected" : ""}${longEntry ? " long-entry" : ""}${longEntry && !expanded ? " collapsed-entry" : ""}`;
    row.dataset.action = "select-log-record";
    row.dataset.index = String(index);
    row.dataset.key = key;
    row.tabIndex = 0;
    row.setAttribute("role", "group");
    const time = document.createElement("div");
    time.className = "stream-time";
    const timestamp = state.stream?.eventLogPivot ? record.timestamp : structured?.timestamp || record.timestamp;
    time.textContent = formatTime(timestamp);
    time.title = formatTime(timestamp, true);
    const type = document.createElement("div");
    type.className = "stream-type";
    const label = isRuntimeEventRecord(record) ? "event" : effectiveLevel || record.type || "record";
    type.textContent = label;
    type.title = [record.type, effectiveLevel].filter(Boolean).join(" · ") || label;
    const message = document.createElement("div");
    message.className = "stream-message";
    if (structured) {
      const summary = document.createElement("span");
      summary.className = "structured-summary";
      summary.textContent = structured.summary;
      message.append(summary);
      if (structured.highlights.length) {
        const highlights = document.createElement("span");
        highlights.className = "log-highlights";
        for (const item of structured.highlights) {
          const chip = document.createElement("span");
          chip.className = "log-highlight";
          chip.textContent = `${item.label} ${item.value}`;
          const status = item.label === "status" ? Number(item.value) : 0;
          if (status >= 500) chip.classList.add("status-error");
          else if (status >= 400) chip.classList.add("status-warning");
          highlights.append(chip);
        }
        message.append(highlights);
      }
    } else {
      const raw = document.createElement("span");
      raw.className = "raw-log-text";
      raw.textContent = display.text;
      message.append(raw);
    }
    const origin = displayLogOrigin(record);
    row.setAttribute("aria-label", `Log record. Press Enter to inspect. ${formatTime(timestamp)} ${type.title} ${origin} ${structured?.summary || display.text || record.message || ""}`.replace(/\s+/g, " ").slice(0, 240));
    const metadata = document.createElement("div");
    metadata.className = "stream-record-meta";
    row.append(time, type);
    if (origin) {
      const source = document.createElement("span");
      source.className = "stream-source";
      source.title = source.textContent = origin;
      row.append(source);
    }
    if (canPivotToEventLogs(record)) metadata.insertAdjacentHTML("beforeend", eventLogPivotButton(record, key));
    if (longEntry) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "log-entry-toggle";
      toggle.dataset.action = "toggle-log-entry";
      toggle.dataset.index = String(index);
      toggle.textContent = expanded ? "Collapse entry" : Number(record._lineCount || 1) > 1 ? `Show full ${record._lineCount}-line entry` : "Show full entry";
      metadata.append(toggle);
    }
    const fields = structured ? structuredFieldDetails(record.fields, structured.fields) : record.fields;
    if (fields && Object.keys(fields).length) {
      const details = document.createElement("details");
      details.className = "stream-fields";
      const summary = document.createElement("summary");
      summary.textContent = "Fields";
      const pre = document.createElement("pre");
      pre.textContent = JSON.stringify(fields, null, 2);
      details.append(summary, pre);
      metadata.append(details);
    }
    if (metadata.childNodes.length) message.append(metadata);
    row.append(message);
    return row;
  }

  function structuredFieldDetails(recordFields, structuredFields) {
    const fields = { ...(recordFields || {}), ...(structuredFields || {}) };
    for (const key of ["timestamp", "time", "ts", "level", "severity", "message", "msg", "component", "event", "action"]) delete fields[key];
    return fields;
  }

  function formatLogRecord(record, index) {
    const stream = state.stream;
    const profile = stream?.profile || { mode: "auto", overrides: new Map() };
    const key = activityRecordKey(record, index);
    const mode = profile.overrides?.get(key) || profile.mode || "auto";
    const raw = String(record.message || "");
    if (mode === "raw") return { text: raw, structured: null };
    const rendered = terminalLogText(raw);
    if (mode === "stack") return { text: formatStackTrace(rendered), structured: null };
    if (mode === "custom") {
      const custom = applyCustomLogFormatter(rendered, profile);
      return custom ? { text: custom.text, structured: custom.structured } : { text: rendered, structured: null };
    }
    if (mode === "json") {
      try {
        const fields = JSON.parse(rendered);
        if (fields && typeof fields === "object" && !Array.isArray(fields)) return { text: rendered, structured: structuredLog(fields) };
      } catch {
        return { text: rendered, structured: null };
      }
    }
    if (mode === "logfmt") {
      const fields = parseLogfmtFields(rendered);
      return Object.keys(fields).length ? { text: rendered, structured: structuredLog(fields) } : { text: rendered, structured: null };
    }
    return { text: rendered, structured: structuredLogForRecord({ ...record, message: rendered }) };
  }

  function formatStackTrace(value) {
    return String(value || "")
      .replace(/\r\n/g, "\n")
      .replace(/(?<!^)\s+(?=(?:at\s+[\w.$<]|Caused by:|Suppressed:|goroutine\s+\d+|File\s+"[^"]+",\s+line\s+\d+|Traceback\s+\())/g, "\n")
      .replace(/\s+(\.{3}\s+\d+\s+more)\b/g, "\n$1");
  }

  function parseLogfmtFields(value) {
    const fields = {};
    const pattern = /(?:^|\s)([A-Za-z_][\w.-]*)=(?:"((?:\\.|[^"])*)"|'([^']*)'|([^\s]+))/g;
    let match;
    while ((match = pattern.exec(String(value || ""))) !== null) fields[match[1]] = match[2] ?? match[3] ?? match[4] ?? "";
    return fields;
  }

  function applyCustomLogFormatter(value, profile) {
    if (!profile.pattern) return null;
    try {
      const safetyError = regexSafetyError(profile.pattern);
      if (safetyError) throw new Error(safetyError);
      if (profile.compiledSource !== profile.pattern) {
        profile.compiled = new RegExp(profile.pattern);
        profile.compiledSource = profile.pattern;
      }
      const match = profile.compiled.exec(String(value).slice(0, 65536));
      if (!match) return null;
      const fields = { ...(match.groups || {}) };
      match.slice(1).forEach((item, index) => { if (fields[index + 1] === undefined) fields[index + 1] = item; });
      const template = profile.template || "$message";
      const text = template.replace(/\$([A-Za-z_][\w]*|\d+)/g, (_, key) => key === "message" ? String(fields.message ?? value) : String(fields[key] ?? ""));
      return { text, structured: { fields, level: fields.level || "", timestamp: fields.timestamp || fields.time || "", summary: text, highlights: [] } };
    } catch (error) {
      profile.formatError = error.message;
      return null;
    }
  }

  function updateLogSourceOptions(record) {
    const select = document.getElementById("log-source-filter");
    const stream = state.stream;
    if (!select || !stream) return;
    if (record) {
      const origin = displayLogOrigin(record);
      if (origin) stream.sources.add(origin);
    }
    const current = select.value;
    const sources = [...stream.sources].sort();
    const signature = sources.join("\n");
    if (select.dataset.sources === signature) return;
    select.dataset.sources = signature;
    select.innerHTML = `<option value="">All sources</option>${sources.map(value => `<option value="${html(value)}">${html(value)}</option>`).join("")}`;
    const pending = stream.pendingSourceFilter;
    if (pending && sources.includes(pending)) {
      select.value = pending;
      stream.pendingSourceFilter = "";
      scheduleActivityRender(true);
    } else if (sources.includes(current)) select.value = current;
  }

  function renderLogResults(force = false) {
    const stream = state.stream;
    const target = document.getElementById("log-results");
    const summary = document.getElementById("log-results-summary");
    if (!stream || stream.eventLogPivot || !target || !summary || document.getElementById("log-inspector")?.hidden) return;
    const filter = currentLogFilter();
    const active = logFilterActive(filter);
    if (!active) {
      summary.textContent = "Add a query or filter";
      target.innerHTML = `<div class="log-inspector-empty">Search or apply filters to build a jump list.</div>`;
      delete target.dataset.resultSignature;
      delete target.dataset.renderedResults;
      return;
    }
    if (filter.error) {
      summary.textContent = "Query needs attention";
      target.innerHTML = `<div class="log-inspector-empty">${html(filter.error)}</div>`;
      delete target.dataset.resultSignature;
      delete target.dataset.renderedResults;
      return;
    }
    updateLogResultsSummary(filter);
    if (!stream.matchIndexes.length) {
      target.innerHTML = `<div class="log-inspector-empty">No matches in the current buffer.</div>`;
      delete target.dataset.resultSignature;
      delete target.dataset.renderedResults;
      return;
    }
    const limit = 250;
    const indexes = stream.matchIndexes.slice(0, limit);
    const signature = stream.filterSignature;
    const rendered = Number(target.dataset.renderedResults || 0);
    const rebuild = force || target.dataset.resultSignature !== signature || rendered > indexes.length;
    const focusedIndex = target.contains(document.activeElement) ? document.activeElement?.dataset?.index : "";
    if (rebuild) {
      target.innerHTML = indexes.map((index, matchIndex) => logResultMarkup(index, matchIndex)).join("");
    } else if (indexes.length > rendered) {
      target.insertAdjacentHTML("beforeend", indexes.slice(rendered).map((index, offset) => logResultMarkup(index, rendered + offset)).join(""));
    }
    target.querySelectorAll(".log-result.active").forEach(item => item.classList.remove("active"));
    if (stream.activeMatch >= 0) target.querySelector(`.log-result[data-index="${stream.matchIndexes[stream.activeMatch]}"]`)?.classList.add("active");
    let notice = target.querySelector(".log-result-limit");
    if (stream.matchIndexes.length > limit) {
      if (!notice) {
        notice = document.createElement("div");
        notice.className = "log-result-limit";
        target.append(notice);
      }
      notice.textContent = `Showing the first ${limit.toLocaleString()} matches. Refine the query to narrow the list.`;
    } else {
      notice?.remove();
    }
    target.dataset.resultSignature = signature;
    target.dataset.renderedResults = String(indexes.length);
    if (focusedIndex) target.querySelector(`.log-result[data-index="${focusedIndex}"]`)?.focus();
  }

  function logResultMarkup(index, matchIndex) {
    const stream = state.stream;
    const record = stream?.records[index];
    if (!record) return "";
    const structured = structuredLogForRecord(record);
    const label = structured?.summary || String(record.message || "").replace(/\s+/g, " ").trim() || "Empty record";
    const level = structured?.level || record.level || record.type || "record";
    return `<button type="button" class="log-result ${matchIndex === stream.activeMatch ? "active" : ""}" data-action="jump-log-match" data-index="${index}"><span><time>${html(formatTime(structured?.timestamp || record.timestamp))}</time><small>${html(String(level).toUpperCase())}</small></span><strong>${html(label)}</strong></button>`;
  }

  function updateLogResultsSummary(filter = currentLogFilter()) {
    const stream = state.stream;
    const summary = document.getElementById("log-results-summary");
    if (!stream || !summary) return;
    const active = logFilterActive(filter);
    if (!active) summary.textContent = "Add a query or filter";
    else if (filter.error) summary.textContent = "Query needs attention";
    else summary.textContent = `${stream.matchIndexes.length.toLocaleString()} in ${stream.records.length.toLocaleString()} buffered records`;
  }

  function renderLogMatchMarkers() {
    const target = document.getElementById("log-match-markers");
    const stream = state.stream;
    if (!target || !stream) return;
    if (!stream.matchIndexes.length || stream.records.length < 2) {
      target.replaceChildren();
      return;
    }
    const indexes = stream.matchIndexes.length > 300
      ? stream.matchIndexes.filter((_, index) => index % Math.ceil(stream.matchIndexes.length / 300) === 0)
      : stream.matchIndexes;
    const fragment = document.createDocumentFragment();
    for (const index of indexes) {
      const marker = document.createElement("i");
      marker.style.top = `${index / (stream.records.length - 1) * 100}%`;
      fragment.append(marker);
    }
    target.replaceChildren(fragment);
  }

  function scheduleLogPositionUpdate(userScroll = false) {
    const stream = state.stream;
    if (!stream) return;
    if (userScroll) stream.positionFromUser = true;
    if (stream.positionFrame) return;
    stream.positionFrame = requestAnimationFrame(() => {
      if (state.stream !== stream) return;
      stream.positionFrame = 0;
      const fromUser = stream.positionFromUser;
      stream.positionFromUser = false;
      updateLogPosition(fromUser);
    });
  }

  function updateLogPosition(userScroll = false) {
    const container = document.getElementById("stream");
    const output = document.getElementById("log-position");
    const thumb = document.getElementById("log-position-thumb");
    const stream = state.stream;
    if (!container || !output || !thumb || !stream) return;
    const range = Math.max(0, container.scrollHeight - container.clientHeight);
    const viewportRatio = range ? Math.max(0, Math.min(1, container.scrollTop / range)) : stream.records.length ? 1 : 0;
    const visiblePosition = Math.round(viewportRatio * Math.max(0, stream.visibleIndexes.length - 1));
    const bufferIndex = stream.visibleIndexes[visiblePosition] ?? (stream.records.length ? stream.records.length - 1 : 0);
    const bufferRatio = stream.records.length > 1 ? bufferIndex / (stream.records.length - 1) : stream.records.length ? 1 : 0;
    const percent = Math.round(bufferRatio * 100);
    output.value = `${percent}%`;
    output.textContent = output.value;
    const railHeight = thumb.parentElement?.clientHeight || 0;
    const thumbTravel = Math.max(0, railHeight - (thumb.offsetHeight || 20));
    thumb.style.top = `${Math.round(bufferRatio * thumbTravel)}px`;
    if (userScroll && !stream.eventLogPivot) {
      const follow = document.getElementById("stream-follow");
      const distanceFromBottom = Math.max(0, range - container.scrollTop);
      if (follow && distanceFromBottom <= 16 && !follow.checked) {
        follow.checked = true;
        container.scrollTop = container.scrollHeight;
        setStreamStatus("Live · following latest", "info");
      } else if (follow?.checked && distanceFromBottom > 36) {
        follow.checked = false;
        setStreamStatus("Paused · live logs still buffering", "warning");
      }
    }
  }

  function scrollLogToLatest() {
    const container = document.getElementById("stream");
    if (!container) return;
    container.scrollTop = container.scrollHeight;
    scheduleLogPositionUpdate();
  }

  function navigateLogMatch(step) {
    const stream = state.stream;
    if (!stream?.matchIndexes.length) return;
    const next = stream.activeMatch < 0
      ? (step < 0 ? stream.matchIndexes.length - 1 : 0)
      : (stream.activeMatch + step + stream.matchIndexes.length) % stream.matchIndexes.length;
    stream.activeMatch = next;
    jumpToLogIndex(stream.matchIndexes[next]);
  }

  function jumpToLogIndex(index, remember = true) {
    const container = document.getElementById("stream");
    const row = container?.querySelector(`.stream-row[data-index="${index}"]`);
    const stream = state.stream;
    if (!container || !row || !stream) return;
    if (remember) {
      recordLogJump(Number(index));
      return;
    }
    scrollToLogIndex(Number(index));
  }

  function scrollToLogIndex(index) {
    const container = document.getElementById("stream");
    const row = container?.querySelector(`.stream-row[data-index="${index}"]`);
    const stream = state.stream;
    if (!container || !row || !stream) return false;
    const follow = document.getElementById("stream-follow");
    if (follow?.checked) follow.checked = false;
    const targetTop = Math.max(0, Math.min(container.scrollHeight - container.clientHeight, row.offsetTop - container.clientHeight / 2 + row.offsetHeight / 2));
    container.scrollTop = targetTop;
    stream.activeMatch = stream.matchIndexes.indexOf(Number(index));
    selectLogRecord(Number(index));
    renderLogResults();
    updateLogNavigationButtons();
    scheduleLogPositionUpdate();
    setStreamStatus("Paused at selected record · live records continue buffering", "info");
    return true;
  }

  function currentLogAnchor() {
    const container = document.getElementById("stream");
    const stream = state.stream;
    if (!container || !stream) return null;
    const center = container.scrollTop + container.clientHeight / 2;
    let closest = null;
    let distance = Number.POSITIVE_INFINITY;
    container.querySelectorAll(".stream-row").forEach(row => {
      const candidate = Math.abs(row.offsetTop + row.offsetHeight / 2 - center);
      if (candidate < distance) {
        distance = candidate;
        closest = row;
      }
    });
    if (!closest) return null;
    const index = Number(closest.dataset.index);
    return { key: closest.dataset.key, indexHint: index };
  }

  function recordLogJump(index) {
    const stream = state.stream;
    const record = stream?.records[index];
    if (!stream || !record) return;
    const current = currentLogAnchor();
    const target = { key: activityRecordKey(record, index), indexHint: index };
    stream.jumpHistory = stream.jumpHistory.slice(0, stream.jumpIndex + 1);
    const latest = stream.jumpHistory.at(-1);
    if (current && latest?.key !== current.key) stream.jumpHistory.push(current);
    if (stream.jumpHistory.at(-1)?.key !== target.key) stream.jumpHistory.push(target);
    stream.jumpIndex = stream.jumpHistory.length - 1;
    scrollToLogIndex(index);
  }

  function moveLogJump(direction) {
    const stream = state.stream;
    if (!stream) return;
    if (stream.eventLogPivot) {
      if (direction < 0) closeEventLogWindow();
      return;
    }
    const next = stream.jumpIndex + direction;
    if (next < 0 || next >= stream.jumpHistory.length) return;
    const anchor = stream.jumpHistory[next];
    let index = stream.records.findIndex((record, candidate) => activityRecordKey(record, candidate) === anchor.key);
    if (index < 0) index = Math.max(0, Math.min(stream.records.length - 1, Number(anchor.indexHint || 0)));
    if (!document.querySelector(`.stream-row[data-index="${index}"]`)) {
      toast("That log position is outside the current filter.", "error");
      return;
    }
    stream.jumpIndex = next;
    scrollToLogIndex(index);
  }

  function updateLogNavigationButtons() {
    const stream = state.stream;
    const setDisabled = (action, disabled) => {
      const button = document.querySelector(`[data-action="${action}"]`);
      if (button) button.disabled = disabled;
    };
    setDisabled("previous-log-match", !stream?.matchIndexes.length);
    setDisabled("next-log-match", !stream?.matchIndexes.length);
    setDisabled("log-jump-back", !stream || (!stream.eventLogPivot && stream.jumpIndex <= 0));
    setDisabled("log-jump-forward", !stream || Boolean(stream.eventLogPivot) || stream.jumpIndex < 0 || stream.jumpIndex >= stream.jumpHistory.length - 1);
  }

  function selectLogRecord(index) {
    const stream = state.stream;
    if (!stream || !stream.records[index]) return;
    stream.selectedKey = activityRecordKey(stream.records[index], index);
    document.querySelectorAll(".stream-row.selected").forEach(row => {
      row.classList.remove("selected");
    });
    const selected = document.querySelector(`.stream-row[data-index="${index}"]`);
    selected?.classList.add("selected");
    const pin = document.querySelector('[data-action="pin-selected-record"]');
    if (pin) pin.disabled = false;
    if (document.getElementById("log-inspector")?.hidden === false) {
      setLogInspector(true);
    }
  }

  function selectedLogRecord() {
    const stream = state.stream;
    if (!stream?.selectedKey) return null;
    const index = stream.records.findIndex((record, candidate) => activityRecordKey(record, candidate) === stream.selectedKey);
    return index >= 0 ? { index, record: stream.records[index] } : null;
  }

  function renderLogRecordInspector(index) {
    const target = document.getElementById("log-record-detail");
    const stream = state.stream;
    const record = stream?.records[index];
    if (!target || !record) return;
    const key = activityRecordKey(record, index);
    const selectedFormat = stream.profile.overrides.get(key) || "inherit";
    const origin = displayLogOrigin(record);
    const correlations = personal.correlationIDs(record);
    const handoffs = availableHandoffs(record);
    const pivotAction = !stream.eventLogPivot ? eventLogPivotButton(record, key) : "";
    const sourceActions = record.pod && !stream.eventLogPivot ? `
      <span>Focus the live stream</span>
      <button type="button" class="log-focus-choice" data-action="focus-log-pod" data-pod="${html(record.pod)}">Only this pod</button>
      ${record.container ? `<button type="button" class="log-focus-choice" data-action="focus-log-source" data-pod="${html(record.pod)}" data-container="${html(record.container)}">Only this source</button>` : ""}
    ` : "";
    const focusActions = pivotAction || sourceActions ? `<div class="log-record-focus">${pivotAction}${sourceActions}</div>` : "";
    target.innerHTML = `
      <div class="log-record-meta"><span>${html(formatTime(record.timestamp, true))}</span><span>${html(origin || record.type || "record")}</span></div>
      ${correlations.length ? `<div class="log-correlation"><span>Correlation</span>${correlations.map(item => `<code>${html(item.key)}=${html(item.value)}</code>`).join("")}</div>` : ""}
      ${handoffs.length ? `<div class="log-handoff-actions"><span>Open in</span>${handoffs.map(item => `<button type="button" class="btn ghost small" data-action="open-handoff" data-id="${html(item.id)}" data-index="${index}">${html(item.name)}</button>`).join("")}</div>` : ""}
      ${focusActions}
      <div class="log-record-actions">
        <span>Render this record as</span>
        ${["inherit", "raw", "json", "logfmt", "stack"].map(mode => `<button type="button" class="log-format-choice ${selectedFormat === mode ? "active" : ""}" data-action="format-log-record" data-format="${mode}" data-index="${index}">${mode === "inherit" ? "Default" : mode === "logfmt" ? "Key/value" : mode === "stack" ? "Stack trace" : mode.toUpperCase()}</button>`).join("")}
      </div>
      <div class="log-record-raw-heading"><span>Raw record</span><button type="button" class="btn ghost small" data-action="copy-log-record" data-index="${index}">Copy</button></div>
      <pre class="log-record-raw"></pre>`;
    target.querySelector(".log-record-raw").textContent = String(record.message || "");
  }

  function formatSelectedLogRecord(index, mode) {
    const stream = state.stream;
    const record = stream?.records[index];
    if (!stream || !record) return;
    const key = activityRecordKey(record, index);
    if (mode === "inherit") stream.profile.overrides.delete(key);
    else stream.profile.overrides.set(key, mode);
    scheduleActivityRender(true);
    requestAnimationFrame(() => {
      selectLogRecord(index);
      jumpToLogIndex(index, false);
    });
  }

  async function copyLogRecord(index) {
    const record = state.stream?.records[index];
    if (!record) return;
    await navigator.clipboard.writeText(String(record.message || ""));
    toast("Record copied");
  }

  function toggleLogEntry(index) {
    const stream = state.stream;
    const record = stream?.records[index];
    if (!stream || !record) return;
    const key = activityRecordKey(record, index);
    if (stream.expandedEntries.has(key)) stream.expandedEntries.delete(key);
    else stream.expandedEntries.add(key);
    scheduleActivityRender(true);
  }
  function renderLogFormatterPreview() {
    const target = document.getElementById("log-formatter-preview");
    const stream = state.stream;
    if (!target || !stream) return;
    const selected = selectedLogRecord();
    if (!selected) {
      target.textContent = "Select a record to preview this rule.";
      return;
    }
    stream.profile.formatError = "";
    const result = applyCustomLogFormatter(String(selected.record.message || ""), stream.profile);
    target.classList.toggle("error", Boolean(stream.profile.formatError));
    target.textContent = stream.profile.formatError || result?.text || "The selected record does not match this pattern.";
  }

  function setLogToolPanel(name, force) {
    const map = {
      filters: ["log-filter-panel", "toggle-log-filters"],
      formatter: ["log-formatter-panel", "toggle-log-formatter"],
      shortcuts: ["log-shortcut-panel", "toggle-log-shortcuts"],
    };
    for (const [otherName, [otherPanelID, otherAction]] of Object.entries(map)) {
      if (otherName === name) continue;
      const otherPanel = document.getElementById(otherPanelID);
      if (otherPanel) otherPanel.hidden = true;
      document.querySelector(`[data-action="${otherAction}"]`)?.setAttribute("aria-expanded", "false");
    }
    const [panelID, action] = map[name];
    const panel = document.getElementById(panelID);
    const button = document.querySelector(`[data-action="${action}"]`);
    if (!panel) return;
    const open = force ?? panel.hidden;
    panel.hidden = !open;
    button?.setAttribute("aria-expanded", String(open));
  }

  function toggleLogFilterPicker(force) {
    const picker = document.getElementById("log-filter-picker");
    const button = document.querySelector('[data-action="toggle-log-filter-picker"]');
    if (!picker) return;
    const open = force ?? picker.hidden;
    picker.hidden = !open;
    button?.setAttribute("aria-expanded", String(open));
  }

  function showLogFilter(filter) {
    const row = document.getElementById(`log-filter-row-${filter}`);
    if (!row) return;
    row.hidden = false;
    toggleLogFilterPicker(false);
    requestAnimationFrame(() => row.querySelector("input, select")?.focus());
  }

  function removeLogFilter(filter) {
    const config = {
      path: [["log-http-path-filter", ""]],
      method: [["log-http-method-filter", ""]],
      status: [["log-http-status-filter", ""]],
      regex: [["log-find-mode", "text"]],
      context: [["log-context-before", "0"], ["log-context-after", "0"]],
    };
    for (const [id, value] of config[filter] || []) {
      const input = document.getElementById(id);
      if (input) input.value = value;
    }
    const row = document.getElementById(`log-filter-row-${filter}`);
    if (row) row.hidden = true;
    scheduleActivityRender(true);
  }

  function setLogInspector(force) {
    const workbench = document.querySelector(".log-workbench");
    const inspector = document.getElementById("log-inspector");
    const button = document.querySelector('.log-commandbar [data-action="toggle-log-inspector"]');
    if (!workbench || !inspector) return;
    const open = force ?? inspector.hidden;
    const restoreFocus = !open && inspector.contains(document.activeElement);
    inspector.hidden = !open;
    workbench.classList.toggle("inspector-collapsed", !open);
    button?.classList.toggle("active", open);
    button?.setAttribute("aria-expanded", String(open));
    if (open) {
      renderLogResults();
      refreshSelectedLogInspector();
      requestAnimationFrame(() => scheduleLogPositionUpdate());
    } else if (restoreFocus) {
      requestAnimationFrame(() => button?.focus());
    }
  }

  function clearLogFilters() {
    const values = {
      "stream-search": "",
      "log-level-filter": "",
      "log-source-filter": "",
      "log-http-path-filter": "",
      "log-http-method-filter": "",
      "log-http-status-filter": "",
      "log-find-mode": "text",
      "log-context-before": "0",
      "log-context-after": "0",
    };
    for (const [id, value] of Object.entries(values)) {
      const input = document.getElementById(id);
      if (input) input.value = value;
    }
    for (const row of document.querySelectorAll(".log-filter-condition")) row.hidden = true;
    toggleLogFilterPicker(false);
    if (state.stream) state.stream.activeMatch = -1;
    scheduleActivityRender(true);
  }

  function resetLogFormatter() {
    const stream = state.stream;
    if (!stream) return;
    stream.profile.mode = "auto";
    stream.profile.pattern = "";
    stream.profile.template = "";
    stream.profile.compiled = null;
    stream.profile.compiledSource = "";
    stream.profile.formatError = "";
    stream.profile.overrides.clear();
    const mode = document.getElementById("log-formatter");
    const pattern = document.getElementById("log-custom-pattern");
    const template = document.getElementById("log-custom-template");
    if (mode) mode.value = "auto";
    updateLogFormatMenu("auto");
    if (pattern) pattern.value = "";
    if (template) template.value = "";
    renderLogFormatterPreview();
    scheduleActivityRender(true);
  }

  function structuredLogForRecord(record) {
    if (!record) return null;
    const message = String(record.message || "");
    if (record._runwakeStructuredMessage === message && record._runwakeStructuredFields === record.fields) {
      return record._runwakeStructured || null;
    }
    let parsed = parseStructuredLog(message);
    const supplied = record.fields || {};
    const suppliedIsEnriched = looksLikeHTTPFields(supplied);
    if (suppliedIsEnriched) {
      parsed = structuredLog({ ...supplied, ...(parsed?.fields || {}) });
    }
    record._runwakeStructuredMessage = message;
    record._runwakeStructuredFields = record.fields;
    record._runwakeStructured = parsed;
    return parsed;
  }

  function parseStructuredLog(message) {
    const value = String(message || "").trim();
    if (!value) return null;
    const accessLog = parseHTTPAccessLog(value);
    if (accessLog) return structuredLog(accessLog);
    if (value.startsWith("{") && value.endsWith("}")) {
      try {
        const fields = JSON.parse(value);
        if (fields && typeof fields === "object" && !Array.isArray(fields)) return structuredLog(fields);
      } catch {
        // A malformed JSON-looking line is still useful as ordinary text.
      }
    }

    const fields = {};
    const pairPattern = /(?:^|\s)([A-Za-z_][\w.-]*)=(?:"((?:\\.|[^"])*)"|'([^']*)'|([^\s]+))/g;
    let match;
    while ((match = pairPattern.exec(value)) !== null) {
      fields[match[1]] = match[2] ?? match[3] ?? match[4] ?? "";
    }
    const recognized = ["timestamp", "time", "level", "severity", "message", "msg", "event", "component", "status"];
    if (Object.keys(fields).length >= 2 && recognized.some(key => fields[key] !== undefined)) return structuredLog(fields);

    const bracketed = value.match(/^(\d{4}-\d{2}-\d{2}[T ][^\s]+)\s+(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\s+\[([^\]\r\n]+)\]\s*([\s\S]*)$/i);
    if (bracketed) {
      return structuredLog({
        timestamp: bracketed[1],
        level: bracketed[2],
        component: bracketed[3],
        message: bracketed[4].replace(/^(?::|-)\s*/, ""),
      });
    }
    const common = value.match(/^(\d{4}-\d{2}-\d{2}[T ][^\s]+)\s+(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\s+([\s\S]+)$/i);
    if (common) {
      return structuredLog({
        timestamp: common[1],
        level: common[2],
        message: common[3],
      });
    }
    return null;
  }

  function parseHTTPAccessLog(value) {
    if (!value.includes(" HTTP/") || !value.includes('"')) return null;
    const colon = value.indexOf(":");
    if (colon > 0 && colon <= 8) {
      const level = canonicalLogLevel(value.slice(0, colon));
      const rest = value.slice(colon + 1).trim();
      const separator = rest.indexOf(' - "');
      if (level && separator > 0) {
        const client = rest.slice(0, separator).trim();
        const requestAndStatus = rest.slice(separator + 4);
        const closingQuote = requestAndStatus.indexOf('"');
        if (closingQuote > 0) {
          return httpAccessFields(client, requestAndStatus.slice(0, closingQuote), requestAndStatus.slice(closingQuote + 1), level, "uvicorn_access");
        }
      }
    }
    const openQuote = value.indexOf('"');
    const closeQuote = openQuote >= 0 ? value.indexOf('"', openQuote + 1) : -1;
    if (openQuote < 1 || closeQuote < 0) return null;
    const client = value.slice(0, openQuote).trim().split(/\s+/, 1)[0];
    return httpAccessFields(client, value.slice(openQuote + 1, closeQuote), value.slice(closeQuote + 1), "", "common_access");
  }

  function httpAccessFields(client, requestLine, statusText, level, format) {
    const request = String(requestLine || "").trim().split(/\s+/);
    const status = String(statusText || "").trim().split(/\s+/);
    if (request.length !== 3 || !/^HTTP\/\d(?:\.\d)?$/i.test(request[2]) || !/^[1-5]\d\d$/.test(status[0] || "")) return null;
    const method = request[0].toUpperCase();
    const target = request[1];
    const queryIndex = target.indexOf("?");
    const path = queryIndex >= 0 ? target.slice(0, queryIndex) : target;
    const fields = {
      logger: "http",
      log_kind: "http_access",
      log_format: format,
      level,
      message: `${method} ${path}`,
      http_method: method,
      http_target: target,
      http_path: path,
      http_protocol: request[2].toUpperCase(),
      http_status: Number(status[0]),
      http_status_class: `${status[0][0]}xx`,
      client,
    };
    if (queryIndex >= 0) fields.http_query = target.slice(queryIndex + 1);
    const endpoint = splitClientEndpoint(client);
    fields.client_address = endpoint.address;
    if (endpoint.port) fields.client_port = endpoint.port;
    if (status.length > 1) fields.http_status_text = status.slice(1).join(" ");
    return fields;
  }

  function splitClientEndpoint(client) {
    const bracketed = String(client).match(/^\[([^\]]+)\]:(\d+)$/);
    if (bracketed) return { address: bracketed[1], port: bracketed[2] };
    const value = String(client);
    const colon = value.lastIndexOf(":");
    if (colon > 0 && !value.slice(0, colon).includes(":")) return { address: value.slice(0, colon), port: value.slice(colon + 1) };
    return { address: value, port: "" };
  }

  function canonicalLogLevel(value) {
    const level = String(value || "").trim().toUpperCase();
    if (level === "WARNING") return "WARN";
    if (level === "CRITICAL") return "FATAL";
    return ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"].includes(level) ? level : "";
  }

  function structuredLog(fields) {
    fields = normalizeHTTPFields(fields);
    const rawLevel = String(fields.level ?? fields.severity ?? "").replace(/\u001b\[[0-9;]*m/g, "");
    const levelMatch = rawLevel.match(/\b(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\b/i);
    const level = levelMatch ? levelMatch[1].toUpperCase().replace("WARNING", "WARN") : "";
    const timestamp = fields.timestamp ?? fields.time ?? fields.ts ?? "";
    const event = fields.event ?? fields.action ?? "";
    const description = fields.message ?? fields.msg ?? "";
    const summary = String(event && description ? `${event} · ${description}` : event || description || fields.component || "Structured log");
    const highlightKeys = [
      ["component", "component"],
      ["status", "status"],
      ["http_status", "status"],
      ["http_method", "method"],
      ["http_path", "path"],
      ["duration_ms", "duration"],
      ["provider", "provider"],
      ["model", "model"],
      ["model_infered", "model"],
      ["model_inferred", "model"],
      ["method", "method"],
      ["transaction_id", "transaction"],
    ];
    const seen = new Set();
    const highlights = [];
    for (const [key, label] of highlightKeys) {
      const item = fields[key];
      if (item === undefined || item === null || item === "" || item === "N/A" || seen.has(label)) continue;
      seen.add(label);
      highlights.push({ label, value: key === "duration_ms" ? `${item}ms` : String(item) });
      if (highlights.length === 5) break;
    }
    return { fields, level, timestamp, summary, highlights };
  }

  function looksLikeHTTPFields(fields) {
    const method = fields?.http_method ?? fields?.method ?? fields?.request_method;
    const target = fields?.http_target ?? fields?.http_path ?? fields?.path ?? fields?.url ?? fields?.request_uri;
    const status = fields?.http_status ?? fields?.status_code ?? fields?.response_status ?? fields?.status;
    return fields?.log_kind === "http_access" || Boolean(method && (target || status));
  }

  function normalizeHTTPFields(source) {
    if (!source || typeof source !== "object" || !looksLikeHTTPFields(source)) return source;
    const fields = { ...source };
    const method = String(fields.http_method ?? fields.method ?? fields.request_method ?? "").toUpperCase();
    const target = String(fields.http_target ?? fields.http_path ?? fields.path ?? fields.url ?? fields.request_uri ?? "");
    const statusMatch = String(fields.http_status ?? fields.status_code ?? fields.response_status ?? fields.status ?? "").match(/\b([1-5]\d\d)\b/);
    const status = statusMatch ? Number(statusMatch[1]) : 0;
    let path = String(fields.http_path || "");
    if (!path && target) {
      if (/^https?:\/\//i.test(target)) {
        try { path = new URL(target).pathname; } catch { path = target.split(/[?#]/, 1)[0]; }
      } else {
        path = target.split(/[?#]/, 1)[0];
      }
    }
    fields.logger ??= "http";
    fields.log_kind ??= "http_access";
    if (method) fields.http_method = method;
    if (target) fields.http_target = target;
    if (path) fields.http_path = path;
    if (status) {
      fields.http_status = status;
      fields.http_status_class = `${String(status)[0]}xx`;
    }
    if (!fields.message && method && path) fields.message = `${method} ${path}`;
    return fields;
  }

  function activityClass(record) {
    const value = `${record.level || ""} ${record.type || ""}`.toLowerCase();
    const status = Number(record.fields?.http_status || 0);
    if (status >= 500) return "error";
    if (status >= 400) return "warning";
    if (/error|fatal/.test(value)) return "error";
    if (/warn|termination|restart|unhealthy/.test(value)) return "warning";
    if (/system|event|runtime/.test(value)) return "system";
    return "log";
  }

  function isRuntimeEventRecord(record) {
    return String(record?.type || "").toLowerCase() === "event"
      || /(?:^|-)event$/.test(String(record?.source || "").toLowerCase());
  }
  const eventLogWindowMinutes = 2;
  const eventLogRecordsPerSide = 100;

  function updateHistoryLogsLink(attempt, returnPath = "/workloads?update_history=1") {
    const id = attempt?.outcome === "updated" ? attempt.replacement_container_id : attempt?.container_id;
    const timestamp = attempt?.finished_at || attempt?.started_at;
    if (!attempt?.id || !attempt.connection_current || !attempt.connection_id || !/^[a-f0-9]{64}$/.test(id || "") || !Number.isFinite(eventLogTimestamp(timestamp))) return "";
    const back = resourceRelatedRoute(returnPath, ["/workloads"]) || "/workloads?update_history=1";
    return `#/activity?${activityQuery({ connection_id: attempt.connection_id, kind: "Container", name: attempt.workload_name || id.slice(0, 12), update_attempt: attempt.id, history_uid: id, history_time: timestamp, history_source: attempt.outcome === "updated" ? "Replacement container" : "Original container", history_return: back })}`;
  }

  function openUpdateHistoryLogWindow(request) {
    if (!request.update_attempt || !/^[a-f0-9]{64}$/.test(request.history_uid || "") || !Number.isFinite(eventLogTimestamp(request.history_time))) return;
    const event = { timestamp: request.history_time, runtime_uid: request.history_uid, source: "docker-event", workload: request.name, fields: { reason: `${request.history_source === "Replacement container" ? "Replacement" : "Original"} container · ${request.history_uid.slice(0, 12)}` }, _sourceKey: activityTargetKey(state.stream.targets[0], 0) };
    showEventLogWindow(event, "", false);
  }

  function canPivotToEventLogs(record) {
    if (record?.source === "kubernetes-event" && !record.pod) return false;
    return isRuntimeEventRecord(record) || (record?.source === "kubernetes-pod" && record.type === "state"
      && ["Pod phase changed", "Container restart count changed", "Container state changed"].includes(record.message));
  }

  function eventLogWindow(records, event) {
    const timestamp = eventLogTimestamp(event.timestamp);
    if (!Number.isFinite(timestamp)) {
      return { indexes: [], nearest: -1, status: "timestamp-unavailable" };
    }
    const radius = eventLogWindowMinutes * 60 * 1000;
    const hasDockerIdentity = event.source === "docker-event" && event.runtime_uid;
    const before = [];
    const after = [];
    let earliest = Infinity;
    let latest = -Infinity;
    if (event._sourceKey) records.forEach((record, index) => {
      if (record.type !== "log" || record._sourceKey !== event._sourceKey) return;
      if (event.runtime_uid && record.runtime_uid !== event.runtime_uid) return;
      if (event.pod && record.pod !== event.pod) return;
      if (!hasDockerIdentity && event.container && record.container !== event.container) return;
      const time = eventLogTimestamp(record.timestamp);
      if (!Number.isFinite(time)) return;
      earliest = Math.min(earliest, time);
      latest = Math.max(latest, time);
      if (Math.abs(time - timestamp) <= radius) (time <= timestamp ? before : after).push({ index, time });
    });
    const inOrder = (a, b) => a.time - b.time || a.index - b.index;
    before.sort(inOrder);
    after.sort(inOrder);
    const previous = before.at(-1);
    const next = after[0];
    const indexes = [...before.slice(-eventLogRecordsPerSide), ...after.slice(0, eventLogRecordsPerSide)].map(item => item.index);
    if (indexes.length) {
      const nearest = previous && (!next || timestamp - previous.time <= next.time - timestamp) ? previous : next;
      return { indexes, nearest: nearest.index, status: "available" };
    }
    const status = earliest === Infinity ? "no-source-logs"
      : timestamp + radius < earliest || timestamp - radius > latest ? "window-unavailable" : "no-window-logs";
    return { indexes, nearest: -1, status };
  }

  function eventLogTimestamp(timestamp) {
    return String(timestamp || "").startsWith("0001-01-01") ? NaN : Date.parse(timestamp);
  }

  function eventLogPivotButton(record, key) {
    return canPivotToEventLogs(record)
      ? `<button type="button" class="log-focus-choice" data-action="show-event-log-window" data-key="${html(key)}">Nearby logs</button>`
      : "";
  }

  function openEventLogWindow(key, invoker) {
    const stream = state.stream;
    if (stream?.eventLogPivot) return;
    const event = stream?.records.find((record, index) => activityRecordKey(record, index) === key);
    if (!canPivotToEventLogs(event)) return;
    showEventLogWindow(event, key, Boolean(invoker?.closest("#log-inspector")));
  }

  function showEventLogWindow(event, key, inspectorInvoker) {
    const stream = state.stream;
    const container = document.getElementById("stream");
    const follow = document.getElementById("stream-follow");
    if (!stream || stream.eventLogPivot || !container || !follow) return;
    stream.eventLogPivot = {
      event,
      key,
      inspectorInvoker,
      selectedKey: stream.selectedKey,
      follow: follow.checked,
      lastRecord: stream.records.at(-1),
      scrollTop: container.scrollTop,
      anchor: eventLogViewportAnchor(container),
      positioned: false,
    };
    follow.checked = false;
    document.getElementById("stream-search").disabled = true;
    document.querySelector('[data-action="toggle-log-filters"]').disabled = true;
    setLogToolPanel("filters", false);
    const header = document.getElementById("event-log-window");
    const timestamp = header.querySelector("time");
    const hasTimestamp = Number.isFinite(eventLogTimestamp(event.timestamp));
    timestamp.textContent = hasTimestamp ? formatTime(event.timestamp, true) : "Timestamp unavailable";
    timestamp.dateTime = hasTimestamp ? event.timestamp : "";
    timestamp.title = event.timestamp || "";
    const origin = [event.workload, event.pod, event.container, event.fields?.reason || event.fields?.action].filter(Boolean);
    header.querySelector(".event-log-origin").textContent = [...new Set(origin)].join(" · ");
    document.getElementById("log-inspector").classList.add("event-log-focused");
    container.setAttribute("aria-describedby", "event-log-window-summary");
    header.hidden = false;
    if (!stream.request.update_attempt) header.querySelector("button").focus();
    scheduleActivityRender(true);
  }

  function closeEventLogWindow({ resume = false, restoreFocus = true } = {}) {
    const stream = state.stream;
    const pivot = stream?.eventLogPivot;
    if (!pivot) return;
    if (stream.request.update_attempt && restoreFocus) return;
    stream.eventLogPivot = null;
    stream.selectedKey = pivot.selectedKey;
    stream.eventLogReturn = { ...pivot, restoreFocus, resume };
    document.getElementById("event-log-window").hidden = true;
    document.getElementById("log-inspector").classList.remove("event-log-focused");
    document.getElementById("stream").removeAttribute("aria-describedby");
    document.getElementById("stream-search").disabled = false;
    document.querySelector('[data-action="toggle-log-filters"]').disabled = false;
    document.getElementById("stream-follow").checked = resume || (pivot.follow && pivot.lastRecord === stream.records.at(-1));
    scheduleActivityRender(true);
  }

  function eventLogViewportAnchor(container) {
    const top = container.getBoundingClientRect().top;
    for (const row of container.querySelectorAll(".stream-row")) {
      const bounds = row.getBoundingClientRect();
      if (bounds.bottom > top) return { key: row.dataset.key, offset: bounds.top - top };
    }
    return null;
  }

  function restoreEventLogViewport(container, anchor) {
    if (!anchor) return false;
    const row = container.querySelector(`.stream-row[data-key="${CSS.escape(anchor.key)}"]`);
    if (!row) return false;
    container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.offset;
    return true;
  }

  function restoreLogViewAfterEvent(stream, container) {
    const returning = stream.eventLogReturn;
    if (!returning) return;
    stream.eventLogReturn = null;
    if (!document.getElementById("stream-follow").checked && !restoreEventLogViewport(container, returning.anchor)) {
      container.scrollTop = returning.scrollTop;
      if (returning.anchor) toast("The prior position has left the live buffer.");
    }
    if (returning.restoreFocus) {
      const inspector = document.getElementById("log-inspector");
      const returnRoot = returning.inspectorInvoker && !inspector?.hidden ? document.getElementById("log-record-detail") : container;
      const invoker = !returning.resume && returnRoot?.querySelector(`[data-action="show-event-log-window"][data-key="${CSS.escape(returning.key)}"]`);
      (invoker || container).focus({ preventScroll: true });
    }
  }

  function renderEventLogWindow(stream, container, recalculate) {
    const pivot = stream.eventLogPivot;
    if (!recalculate && !stream.fullRender) return;
    const { indexes, nearest, status } = eventLogWindow(stream.records, pivot.event);
    const message = stream.historyLoading && !indexes.length ? "Loading logs for this recorded container and time…" : {
      "timestamp-unavailable": "This event has no runtime timestamp.",
      "no-source-logs": pivot.key ? "No timestamped logs from this source are buffered." : "No logs are available for this recorded container and time. It may have been removed or its logs may have expired.",
      "window-unavailable": "This event window is outside the buffered logs for this source.",
      "no-window-logs": `No matching logs are buffered within ${eventLogWindowMinutes} minutes of this event.`,
      "available": `Showing nearest ${logBufferSummary(stream.records, indexes)} within ±${eventLogWindowMinutes} min`,
    }[status];
    const summary = document.getElementById("event-log-window-summary");
    if (summary.textContent !== message) summary.textContent = message;
    const count = document.getElementById("log-buffer-count");
    if (count) count.textContent = `${logBufferSummary(stream.records, indexes)} shown`;
    const anchor = eventLogViewportAnchor(container);
    const focused = document.activeElement?.closest(".stream-row[data-key]");
    if (indexes.length) {
      const fragment = document.createDocumentFragment();
      for (const index of indexes) fragment.append(activityRow(stream.records[index], index, false));
      container.replaceChildren(fragment);
      if (!pivot.positioned || !restoreEventLogViewport(container, anchor)) {
        const row = container.querySelector(`.stream-row[data-index="${nearest}"]`);
        if (row) container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - (container.clientHeight - row.offsetHeight) / 2;
        pivot.positioned = true;
      }
      if (focused) container.querySelector(`.stream-row[data-key="${CSS.escape(focused.dataset.key)}"]`)?.focus({ preventScroll: true });
    } else {
      container.replaceChildren();
      pivot.positioned = false;
    }
    stream.matchIndexes = [];
    stream.visibleIndexes = indexes;
    stream.renderedCount = stream.records.length;
    stream.fullRender = false;
    renderLogMatchMarkers();
    updateLogNavigationButtons();
    refreshSelectedLogInspector();
    scheduleLogPositionUpdate();
  }
  function showAddConnection(kind = "kubernetes") {
    if (kind === "agent" && !remoteAgentsAvailable()) {
      toast("Remote agents are coming soon");
      kind = "kubernetes";
    }
    const settings = state.settings || { exec_plugin_policy: "allowlist", exec_plugin_allowlist: [] };
    const direct = kind !== "agent";
    showModal(`
      <div class="modal-header"><div><h2 class="modal-title">${direct ? "Add connection" : "Create remote agent"}</h2></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div>
      <div class="modal-body">
        <div class="tabs connection-kind-tabs" role="group" aria-label="Runtime type">
          ${connectionKindButton(kind, "kubernetes", "Kubernetes")}
          ${connectionKindButton(kind, "docker", "Docker")}
          ${remoteAgentsAvailable() ? connectionKindButton(kind, "agent", "Remote agent") : ""}
        </div>
        <form id="connection-form">
          <input type="hidden" name="kind" value="${kind}">
          ${kind === "kubernetes" ? kubernetesForm(settings) : kind === "docker" ? dockerForm() : remoteAgentForm(settings)}
        </form>
      </div>
      <div class="modal-footer connection-footer">
        <div id="connection-test-state" class="connection-test-state idle" role="status" ${direct ? "" : "hidden"}><span></span><strong>${direct ? "Not tested" : ""}</strong></div>
        <div class="connection-footer-actions">
          <button type="button" class="btn" data-action="close-modal">Cancel</button>
          ${direct ? `<button type="button" class="btn" data-action="test-draft-connection">Test</button><span id="add-connection-gate" class="button-gate locked" tabindex="0" data-tooltip="Test the connection successfully before adding it."><button type="button" class="btn primary" data-action="submit-connection" disabled>Add</button></span>` : `<button type="button" class="btn" data-action="test-agent-ssh" hidden>Test</button><span id="add-connection-gate" class="button-gate"><button type="button" class="btn primary" data-action="submit-connection">Create setup</button></span>`}
        </div>
      </div>`, "wide connection-modal");
    document.getElementById("kube-source")?.addEventListener("change", updateKubeSourceFields);
    document.getElementById("kube-transport")?.addEventListener("change", updateKubeTransportFields);
    document.getElementById("http-proxy-mode")?.addEventListener("change", event => {
      updateHTTPProxyFields();
      if (event.target.value === "http") requestAnimationFrame(() => document.querySelector('[name="http_proxy_url"]')?.focus());
    });
    document.getElementById("kube-platform")?.addEventListener("change", updateKubePlatformFields);
    document.querySelector('[name="kubeconfig"]')?.addEventListener("input", inferKubeconfigMetadata);
    document.getElementById("oc-login-command")?.addEventListener("input", updateOpenShiftLogin);
    for (const id of ["openshift-server-input", "openshift-auth-method", "openshift-token-input", "openshift-username-input", "openshift-password-input", "openshift-insecure-input"]) {
      document.getElementById(id)?.addEventListener("input", () => updateOpenShiftManual());
      document.getElementById(id)?.addEventListener("change", () => updateOpenShiftManual());
    }
    document.getElementById("cloud-credential-command")?.addEventListener("input", applyCloudCommandToFields);
    document.getElementById("cloud-import-button")?.addEventListener("click", importCloudKubeconfig);
    document.querySelector('[name="name"]')?.addEventListener("input", event => {
      delete event.target.dataset.openshiftAutofilled;
      delete event.target.dataset.cloudAutofilled;
      delete event.target.dataset.kubeconfigAutofilled;
      delete event.target.dataset.dockerAutofilled;
    });
    document.querySelector('[name="context"]')?.addEventListener("input", event => delete event.target.dataset.computed);
    document.getElementById("kubeconfig-file")?.addEventListener("change", readKubeconfigFile);
    document.querySelector('[name="endpoint"]')?.addEventListener("input", updateDockerConnectionName);
    document.getElementById("ssh-profile-select")?.addEventListener("change", () => {
      updateSSHProfileSelection();
      updateDockerConnectionName();
    });
    document.getElementById("docker-transport")?.addEventListener("change", updateDockerTransportFields);
    document.getElementById("namespace-mode")?.addEventListener("change", updateNamespaceField);
    document.getElementById("remote-agent-kind")?.addEventListener("change", updateRemoteAgentFields);
    document.getElementById("remote-agent-mode")?.addEventListener("change", updateRemoteAgentFields);
    document.getElementById("remote-agent-namespace-mode")?.addEventListener("change", updateRemoteAgentFields);
    document.getElementById("remote-agent-setup-method")?.addEventListener("change", updateRemoteAgentFields);
    const connectionForm = document.getElementById("connection-form");
    connectionForm.dataset.testPassed = direct ? "false" : "not-required";
    connectionForm.addEventListener("input", invalidateConnectionTest);
    connectionForm.addEventListener("change", invalidateConnectionTest);
    updateKubeSourceFields();
    updateKubeTransportFields();
    updateKubePlatformFields();
    updateNamespaceField();
    updateRemoteAgentFields();
    updateDockerTransportFields();
    updateHTTPProxyFields();
    updateSSHProfileSelection();
    updateDockerConnectionName();
  }

  function connectionKindButton(selected, kind, label) {
    const active = selected === kind;
    return `<button type="button" class="tab${active ? " active" : ""}" data-action="switch-add-kind" data-kind="${kind}" aria-pressed="${active}" ${active ? "autofocus" : ""}>${label}</button>`;
  }

  function kubernetesForm(settings) {
    return `<div class="form-grid">
      <label class="full">Cluster setup<select id="kube-platform"><option value="kubernetes">Kubernetes kubeconfig</option><option value="openshift">Red Hat OpenShift</option><option value="eks">Amazon EKS</option><option value="gke">Google GKE</option><option value="aks">Microsoft Azure AKS</option></select></label>
      <label class="full">Connection name<input class="field" name="name" placeholder="Production cluster" required></label>
      <div class="full" id="kube-standard-fields">
        <label>Runtime access<select id="kube-transport" name="transport"><option value="direct">From this computer</option><option value="ssh">From an SSH profile</option></select></label>
        ${sshFields()}
        ${httpProxyControl()}
        <label>Kubeconfig source<select id="kube-source" name="kubeconfig_source"><option value="path">Path on this computer</option><option value="upload">Paste or upload a copy</option></select></label>
        <label id="kube-path-field">Kubeconfig path<input class="field mono" name="kubeconfig_path" placeholder="~/.kube/config"><span id="kube-path-hint" class="hint">The path, referenced CA files, client certificates, and exec commands must exist on this computer.</span></label>
        <div id="kube-upload-field" hidden><label>Kubeconfig content<textarea class="mono" name="kubeconfig" placeholder="apiVersion: v1…"></textarea><span class="hint">Referenced files must exist on the Runwake host. Flatten kubeconfigs that reference local-only files before uploading.</span></label><div class="file-input-row"><input id="kubeconfig-file" type="file" accept=".yaml,.yml,.config,text/yaml,application/yaml"></div></div>
      </div>
      <div class="full" id="openshift-login-fields" hidden>
        <label><span>OpenShift login command <small class="optional-label">Optional</small></span><textarea id="oc-login-command" class="mono compact-textarea" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="oc login --token=sha256~… --server=https://api.cluster.example:6443"></textarea></label>
        <div class="form-grid provider-fields">
          <label class="full">API server<input id="openshift-server-input" class="field mono" type="url" placeholder="https://api.cluster.example:6443"></label>
          <label>Authentication<select id="openshift-auth-method"><option value="token">Bearer token</option><option value="password">Username and password</option></select></label>
          <label id="openshift-token-field">Token<input id="openshift-token-input" class="field mono" type="password" autocomplete="off" placeholder="sha256~…"></label>
          <label id="openshift-username-field" hidden>Username<input id="openshift-username-input" class="field" autocomplete="username"></label>
          <label id="openshift-password-field" hidden>Password<input id="openshift-password-input" class="field" type="password" autocomplete="current-password"></label>
          <label class="choice full-choice full"><input id="openshift-insecure-input" type="checkbox"><span><span class="choice-title">Skip TLS certificate verification</span><span class="choice-copy">Use only when the cluster uses a certificate this computer cannot verify.</span></span></label>
        </div>
        <div id="openshift-login-status" class="notice info openshift-login-status">Waiting for an <span class="mono">oc login</span> command.</div>
        <div class="openshift-preview" id="openshift-preview" hidden>
          <div><span>Server</span><strong id="openshift-server"></strong></div>
          <div><span>Authentication</span><strong id="openshift-auth"></strong></div>
        </div>
      </div>
      <div class="full" id="cloud-login-fields" hidden>
        <label><span><span id="cloud-command-label">Cloud credential command</span> <small class="optional-label">Optional</small></span><textarea id="cloud-credential-command" class="mono compact-textarea" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea></label>
        <div id="cloud-provider-fields" class="form-grid provider-fields"></div>
        <div class="cloud-import-row"><button id="cloud-import-button" class="btn small" type="button">Import kubeconfig</button><span id="cloud-cli-requirement" class="hint"></span></div>
        <div id="cloud-import-status" class="notice info cloud-import-status">Paste the provider credential command, then import it.</div>
        <div class="openshift-preview" id="cloud-preview" hidden>
          <div><span>Cluster</span><strong id="cloud-cluster"></strong></div>
          <div><span>Credential helper</span><strong id="cloud-auth"></strong></div>
        </div>
      </div>
      <label>Namespace scope<select id="namespace-mode" name="namespace_mode"><option value="all">All permitted namespaces</option><option value="selected">Selected namespaces</option></select></label>
      <label id="namespace-field" hidden>Namespaces<input class="field" name="namespaces" placeholder="payments, platform"></label>
    </div>
    <details id="kube-advanced-options" class="kube-overrides">
      <summary>
        <span class="kube-overrides-copy"><strong>Cluster access overrides</strong><small>Context and legacy SSH connection options</small></span>
        <span class="kube-overrides-toggle"><span class="kube-overrides-action"><span class="when-closed">Configure</span><span class="when-open">Hide</span></span><span class="kube-overrides-chevron" aria-hidden="true">›</span></span>
      </summary>
      <div class="kube-overrides-body">
        <div class="form-grid">
          <label class="full">Context override<input class="field mono" name="context" placeholder="production"></label>
          <label id="kube-kubectl-field" hidden>Remote kubectl executable<input class="field mono" name="kubectl_path" placeholder="${html(settings.kubectl_path || "kubectl")}"></label>
          <label id="kube-exec-policy-field" hidden>Exec credential plugins<select name="exec_policy"><option value="deny" ${settings.exec_plugin_policy === "deny" ? "selected" : ""}>Deny</option><option value="allowlist" ${settings.exec_plugin_policy === "allowlist" ? "selected" : ""}>Allow listed commands</option><option value="allow" ${settings.exec_plugin_policy === "allow" ? "selected" : ""}>Allow all kubeconfig exec commands</option></select></label>
          <label id="kube-exec-allowlist-field" class="full" hidden>Allowed exec commands<input class="field mono" name="exec_allowlist" value="${html((settings.exec_plugin_allowlist || []).join(", "))}"><span class="hint">Examples include aws, oc, az, gcloud, kubelogin, and custom organization login tools.</span></label>
          <label id="kube-environment-field" class="full" hidden>Environment overrides<textarea class="mono" name="environment" placeholder="AWS_PROFILE=production&#10;AZURE_CONFIG_DIR=/runwake/azure"></textarea><span class="hint">Passed to kubectl and credential plugins on the SSH host.</span></label>
        </div>
      </div>
    </details>`;
  }

  function dockerForm() {
    return `<div class="form-grid">
      <label>Connection name<input class="field" name="name" placeholder="Local Docker" required></label>
      <label>Runtime access<select id="docker-transport" name="transport"><option value="local">Local socket</option><option value="ssh">From an SSH profile</option><option value="api">Remote Engine API</option></select><span id="runtime-access-hint" class="hint" hidden></span></label>
      ${sshFields()}
      ${httpProxyControl()}
      <label id="docker-endpoint-field" class="full">Engine endpoint<input class="field mono" name="endpoint" value="unix:///var/run/docker.sock" required><span id="docker-endpoint-hint" class="hint" hidden></span></label>
      <fieldset class="runtime-permission full">
        <legend>Docker permissions</legend>
        <div class="runtime-permission-options">
          <label class="choice"><input type="radio" name="access_mode" value="read_only" checked><span><span class="choice-title">View only</span><span class="choice-copy">Inspect containers, logs, events, and metrics without changing workloads.</span></span></label>
          <label class="choice"><input type="radio" name="access_mode" value="manage"><span><span class="choice-title">Manage containers</span><span class="choice-copy">Start, stop, restart, update, or delete containers and manage Compose workloads.</span></span></label>
        </div>
        <p class="runtime-permission-note">Runwake enforces this choice in its interface and API. The Docker endpoint itself remains privileged.</p>
      </fieldset>
    </div>
    <details id="docker-tls-options" class="disclosure" hidden><summary>TLS client authentication</summary>
      <div class="form-grid">
        <label class="full">Server name<input class="field mono" name="tls_server_name" placeholder="docker.example.com"></label>
        <label class="full">CA certificate<textarea class="mono" name="tls_ca" placeholder="-----BEGIN CERTIFICATE-----"></textarea></label>
        <label>Client certificate<textarea class="mono" name="tls_cert" placeholder="-----BEGIN CERTIFICATE-----"></textarea></label>
        <label>Client private key<textarea class="mono" name="tls_key" placeholder="-----BEGIN PRIVATE KEY-----"></textarea></label>
      </div>
    </details>`;
  }

  function remoteAgentForm(settings) {
    return `<div class="form-grid">
      <label>Connection name<input class="field" name="name" placeholder="Production agent" required></label>
      <label>Target<select id="remote-agent-kind" name="agent_kind"><option value="kubernetes">Kubernetes cluster</option><option value="docker">Docker host</option></select></label>
      <label class="full">Setup method<select id="remote-agent-setup-method" name="setup_method"><option value="instructions">Generate setup instructions</option><option value="ssh">Install over SSH</option></select></label>
      ${sshFields()}
      <label id="remote-agent-kubeconfig-field" class="full" hidden>Remote kubeconfig path<input class="field mono" name="remote_kubeconfig_path" value="~/.kube/config"><span class="hint">Path on the SSH host.</span></label>
      <label id="remote-agent-kubectl-field" hidden>Remote kubectl executable<input class="field mono" name="remote_kubectl_path" value="kubectl"></label>
      <label id="remote-agent-docker-socket-field" class="full" hidden>Remote Docker socket<input class="field mono" name="docker_socket_path" value="/var/run/docker.sock"></label>
      <label>Run mode<select id="remote-agent-mode" name="mode"><option value="persistent">Persistent</option><option value="temporary">Temporary</option></select></label>
      <label id="remote-agent-ttl-field" hidden>Lifetime in minutes<input class="field" name="ttl_minutes" type="number" min="1" value="30"></label>
      <label class="full">Runwake server URL<input class="field mono" name="server_url" type="url" value="${html(settings.public_url || "")}" placeholder="https://runwake.example.com" required><span class="hint">Must be reachable from the target.</span></label>
      <label class="full">Agent image<input class="field mono" name="image" value="${html(settings.default_agent_image || "")}" placeholder="registry.example.com/runwake-agent:0.1.0" required></label>
      <label id="remote-agent-namespace-field">Agent namespace<input class="field mono" name="agent_namespace" value="runwake-system"></label>
      <label id="remote-agent-scope-field">Workload namespace scope<select id="remote-agent-namespace-mode" name="namespace_mode"><option value="all">All permitted namespaces</option><option value="selected">Selected namespaces</option></select></label>
      <label id="remote-agent-namespaces-field" class="full" hidden>Namespaces<input class="field" name="namespaces" placeholder="payments, platform"></label>
    </div>
    <div id="remote-agent-docker-warning" class="notice mt-16" hidden>Docker agents require privileged socket access.</div>`;
  }

  function sshFields() {
    const options = state.sshProfiles.map(profile => `<option value="${html(profile.id)}">${html(profile.name)} — ${html(sshProfileTarget(profile))}</option>`).join("");
    return `<section id="ssh-fields" class="full ssh-profile-picker" hidden>
      <div class="ssh-profile-picker-main">
        <label>SSH profile<select id="ssh-profile-select" name="ssh_profile_id">${options}<option value="__new__">${state.sshProfiles.length ? "New SSH profile…" : "Create your first SSH profile"}</option></select></label>
        <div id="ssh-profile-summary" class="ssh-profile-summary"></div>
      </div>
      <fieldset id="ssh-inline-create" class="ssh-inline-create" ${state.sshProfiles.length ? "hidden disabled" : ""}>
        <div class="ssh-inline-heading"><div><strong>New SSH profile</strong></div><button class="btn ghost small" type="button" data-action="cancel-inline-ssh" ${state.sshProfiles.length ? "" : "hidden"}>Cancel</button></div>
        ${sshProfileEditorFields("ssh_profile_", true)}
      </fieldset>
    </section>`;
  }

  function httpProxyControl() {
    return `<section id="http-proxy-control" class="full http-proxy-control">
      <label>HTTP proxy<select id="http-proxy-mode" name="http_proxy_mode"><option value="none">No proxy</option><option value="http">Use an HTTP proxy</option></select><span id="http-proxy-hint" class="hint" hidden></span></label>
      <fieldset id="http-proxy-fields" class="http-proxy-fields" hidden disabled>
        <label>Proxy URL<input class="field mono" name="http_proxy_url" autocomplete="off" placeholder="http://proxy.example.com:8080" required></label>
        <label><span>Bypass proxy <small class="optional-label">Optional</small></span><input class="field mono" name="http_proxy_no_proxy" placeholder="localhost, 127.0.0.1, .svc"><span class="hint">Hosts, domains, IP ranges, or ports that should connect directly.</span></label>
      </fieldset>
    </section>`;
  }

  function sshProfileEditorFields(prefix = "", inline = false) {
    return `<div class="ssh-profile-editor-grid">
      <label>Profile name<input class="field" name="${prefix}name" placeholder="Production bastion" ${inline ? "" : "autofocus"} required></label>
      <label>Host<input class="field mono" name="${prefix}host" autocomplete="off" placeholder="server.example.com" required></label>
      <label><span>User <small class="optional-label">Optional</small></span><input class="field mono" name="${prefix}user" autocomplete="username" placeholder="ubuntu"></label>
      <label>Port<input class="field" name="${prefix}port" type="number" min="1" max="65535" value="22" required></label>
    </div>
    <details class="ssh-profile-details">
      <summary><span><strong>Authentication and routing</strong><small>Private key, host verification, and jump host</small></span><span class="settings-chevron" aria-hidden="true">›</span></summary>
      <div class="ssh-profile-details-body">
        <label><span>Private key <small class="optional-label">Optional</small></span><textarea class="mono compact-textarea" name="${prefix}private_key" autocomplete="off" spellcheck="false" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea><span class="hint">Leave blank to use your SSH agent, SSH config, or default keys.</span></label>
        <div class="ssh-profile-editor-grid">
          <label>Host verification<select name="${prefix}host_key_policy"><option value="accept-new">Trust new hosts; reject changes</option><option value="strict">Require a known-host entry</option></select></label>
          <label><span>Known hosts file <small class="optional-label">Optional</small></span><input class="field mono" name="${prefix}known_hosts_path" placeholder="~/.ssh/known_hosts"></label>
          <label class="full"><span>Jump host <small class="optional-label">Optional</small></span><input class="field mono" name="${prefix}proxy_jump" placeholder="bastion.example.com"></label>
        </div>
      </div>
    </details>
    ${inline ? `<div class="ssh-inline-actions"><span id="ssh-profile-save-state" class="hint" role="status"></span><button class="btn small" type="button" data-action="save-inline-ssh-profile">Save profile</button></div>` : ""}`;
  }

  function updateSSHProfileSelection() {
    const picker = document.getElementById("ssh-fields");
    const select = document.getElementById("ssh-profile-select");
    const creator = document.getElementById("ssh-inline-create");
    const summary = document.getElementById("ssh-profile-summary");
    if (!picker || !select || !creator || !summary) return;
    const creating = select.value === "__new__";
    creator.hidden = !creating;
    creator.disabled = picker.hidden || !creating;
    const profile = state.sshProfiles.find(item => item.id === select.value);
    summary.hidden = !profile;
    summary.innerHTML = profile ? `<span><strong>${html(sshProfileTarget(profile))}</strong><small>${profile.has_private_key ? "Stored key" : "SSH agent or default key"}${profile.proxy_jump ? ` · via ${html(profile.proxy_jump)}` : ""}</small></span><button class="btn ghost small" type="button" data-action="manage-ssh-profiles">Manage</button>` : "";
  }

  function updateRemoteAgentFields() {
    const kind = document.getElementById("remote-agent-kind")?.value;
    const mode = document.getElementById("remote-agent-mode")?.value;
    const namespaceMode = document.getElementById("remote-agent-namespace-mode")?.value;
    const setupMethod = document.getElementById("remote-agent-setup-method")?.value;
    const useSSH = setupMethod === "ssh";
    for (const id of ["remote-agent-namespace-field", "remote-agent-scope-field"]) {
      const field = document.getElementById(id);
      if (field) field.hidden = kind !== "kubernetes";
    }
    const namespaces = document.getElementById("remote-agent-namespaces-field");
    if (namespaces) namespaces.hidden = kind !== "kubernetes" || namespaceMode !== "selected";
    const ttl = document.getElementById("remote-agent-ttl-field");
    if (ttl) ttl.hidden = mode !== "temporary";
    setSSHFieldsVisible(useSSH);
    const kubeconfig = document.getElementById("remote-agent-kubeconfig-field");
    const kubectl = document.getElementById("remote-agent-kubectl-field");
    const dockerSocket = document.getElementById("remote-agent-docker-socket-field");
    const dockerWarning = document.getElementById("remote-agent-docker-warning");
    if (kubeconfig) kubeconfig.hidden = !useSSH || kind !== "kubernetes";
    if (kubectl) kubectl.hidden = !useSSH || kind !== "kubernetes";
    if (dockerSocket) dockerSocket.hidden = !useSSH || kind !== "docker";
    if (dockerWarning) dockerWarning.hidden = kind !== "docker";
    const form = document.getElementById("connection-form");
    const test = modalRoot.querySelector('[data-action="test-agent-ssh"]');
    const submit = modalRoot.querySelector('[data-action="submit-connection"]');
    const gate = document.getElementById("add-connection-gate");
    const testState = document.getElementById("connection-test-state");
    if (!form || !test || !submit || !gate) return;
    test.hidden = !useSSH;
    if (testState) testState.hidden = !useSSH;
    submit.textContent = useSSH ? "Install" : "Create setup";
    submit.disabled = useSSH;
    form.dataset.testPassed = useSSH ? "false" : "not-required";
    gate.classList.toggle("locked", useSSH);
    gate.toggleAttribute("tabindex", useSSH);
    gate.tabIndex = useSSH ? 0 : -1;
    if (useSSH) {
      gate.dataset.tooltip = "Test the SSH target successfully before installing.";
      updateConnectionTestState("idle", "Not tested");
    } else {
      gate.removeAttribute("data-tooltip");
      gate.removeAttribute("tabindex");
    }
  }

  function updateKubeSourceFields() {
    const value = document.getElementById("kube-source")?.value;
    const path = document.getElementById("kube-path-field");
    const upload = document.getElementById("kube-upload-field");
    if (path) path.hidden = value !== "path";
    if (upload) upload.hidden = value !== "upload";
  }

  function updateKubeTransportFields() {
    const useSSH = document.getElementById("kube-transport")?.value === "ssh";
    if (!document.getElementById("kube-transport")) return;
    setSSHFieldsVisible(useSSH);
    const accessHint = document.getElementById("runtime-access-hint");
    if (accessHint) accessHint.textContent = useSSH ? "kubectl runs on the selected SSH host." : "Runwake connects directly to the Kubernetes API; kubectl is not required.";
    for (const id of ["kube-kubectl-field", "kube-exec-policy-field", "kube-exec-allowlist-field", "kube-environment-field"]) {
      const field = document.getElementById(id);
      if (field) field.hidden = !useSSH;
    }
    const source = document.getElementById("kube-source");
    const path = document.querySelector('[name="kubeconfig_path"]');
    const hint = document.getElementById("kube-path-hint");
    if (source) {
      if (useSSH) source.value = "path";
      source.disabled = useSSH;
      const pathOption = source.querySelector('option[value="path"]');
      if (pathOption) pathOption.textContent = useSSH ? "Path on the SSH host" : "Path on this computer";
    }
    if (path && useSSH && (!path.value || path.value === "~/.kube/config")) path.value = "~/.kube/config";
    if (hint) hint.textContent = useSSH
      ? "The path, referenced files, kubectl, and credential helpers must exist on the SSH host."
      : "The path and any referenced CA or client-certificate files must exist on this computer.";
    updateHTTPProxyFields();
    updateKubeSourceFields();
  }

  function updateDockerTransportFields() {
    const transport = document.getElementById("docker-transport")?.value;
    if (!transport) return;
    const useSSH = transport === "ssh";
    setSSHFieldsVisible(useSSH);
    const accessHint = document.getElementById("runtime-access-hint");
    if (accessHint) {
      accessHint.hidden = transport === "local";
      accessHint.textContent = useSSH
        ? "Docker commands run on the selected SSH host."
        : transport === "api" ? "Runwake connects from this computer." : "";
    }
    const proxyControl = document.getElementById("http-proxy-control");
    const proxyMode = document.getElementById("http-proxy-mode");
    if (proxyControl) proxyControl.hidden = transport === "local";
    if (proxyMode) proxyMode.disabled = transport === "local";
    const endpoint = document.querySelector('[name="endpoint"]');
    const hint = document.getElementById("docker-endpoint-hint");
    const tls = document.getElementById("docker-tls-options");
    if (endpoint) {
      const defaults = ["unix:///var/run/docker.sock", "/var/run/docker.sock", "tcp://docker.example.com:2376"];
      if (!endpoint.value || defaults.includes(endpoint.value)) {
        endpoint.value = useSSH ? "/var/run/docker.sock" : transport === "api" ? "tcp://docker.example.com:2376" : "unix:///var/run/docker.sock";
      }
    }
    if (hint) {
      hint.hidden = transport === "local";
      hint.textContent = useSSH
        ? "Socket path or Engine API reachable from the SSH host. Requires the Docker CLI."
        : transport === "api" ? "HTTP or TLS Docker Engine endpoint." : "";
    }
    if (tls) tls.hidden = transport !== "api";
    updateHTTPProxyFields();
    updateDockerConnectionName();
  }

  function updateHTTPProxyFields() {
    const control = document.getElementById("http-proxy-control");
    const mode = document.getElementById("http-proxy-mode");
    const fields = document.getElementById("http-proxy-fields");
    const hint = document.getElementById("http-proxy-hint");
    if (!control || !mode || !fields) return;
    const enabled = !control.hidden && !mode.disabled && mode.value === "http";
    fields.hidden = !enabled;
    fields.disabled = !enabled;
    const useSSH = document.getElementById("kube-transport")?.value === "ssh" || document.getElementById("docker-transport")?.value === "ssh";
    if (hint) {
      hint.hidden = !enabled;
      hint.textContent = useSSH ? "Must be reachable from the selected SSH host." : "Must be reachable from this computer.";
    }
  }

  function setSSHFieldsVisible(visible) {
    const fields = document.getElementById("ssh-fields");
    if (!fields) return;
    fields.hidden = !visible;
    const select = document.getElementById("ssh-profile-select");
    if (select) select.required = visible;
    updateSSHProfileSelection();
  }

  function updateKubePlatformFields() {
    const platform = document.getElementById("kube-platform")?.value || "kubernetes";
    const openshift = platform === "openshift";
    const cloud = ["eks", "gke", "aks"].includes(platform);
    const name = document.querySelector('[name="name"]');
    const context = document.querySelector('[name="context"]');
    if (name && ((openshift && (name.dataset.cloudAutofilled === "true" || name.dataset.kubeconfigAutofilled === "true")) || (cloud && (name.dataset.openshiftAutofilled === "true" || name.dataset.kubeconfigAutofilled === "true")) || (!openshift && !cloud && (name.dataset.cloudAutofilled === "true" || name.dataset.openshiftAutofilled === "true")))) {
      name.value = "";
      delete name.dataset.cloudAutofilled;
      delete name.dataset.openshiftAutofilled;
      delete name.dataset.kubeconfigAutofilled;
    }
    if (!openshift && context?.value === "runwake-openshift") context.value = "";
    if (cloud && context?.dataset.computed === "true") {
      context.value = "";
      delete context.dataset.computed;
    }
    const standard = document.getElementById("kube-standard-fields");
    const login = document.getElementById("openshift-login-fields");
    const cloudLogin = document.getElementById("cloud-login-fields");
    const advanced = document.getElementById("kube-advanced-options");
    const source = document.getElementById("kube-source");
    const transport = document.getElementById("kube-transport");
    if (standard) standard.hidden = openshift || cloud;
    if (login) login.hidden = !openshift;
    if (cloudLogin) cloudLogin.hidden = !cloud;
    if (advanced) advanced.hidden = openshift || cloud;
    if (source && (openshift || cloud)) {
      if (transport) transport.value = "direct";
      updateKubeTransportFields();
      source.value = "upload";
      if (openshift) updateOpenShiftLogin();
      if (cloud) updateCloudImportFields(platform);
    } else {
      updateKubeSourceFields();
    }
  }
  function updateCloudImportFields(provider) {
    const options = {
      eks: {
        label: "AWS credential command",
        placeholder: "aws eks update-kubeconfig --region us-east-1 --name production",
        requirement: "Requires a signed-in AWS CLI.",
      },
      gke: {
        label: "Google Cloud credential command",
        placeholder: "gcloud container clusters get-credentials production --location us-central1 --project my-project",
        requirement: "Requires a signed-in gcloud CLI.",
      },
      aks: {
        label: "Azure credential command",
        placeholder: "az aks get-credentials --resource-group platform --name production",
        requirement: "Requires a signed-in Azure CLI.",
      },
    };
    const option = options[provider];
    const command = document.getElementById("cloud-credential-command");
    if (command) {
      if (command.dataset.provider && command.dataset.provider !== provider) command.value = "";
      command.dataset.provider = provider;
      command.placeholder = option.placeholder;
    }
    document.getElementById("cloud-command-label").textContent = option.label;
    document.getElementById("cloud-cli-requirement").textContent = option.requirement;
    renderCloudProviderFields(provider);
    const status = document.getElementById("cloud-import-status");
    if (status) {
      status.className = "notice info cloud-import-status";
      status.textContent = "Paste the provider credential command, then import it.";
    }
    const preview = document.getElementById("cloud-preview");
    if (preview) preview.hidden = true;
    const kubeconfig = document.querySelector('[name="kubeconfig"]');
    if (kubeconfig) kubeconfig.value = "";
  }

  function renderCloudProviderFields(provider) {
    const fields = document.getElementById("cloud-provider-fields");
    if (!fields) return;
    if (provider === "eks") {
      fields.innerHTML = `
        <label>Cluster name<input id="cloud-cluster-name-input" class="field" placeholder="production"></label>
        <label>AWS region<input id="cloud-region-input" class="field mono" placeholder="us-east-1"></label>
        <label>AWS profile <span class="optional-label">Optional</span><input id="cloud-profile-input" class="field mono" placeholder="production"></label>
        <label>Authentication role ARN <span class="optional-label">Optional</span><input id="cloud-role-input" class="field mono" placeholder="arn:aws:iam::…:role/…"></label>`;
    } else if (provider === "gke") {
      fields.innerHTML = `
        <label>Cluster name<input id="cloud-cluster-name-input" class="field" placeholder="production"></label>
        <label>Location<input id="cloud-location-input" class="field mono" placeholder="us-central1"></label>
        <label>Google Cloud project<input id="cloud-project-input" class="field mono" placeholder="my-project"></label>
        <label>Google account <span class="optional-label">Optional</span><input id="cloud-account-input" class="field mono" type="email" placeholder="operator@example.com"></label>`;
    } else {
      fields.innerHTML = `
        <label>Cluster name<input id="cloud-cluster-name-input" class="field" placeholder="production"></label>
        <label>Resource group<input id="cloud-resource-group-input" class="field" placeholder="platform"></label>
        <label>Azure subscription <span class="optional-label">Optional</span><input id="cloud-subscription-input" class="field mono" placeholder="name or subscription ID"></label>
        <label class="choice full-choice"><input id="cloud-admin-input" type="checkbox"><span><span class="choice-title">Use cluster administrator credentials</span><span class="choice-copy">Prefer normal user credentials unless break-glass access is required.</span></span></label>`;
    }
    fields.querySelectorAll("input").forEach(input => {
      input.addEventListener("input", updateCloudCommandFromFields);
      input.addEventListener("change", updateCloudCommandFromFields);
    });
  }

  function updateCloudCommandFromFields() {
    const provider = document.getElementById("kube-platform")?.value;
    const cluster = cloudFieldValue("cloud-cluster-name-input");
    updateComputedConnectionName(cloudProviderName(provider), cluster, "cloudAutofilled");
    const parts = [];
    if (provider === "eks" && cluster) {
      parts.push("aws", "eks", "update-kubeconfig");
      addCommandOption(parts, "--region", cloudFieldValue("cloud-region-input"));
      addCommandOption(parts, "--name", cluster);
      addCommandOption(parts, "--profile", cloudFieldValue("cloud-profile-input"));
      addCommandOption(parts, "--role-arn", cloudFieldValue("cloud-role-input"));
    } else if (provider === "gke" && cluster) {
      parts.push("gcloud", "container", "clusters", "get-credentials", cluster);
      addCommandOption(parts, "--location", cloudFieldValue("cloud-location-input"));
      addCommandOption(parts, "--project", cloudFieldValue("cloud-project-input"));
      addCommandOption(parts, "--account", cloudFieldValue("cloud-account-input"));
    } else if (provider === "aks" && cluster && cloudFieldValue("cloud-resource-group-input")) {
      parts.push("az", "aks", "get-credentials");
      addCommandOption(parts, "--resource-group", cloudFieldValue("cloud-resource-group-input"));
      addCommandOption(parts, "--name", cluster);
      addCommandOption(parts, "--subscription", cloudFieldValue("cloud-subscription-input"));
      if (document.getElementById("cloud-admin-input")?.checked) parts.push("--admin");
    }
    const command = document.getElementById("cloud-credential-command");
    if (command) command.value = parts.map(commandShellQuote).join(" ");
    resetCloudImport(parts.length ? "Command ready. Import it to retrieve the cluster kubeconfig." : "Fill the required cluster fields or paste a credential command.");
  }

  function applyCloudCommandToFields() {
    const provider = document.getElementById("kube-platform")?.value;
    if (!["eks", "gke", "aks"].includes(provider)) return;
    const command = document.getElementById("cloud-credential-command")?.value.trim();
    if (!command) {
      resetCloudImport("Fill the required cluster fields or paste a credential command.");
      return;
    }
    try {
      const args = shellWords(command);
      if (provider === "eks") {
        requireCommandPrefix(args, ["aws", "eks", "update-kubeconfig"]);
        setCloudField("cloud-cluster-name-input", commandOption(args, "--name"));
        setCloudField("cloud-region-input", commandOption(args, "--region"));
        setCloudField("cloud-profile-input", commandOption(args, "--profile"));
        setCloudField("cloud-role-input", commandOption(args, "--role-arn"));
      } else if (provider === "gke") {
        requireCommandPrefix(args, ["gcloud", "container", "clusters", "get-credentials"]);
        setCloudField("cloud-cluster-name-input", args[4] && !args[4].startsWith("-") ? args[4] : "");
        setCloudField("cloud-location-input", commandOption(args, "--location", "--region", "--zone", "-z"));
        setCloudField("cloud-project-input", commandOption(args, "--project"));
        setCloudField("cloud-account-input", commandOption(args, "--account"));
      } else {
        requireCommandPrefix(args, ["az", "aks", "get-credentials"]);
        setCloudField("cloud-cluster-name-input", commandOption(args, "--name", "-n"));
        setCloudField("cloud-resource-group-input", commandOption(args, "--resource-group", "-g"));
        setCloudField("cloud-subscription-input", commandOption(args, "--subscription"));
        const admin = document.getElementById("cloud-admin-input");
        if (admin) admin.checked = args.includes("--admin") || args.includes("-a");
      }
      resetCloudImport("Fields filled from the command. Review them, then import the kubeconfig.");
    } catch (error) {
      const status = document.getElementById("cloud-import-status");
      status.className = "notice error cloud-import-status";
      status.textContent = error.message;
    }
  }

  function resetCloudImport(message) {
    const kubeconfig = document.querySelector('[name="kubeconfig"]');
    if (kubeconfig) kubeconfig.value = "";
    const preview = document.getElementById("cloud-preview");
    if (preview) preview.hidden = true;
    const status = document.getElementById("cloud-import-status");
    if (status) {
      status.className = "notice info cloud-import-status";
      status.textContent = message;
    }
  }

  function cloudFieldValue(id) {
    return document.getElementById(id)?.value.trim() || "";
  }

  function setCloudField(id, value) {
    const field = document.getElementById(id);
    if (field) field.value = value || "";
  }

  function addCommandOption(parts, option, value) {
    if (value) parts.push(option, value);
  }

  function requireCommandPrefix(args, prefix) {
    if (!prefix.every((part, index) => args[index]?.toLowerCase() === part)) {
      throw new Error(`Paste a ${prefix.join(" ")} command for this provider.`);
    }
  }

  function commandOption(args, ...names) {
    for (let index = 0; index < args.length; index += 1) {
      for (const name of names) {
        if (args[index] === name) return args[index + 1] || "";
        if (args[index].startsWith(`${name}=`)) return args[index].slice(name.length + 1);
      }
    }
    return "";
  }

  async function importCloudKubeconfig() {
    invalidateConnectionTest();
    const provider = document.getElementById("kube-platform")?.value;
    const command = document.getElementById("cloud-credential-command")?.value.trim();
    const button = document.getElementById("cloud-import-button");
    const status = document.getElementById("cloud-import-status");
    const preview = document.getElementById("cloud-preview");
    if (!command) {
      status.className = "notice error cloud-import-status";
      status.textContent = "Fill the cluster fields or paste a cloud credential command first.";
      return;
    }
    button.disabled = true;
    button.textContent = "Importing…";
    status.className = "notice info cloud-import-status";
    status.textContent = "Contacting the cloud provider and generating a temporary kubeconfig…";
    try {
      const response = await api("/api/v1/kubernetes/import-cloud", {
        method: "POST",
        body: JSON.stringify({ provider, command }),
      });
      document.getElementById("kube-source").value = "upload";
      document.querySelector('[name="kubeconfig"]').value = response.kubeconfig;
      document.querySelector('[name="context"]').value = "";
      const name = document.querySelector('[name="name"]');
      if (!name.value || name.dataset.cloudAutofilled === "true" || name.dataset.openshiftAutofilled === "true" || name.dataset.kubeconfigAutofilled === "true") {
        name.value = `${cloudProviderName(provider)} · ${response.name}`;
        name.dataset.cloudAutofilled = "true";
        delete name.dataset.openshiftAutofilled;
      }
      const policy = document.querySelector('[name="exec_policy"]');
      if (policy) policy.value = "allowlist";
      const allowlist = document.querySelector('[name="exec_allowlist"]');
      if (allowlist) allowlist.value = (response.exec_allowlist || []).join(", ");
      const environment = document.querySelector('[name="environment"]');
      if (environment && response.environment) {
        environment.value = Object.entries(response.environment).map(([key, value]) => `${key}=${value}`).join("\n");
      }
      document.getElementById("cloud-cluster").textContent = response.name;
      document.getElementById("cloud-auth").textContent = (response.exec_allowlist || []).join(", ") || "Embedded credentials";
      if (preview) preview.hidden = false;
      status.className = "notice info cloud-import-status";
      status.textContent = "Kubeconfig imported. Keep the cloud CLI session signed in so its credential helper can refresh tokens.";
    } catch (error) {
      if (preview) preview.hidden = true;
      status.className = "notice error cloud-import-status";
      status.textContent = error.message;
    } finally {
      button.disabled = false;
      button.textContent = "Import kubeconfig";
    }
  }

  function cloudProviderName(provider) {
    return { eks: "Amazon EKS", gke: "Google GKE", aks: "Azure AKS" }[provider] || "Kubernetes";
  }

  function updateOpenShiftLogin() {
    if (document.getElementById("kube-platform")?.value !== "openshift") return;
    const command = document.getElementById("oc-login-command")?.value || "";
    try {
      const parsed = parseOCLogin(command);
      if (!parsed) {
        updateOpenShiftManual(true);
        return;
      }
      document.getElementById("openshift-server-input").value = parsed.server;
      document.getElementById("openshift-auth-method").value = parsed.token ? "token" : "password";
      document.getElementById("openshift-token-input").value = parsed.token;
      document.getElementById("openshift-username-input").value = parsed.username;
      document.getElementById("openshift-password-input").value = parsed.password;
      document.getElementById("openshift-insecure-input").checked = parsed.insecure;
      updateOpenShiftManual(true);
    } catch (error) {
      const preview = document.getElementById("openshift-preview");
      const kubeconfig = document.querySelector('[name="kubeconfig"]');
      const status = document.getElementById("openshift-login-status");
      if (preview) preview.hidden = true;
      if (kubeconfig) kubeconfig.value = "";
      if (status) {
        status.className = "notice error openshift-login-status";
        status.textContent = error.message;
      }
    }
  }

  function updateOpenShiftManual(preserveCommand = false) {
    if (document.getElementById("kube-platform")?.value !== "openshift") return;
    const method = document.getElementById("openshift-auth-method")?.value || "token";
    const tokenField = document.getElementById("openshift-token-field");
    const usernameField = document.getElementById("openshift-username-field");
    const passwordField = document.getElementById("openshift-password-field");
    if (tokenField) tokenField.hidden = method !== "token";
    if (usernameField) usernameField.hidden = method !== "password";
    if (passwordField) passwordField.hidden = method !== "password";
    const login = {
      server: document.getElementById("openshift-server-input")?.value.trim() || "",
      token: method === "token" ? document.getElementById("openshift-token-input")?.value.trim() || "" : "",
      username: method === "password" ? document.getElementById("openshift-username-input")?.value.trim() || "" : "",
      password: method === "password" ? document.getElementById("openshift-password-input")?.value || "" : "",
      insecure: Boolean(document.getElementById("openshift-insecure-input")?.checked),
      certificateAuthority: "",
    };
    const status = document.getElementById("openshift-login-status");
    const preview = document.getElementById("openshift-preview");
    const kubeconfig = document.querySelector('[name="kubeconfig"]');
    if (!login.server || (method === "token" ? !login.token : !(login.username && login.password))) {
      if (preview) preview.hidden = true;
      if (kubeconfig) kubeconfig.value = "";
      status.className = "notice info openshift-login-status";
      status.textContent = "Enter the API server and authentication details, or paste an oc login command.";
      return;
    }
    let serverURL;
    try {
      serverURL = new URL(login.server);
      if (!["https:", "http:"].includes(serverURL.protocol)) throw new Error();
    } catch {
      if (preview) preview.hidden = true;
      if (kubeconfig) kubeconfig.value = "";
      status.className = "notice error openshift-login-status";
      status.textContent = "Enter a valid HTTP or HTTPS OpenShift API server URL.";
      return;
    }
    login.server = serverURL.toString().replace(/\/$/, "");
    document.getElementById("openshift-server-input").value = login.server;
    document.getElementById("kube-source").value = "upload";
    if (kubeconfig) kubeconfig.value = openShiftKubeconfig(login);
    document.querySelector('[name="context"]').value = "runwake-openshift";
    const name = document.querySelector('[name="name"]');
    if (name && (!name.value || name.dataset.openshiftAutofilled === "true" || name.dataset.cloudAutofilled === "true" || name.dataset.kubeconfigAutofilled === "true")) {
      name.value = openShiftConnectionName(login.server);
      name.dataset.openshiftAutofilled = "true";
      delete name.dataset.cloudAutofilled;
      delete name.dataset.kubeconfigAutofilled;
    }
    if (!preserveCommand) document.getElementById("oc-login-command").value = openShiftLoginCommand(login);
    document.getElementById("openshift-server").textContent = login.server;
    document.getElementById("openshift-auth").textContent = login.token ? "Bearer token" : `Username · ${login.username}`;
    if (preview) preview.hidden = false;
    const lifetime = openShiftCredentialMessage(login);
    status.className = `notice ${lifetime.kind} openshift-login-status`;
    status.textContent = lifetime.message;
  }

  function openShiftLoginCommand(login) {
    const parts = ["oc", "login", "--server", login.server];
    if (login.token) parts.push("--token", login.token);
    else parts.push("--username", login.username, "--password", login.password);
    if (login.insecure) parts.push("--insecure-skip-tls-verify=true");
    return parts.map(commandShellQuote).join(" ");
  }

  function parseOCLogin(command) {
    const value = String(command || "").trim();
    if (!value) return null;
    const args = shellWords(value);
    const loginIndex = args.findIndex((item, index) => item === "login" && index > 0 && /(^|[/\\])oc(?:\.exe)?$/i.test(args[index - 1]));
    if (loginIndex < 0) throw new Error("Paste a complete oc login command.");
    const result = { server: "", token: "", username: "", password: "", insecure: false, certificateAuthority: "" };
    const options = {
      "--server": "server",
      "-s": "server",
      "--token": "token",
      "-u": "username",
      "--username": "username",
      "-p": "password",
      "--password": "password",
      "--certificate-authority": "certificateAuthority",
      "--ca": "certificateAuthority",
    };
    for (let index = loginIndex + 1; index < args.length; index += 1) {
      const argument = args[index];
      if (/^https?:\/\//i.test(argument) && !result.server) {
        result.server = argument;
        continue;
      }
      const equals = argument.match(/^(--[a-z-]+)=(.*)$/i);
      const option = equals ? equals[1] : argument;
      const key = options[option];
      if (key) {
        const optionValue = equals ? equals[2] : args[++index];
        if (!optionValue) throw new Error(`${option} needs a value.`);
        result[key] = optionValue;
        continue;
      }
      if (option === "--insecure-skip-tls-verify" || option === "--insecure-skip-tls-verify=true") {
        result.insecure = !equals || equals[2] !== "false";
      }
    }
    if (!result.server) throw new Error("The oc login command does not include an OpenShift server.");
    let serverURL;
    try {
      serverURL = new URL(result.server);
    } catch {
      throw new Error("The OpenShift server URL is not valid.");
    }
    if (!["https:", "http:"].includes(serverURL.protocol)) throw new Error("The OpenShift server must use HTTP or HTTPS.");
    result.server = serverURL.toString().replace(/\/$/, "");
    if (!result.token && !(result.username && result.password)) {
      throw new Error("The command must include a token or both username and password.");
    }
    return result;
  }

  function shellWords(command) {
    const words = [];
    let current = "";
    let quote = "";
    let escaped = false;
    for (const character of command.replace(/\\\r?\n/g, " ")) {
      if (escaped) {
        current += character;
        escaped = false;
      } else if (character === "\\" && quote !== "'") {
        escaped = true;
      } else if (quote) {
        if (character === quote) quote = "";
        else current += character;
      } else if (character === "'" || character === '"') {
        quote = character;
      } else if (/\s/.test(character)) {
        if (current) {
          words.push(current);
          current = "";
        }
      } else {
        current += character;
      }
    }
    if (escaped || quote) throw new Error("The command has an unfinished quote or escape.");
    if (current) words.push(current);
    return words;
  }

  function commandShellQuote(value) {
    const text = String(value);
    if (/^[A-Za-z0-9_./:@~+=,-]+$/.test(text)) return text;
    return `'${text.replaceAll("'", `'\\''`)}'`;
  }

  function openShiftKubeconfig(login) {
    const clusterTLS = login.insecure
      ? "    insecure-skip-tls-verify: true"
      : login.certificateAuthority
        ? `    certificate-authority: ${JSON.stringify(login.certificateAuthority)}`
        : "";
    const credentials = login.token
      ? `    token: ${JSON.stringify(login.token)}`
      : `    username: ${JSON.stringify(login.username)}\n    password: ${JSON.stringify(login.password)}`;
    return `apiVersion: v1
kind: Config
clusters:
- name: runwake-openshift
  cluster:
    server: ${JSON.stringify(login.server)}
${clusterTLS}
users:
- name: runwake-openshift
  user:
${credentials}
contexts:
- name: runwake-openshift
  context:
    cluster: runwake-openshift
    user: runwake-openshift
current-context: runwake-openshift
`;
  }

  function openShiftConnectionName(server) {
    try {
      return `OpenShift · ${new URL(server).hostname}`;
    } catch {
      return "OpenShift cluster";
    }
  }

  function openShiftCredentialMessage(login) {
    if (!login.token) {
      return { kind: "info", message: "Username and password detected." };
    }
    const expiry = jwtExpiry(login.token);
    if (!expiry) {
      return { kind: "warning", message: "Token detected. Its expiry cannot be verified and it may be short-lived; this connection will stop working when the token expires." };
    }
    const remaining = expiry.getTime() - Date.now();
    if (remaining <= 0) {
      return { kind: "error", message: `This token appears to have expired ${formatTime(expiry.toISOString(), true)}.` };
    }
    const shortLived = remaining < 24 * 60 * 60 * 1000;
    return {
      kind: shortLived ? "warning" : "info",
      message: `Token expiry detected: ${formatTime(expiry.toISOString(), true)}${shortLived ? ". This is a short-lived token." : "."}`,
    };
  }

  function jwtExpiry(token) {
    const pieces = String(token).split(".");
    if (pieces.length !== 3) return null;
    try {
      const base64 = pieces[1].replaceAll("-", "+").replaceAll("_", "/");
      const payload = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")));
      if (!Number.isFinite(payload.exp)) return null;
      return new Date(payload.exp * 1000);
    } catch {
      return null;
    }
  }
  function updateNamespaceField() {
    const field = document.getElementById("namespace-field");
    if (field) field.hidden = document.getElementById("namespace-mode")?.value !== "selected";
  }
  async function readKubeconfigFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const textarea = document.querySelector('[name="kubeconfig"]');
    if (textarea) {
      textarea.value = await file.text();
      inferKubeconfigMetadata();
    }
  }

  function inferKubeconfigMetadata() {
    if (document.getElementById("kube-platform")?.value !== "kubernetes") return;
    const content = document.querySelector('[name="kubeconfig"]')?.value || "";
    const match = content.match(/^\s*current-context\s*:\s*["']?([^"'\r\n]+)["']?\s*$/m);
    if (!match) return;
    const currentContext = match[1].trim();
    const context = document.querySelector('[name="context"]');
    if (context && (!context.value || context.dataset.computed === "true")) {
      context.value = currentContext;
      context.dataset.computed = "true";
    }
    const friendly = currentContext.split(/[/:]/).filter(Boolean).at(-1) || currentContext;
    updateComputedConnectionName("Kubernetes", friendly, "kubeconfigAutofilled");
  }

  function updateComputedConnectionName(provider, target, marker) {
    if (!target) return;
    const name = document.querySelector('[name="name"]');
    if (!name) return;
    const autoMarkers = ["openshiftAutofilled", "cloudAutofilled", "kubeconfigAutofilled", "dockerAutofilled"];
    const wasComputed = autoMarkers.some(key => name.dataset[key] === "true");
    if (!name.value || wasComputed) {
      name.value = `${provider} · ${target}`;
      for (const key of autoMarkers) delete name.dataset[key];
      name.dataset[marker] = "true";
    }
  }

  function updateDockerConnectionName() {
    const endpoint = document.querySelector('[name="endpoint"]')?.value.trim();
    if (!endpoint) return;
    let target = "Local";
    if (document.getElementById("docker-transport")?.value === "ssh") {
      const profileID = document.getElementById("ssh-profile-select")?.value;
      target = state.sshProfiles.find(item => item.id === profileID)?.host || "SSH host";
    } else if (!endpoint.startsWith("unix://") && !endpoint.startsWith("npipe://")) {
      try {
        target = new URL(endpoint.replace(/^tcp:/, "http:")).hostname || "Docker";
      } catch {
        target = endpoint;
      }
    }
    updateComputedConnectionName("Docker", target, "dockerAutofilled");
  }

  function invalidateConnectionTest() {
    const form = document.getElementById("connection-form");
    if (!form || form.dataset.testPassed === "not-required") return;
    form.dataset.testPassed = "false";
    const add = modalRoot.querySelector('[data-action="submit-connection"]');
    if (add) add.disabled = true;
    const gate = document.getElementById("add-connection-gate");
    if (gate) {
      const agentSSH = form.querySelector('[name="kind"]')?.value === "agent";
      gate.classList.add("locked");
      gate.tabIndex = 0;
      gate.dataset.tooltip = agentSSH ? "Test the SSH target successfully before installing." : "Test the connection successfully before adding it.";
    }
    updateConnectionTestState("idle", "Ready to test");
  }

  function updateConnectionTestState(stateName, message) {
    const status = document.getElementById("connection-test-state");
    if (!status) return;
    status.className = `connection-test-state ${stateName}`;
    status.querySelector("strong").textContent = message;
  }

  function cloudKubeconfigReady(kind, data) {
    const platform = document.getElementById("kube-platform")?.value;
    if (kind !== "kubernetes" || !["eks", "gke", "aks"].includes(platform) || String(data.get("kubeconfig") || "").trim()) return true;
    const status = document.getElementById("cloud-import-status");
    status.className = "notice error cloud-import-status";
    status.textContent = "Import the cloud kubeconfig before testing the connection.";
    return false;
  }

  function directConnectionPayload(data, skipTest) {
    const kind = String(data.get("kind"));
    const payload = { name: String(data.get("name") || "").trim(), kind, skip_test: skipTest };
    const useSSH = String(data.get("transport")) === "ssh";
    if (kind === "kubernetes") {
      payload.kubernetes = {
        kubeconfig_source: String(data.get("kubeconfig_source") || "path"),
        kubeconfig_path: String(data.get("kubeconfig_path") || "").trim(),
        kubeconfig: String(data.get("kubeconfig") || ""),
        context: String(data.get("context") || "").trim(),
        kubectl_path: String(data.get("kubectl_path") || "").trim(),
        namespace_mode: String(data.get("namespace_mode") || "all"),
        namespaces: listFrom(data.get("namespaces")),
        exec_policy: String(data.get("exec_policy") || "allowlist"),
        exec_allowlist: listFrom(data.get("exec_allowlist")),
        environment: environmentFrom(data.get("environment")),
      };
    } else {
      payload.access_mode = String(data.get("access_mode") || "read_only");
      let endpoint = String(data.get("endpoint") || "").trim();
      if (useSSH && endpoint.startsWith("/")) endpoint = `unix://${endpoint}`;
      payload.docker = {
        endpoint,
        tls_server_name: String(data.get("tls_server_name") || "").trim(),
        tls_ca: String(data.get("tls_ca") || ""),
        tls_cert: String(data.get("tls_cert") || ""),
        tls_key: String(data.get("tls_key") || ""),
      };
    }
    if (useSSH) payload.ssh_profile_id = selectedSSHProfileID(data);
    if (String(data.get("http_proxy_mode") || "none") === "http") {
      payload.http_proxy = {
        url: String(data.get("http_proxy_url") || "").trim(),
        no_proxy: listFrom(data.get("http_proxy_no_proxy")),
      };
    }
    return payload;
  }

  function selectedSSHProfileID(data) {
    const id = String(data.get("ssh_profile_id") || "").trim();
    if (!id || id === "__new__") throw new Error("Save and select an SSH profile first.");
    return id;
  }

  async function testDraftConnection() {
    const form = document.getElementById("connection-form");
    if (!form?.reportValidity()) return;
    const data = new FormData(form);
    const kind = String(data.get("kind"));
    if (kind === "agent" || !cloudKubeconfigReady(kind, data)) return;
    let payload;
    try {
      payload = directConnectionPayload(data, false);
    } catch (error) {
      updateConnectionTestState("bad", error.message);
      return;
    }
    const test = modalRoot.querySelector('[data-action="test-draft-connection"]');
    const add = modalRoot.querySelector('[data-action="submit-connection"]');
    test.disabled = true;
    test.textContent = "Testing…";
    add.disabled = true;
    updateConnectionTestState("testing", "Testing connection…");
    try {
      const response = await api("/api/v1/connections/test", { method: "POST", body: JSON.stringify(payload) });
      form.dataset.testPassed = "true";
      const detail = response.details?.server_version ? ` · ${response.details.server_version}` : "";
      updateConnectionTestState("good", `${response.message || "Connection successful"}${detail}`);
      const gate = document.getElementById("add-connection-gate");
      gate.classList.remove("locked");
      gate.removeAttribute("data-tooltip");
      gate.removeAttribute("tabindex");
      add.disabled = false;
    } catch (error) {
      form.dataset.testPassed = "false";
      updateConnectionTestState("bad", error.message);
    } finally {
      test.disabled = false;
      test.textContent = "Test";
    }
  }

  async function testAgentSSH() {
    const form = document.getElementById("connection-form");
    if (!form?.reportValidity()) return;
    const data = new FormData(form);
    if (String(data.get("setup_method")) !== "ssh") return;
    const test = modalRoot.querySelector('[data-action="test-agent-ssh"]');
    const install = modalRoot.querySelector('[data-action="submit-connection"]');
    let profileID;
    try {
      profileID = selectedSSHProfileID(data);
    } catch (error) {
      updateConnectionTestState("bad", error.message);
      return;
    }
    const payload = {
      ssh_profile_id: profileID,
      kind: String(data.get("agent_kind") || "kubernetes"),
      remote_kubeconfig_path: String(data.get("remote_kubeconfig_path") || "").trim(),
      remote_kubectl_path: String(data.get("remote_kubectl_path") || "").trim(),
      docker_socket_path: String(data.get("docker_socket_path") || "").trim(),
    };
    test.disabled = true;
    test.textContent = "Testing…";
    install.disabled = true;
    updateConnectionTestState("testing", "Testing SSH target…");
    try {
      const response = await api("/api/v1/ssh/test", { method: "POST", body: JSON.stringify(payload) });
      form.dataset.testPassed = "true";
      const detail = response.details?.server_version ? ` · ${response.details.server_version}` : "";
      updateConnectionTestState("good", `${response.message || "SSH target is ready"}${detail}`);
      const gate = document.getElementById("add-connection-gate");
      gate.classList.remove("locked");
      gate.removeAttribute("data-tooltip");
      gate.removeAttribute("tabindex");
      install.disabled = false;
    } catch (error) {
      form.dataset.testPassed = "false";
      updateConnectionTestState("bad", error.message);
    } finally {
      test.disabled = false;
      test.textContent = "Test";
    }
  }

  async function submitConnection() {
    const form = document.getElementById("connection-form");
    if (!form?.reportValidity()) return;
    const data = new FormData(form);
    const kind = String(data.get("kind"));
    if (kind === "agent") {
      const mode = String(data.get("mode") || "persistent");
      const agentKind = String(data.get("agent_kind") || "kubernetes");
      const setupMethod = String(data.get("setup_method") || "instructions");
      if (setupMethod === "ssh" && form.dataset.testPassed !== "true") return;
      const payload = {
        name: String(data.get("name") || "").trim(),
        kind: agentKind,
        mode,
        server_url: String(data.get("server_url") || "").trim(),
        image: String(data.get("image") || "").trim(),
        namespace: String(data.get("agent_namespace") || "runwake-system").trim(),
        namespaces: agentKind === "kubernetes" && String(data.get("namespace_mode")) === "selected" ? listFrom(data.get("namespaces")) : [],
        ttl_seconds: mode === "temporary" ? Math.max(60, Number(data.get("ttl_minutes") || 30) * 60) : 0,
      };
      if (setupMethod === "ssh") {
        payload.ssh_profile_id = selectedSSHProfileID(data);
        payload.remote_kubeconfig_path = String(data.get("remote_kubeconfig_path") || "").trim();
        payload.remote_kubectl_path = String(data.get("remote_kubectl_path") || "").trim();
        payload.docker_socket_path = String(data.get("docker_socket_path") || "").trim();
      }
      const button = modalRoot.querySelector('[data-action="submit-connection"]');
      button.disabled = true;
      button.textContent = setupMethod === "ssh" ? "Installing…" : "Generating…";
      try {
        const response = await api("/api/v1/agents/enroll", { method: "POST", body: JSON.stringify(payload) });
        if (response.installed) {
          closeModal();
          toast("Agent installed over SSH");
          await renderConnections();
        } else {
          showAgentSetup(response, payload);
        }
      } catch (error) {
        toast(error.message, "error");
        button.disabled = false;
        button.textContent = setupMethod === "ssh" ? "Install" : "Create setup";
      }
      return;
    }
    if (form.dataset.testPassed !== "true") return;
    const payload = directConnectionPayload(data, true);
    const button = modalRoot.querySelector('[data-action="submit-connection"]');
    button.disabled = true;
    button.textContent = "Adding…";
    try {
      await api("/api/v1/connections", { method: "POST", body: JSON.stringify(payload) });
      closeModal();
      toast("Connection added");
      await renderConnections();
    } catch (error) {
      toast(error.message, "error");
      button.disabled = false;
      button.textContent = "Add";
    }
  }
  function showAgentModal(connection) {
    const settings = state.settings || {};
    showModal(`
      <div class="modal-header"><div><h2 class="modal-title">Deploy remote agent</h2></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div>
      <div class="modal-body"><form id="agent-form">
        <div class="form-grid">
          <label>Connection name<input class="field" name="name" value="${html(connection.name)} agent" required></label>
          <label>Run mode<select id="agent-mode" name="mode"><option value="persistent">Persistent</option><option value="temporary">Temporary</option></select></label>
          <label class="full">Runwake server URL<input class="field mono" name="server_url" type="url" value="${html(settings.public_url || "")}" placeholder="https://runwake.example.com" required><span class="hint">Must be reachable from this cluster.</span></label>
          <label class="full">Agent image<input class="field mono" name="image" value="${html(settings.default_agent_image || "")}" placeholder="registry.example.com/runwake-agent:0.1.0" required></label>
          <label>Agent namespace<input class="field mono" name="namespace" value="runwake-system" required></label>
          <label>Workload namespace scope<select id="agent-namespace-mode" name="namespace_mode"><option value="all">All permitted namespaces</option><option value="selected">Selected namespaces</option></select></label>
          <label id="agent-namespaces-field" class="full" hidden>Namespaces<input class="field" name="namespaces" placeholder="payments, platform"></label>
          <label id="agent-ttl-field" hidden>Lifetime in minutes<input class="field" name="ttl_minutes" type="number" min="1" value="30"></label>
        </div>
        <div class="form-section"><label class="choice full-choice"><input type="checkbox" name="manual"><span><span class="choice-title">Generate manifest only</span><span class="choice-copy">Return YAML without applying it.</span></span></label></div>
        <div class="notice mt-16">The generated role can read Pods, Pod logs, Events, Deployments, StatefulSets, DaemonSets, Jobs, and Pod metrics when metrics.k8s.io is installed. It cannot read Secrets or modify application resources.</div>
      </form></div>
      <div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="button" class="btn primary" data-action="submit-agent" data-id="${html(connection.id)}">Deploy agent</button></div>`, "wide");
    document.getElementById("agent-mode").addEventListener("change", updateAgentTTL);
    document.getElementById("agent-namespace-mode").addEventListener("change", updateAgentNamespaceField);
    updateAgentTTL();
    updateAgentNamespaceField();
  }

  function updateAgentTTL() {
    const field = document.getElementById("agent-ttl-field");
    if (field) field.hidden = document.getElementById("agent-mode")?.value !== "temporary";
  }
  function updateAgentNamespaceField() {
    const field = document.getElementById("agent-namespaces-field");
    if (field) field.hidden = document.getElementById("agent-namespace-mode")?.value !== "selected";
  }

  async function submitAgent(connectionID) {
    const form = document.getElementById("agent-form");
    if (!form?.reportValidity()) return;
    const data = new FormData(form);
    const mode = String(data.get("mode"));
    const payload = {
      name: String(data.get("name") || "").trim(),
      mode,
      server_url: String(data.get("server_url") || "").trim(),
      image: String(data.get("image") || "").trim(),
      namespace: String(data.get("namespace") || "runwake-system").trim(),
      namespaces: String(data.get("namespace_mode")) === "selected" ? listFrom(data.get("namespaces")) : [],
      ttl_seconds: mode === "temporary" ? Math.max(60, Number(data.get("ttl_minutes") || 30) * 60) : 0,
      manual: data.has("manual"),
    };
    const button = modalRoot.querySelector('[data-action="submit-agent"]');
    button.disabled = true;
    button.textContent = payload.manual ? "Generating…" : "Deploying…";
    try {
      const response = await api(`/api/v1/connections/${encodeURIComponent(connectionID)}/agent`, { method: "POST", body: JSON.stringify(payload) });
      if (response.manifest) {
        showKubernetesAgentSetup(response.manifest, response.teardown_manifest || "");
      } else {
        closeModal();
        toast("Agent resources applied");
        await renderConnections();
      }
    } catch (error) {
      toast(error.message, "error");
      button.disabled = false;
      button.textContent = "Deploy agent";
    }
  }

  function showKubernetesAgentSetup(installManifest, teardownManifest) {
    showModal(`<div class="modal-header"><div><h2 class="modal-title">Kubernetes agent setup</h2><p class="modal-copy">The credential is embedded in the Secret and is shown only in this response. Store the removal manifest with your operational notes.</p></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div>
      <div class="modal-body">
        <div class="code-section"><div class="section-head"><h3 class="section-title">Install</h3><button type="button" class="btn small" data-action="copy-code" data-target="agent-install-manifest">Copy</button></div><pre id="agent-install-manifest" class="code-block"></pre></div>
        ${teardownManifest ? `<div class="code-section"><div class="section-head"><h3 class="section-title">Remove</h3><button type="button" class="btn small" data-action="copy-code" data-target="agent-remove-manifest">Copy</button></div><pre id="agent-remove-manifest" class="code-block"></pre></div>` : ""}
      </div>
      <div class="modal-footer"><button type="button" class="btn primary" data-action="finish-agent-setup">Done</button></div>`, "wide");
    document.getElementById("agent-install-manifest").textContent = installManifest;
    if (teardownManifest) document.getElementById("agent-remove-manifest").textContent = teardownManifest;
  }

  function shellQuote(value) {
    return `'${String(value).replaceAll("'", `'"'"'`)}'`;
  }

  function showAgentSetup(response, request) {
    if (request.kind === "kubernetes") {
      showKubernetesAgentSetup(response.apply_manifest || "", response.teardown_manifest || "");
      return;
    }
    const environment = response.environment || {};
    const containerName = `runwake-agent-${String(response.connection?.id || "remote").slice(-8)}`;
    const flags = response.mode === "temporary" ? `--rm --name ${containerName}` : `-d --restart unless-stopped --name ${containerName}`;
    const continuation = " \\\n  ";
    const envFlags = Object.entries(environment).map(([key, value]) => `-e ${key}=${shellQuote(value)}`).join(continuation);
    const command = [
      `docker run ${flags}`,
      "--read-only --cap-drop ALL --security-opt no-new-privileges",
      `--group-add "$(stat -c '%g' /var/run/docker.sock)"`,
      "-v /var/run/docker.sock:/var/run/docker.sock",
      envFlags,
      shellQuote(request.image),
    ].filter(Boolean).join(continuation);
    const removeCommand = response.mode === "temporary" ? `docker stop ${containerName}` : `docker rm -f ${containerName}`;
    const envText = Object.entries(environment).map(([key, value]) => `${key}=${value}`).join("\n");
    showModal(`<div class="modal-header"><div><h2 class="modal-title">Docker agent setup</h2><p class="modal-copy">Run this on the Docker host. The token is shown once. Docker socket access is highly privileged; use a dedicated host or socket proxy when the trust boundary requires it.</p></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div>
      <div class="modal-body">
        <div class="code-section"><div class="section-head"><h3 class="section-title">Start</h3><button type="button" class="btn small" data-action="copy-code" data-target="docker-agent-command">Copy</button></div><pre id="docker-agent-command" class="code-block"></pre></div>
        <div class="code-section"><div class="section-head"><h3 class="section-title">Remove</h3><button type="button" class="btn small" data-action="copy-code" data-target="docker-agent-remove">Copy</button></div><pre id="docker-agent-remove" class="code-block"></pre></div>
        <details class="disclosure"><summary>Environment variables</summary><pre id="docker-agent-environment" class="code-block"></pre></details>
        <div class="notice mt-16">The command maps the Docker socket group into the non-root agent container on Linux. Adjust the group mapping for hosts that expose the socket differently.</div>
      </div>
      <div class="modal-footer"><button type="button" class="btn primary" data-action="finish-agent-setup">Done</button></div>`, "wide");
    document.getElementById("docker-agent-command").textContent = command;
    document.getElementById("docker-agent-remove").textContent = removeCommand;
    document.getElementById("docker-agent-environment").textContent = envText;
  }
  let modalReturnFocus = null;
  let modalTitleSequence = 0;
  const MODAL_FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function currentInvestigationScope() {
    const route = routeInfo();
    if (route.path === "/activity" && state.stream?.request) return { ...state.stream.request, route: location.hash };
    return { route: location.hash, filters: { ...state.filters }, name: state.filters.search || "Runwake investigation" };
  }

  function startInvestigation(name, scope = currentInvestigationScope()) {
    if (!investigationsAvailable()) return null;
    const session = personal.createSession(state.personal, scope, name || scope.name || "Investigation");
    savePersonalState(`${session.name} started`);
    return session;
  }

  function showNewInvestigationModal() {
    if (!investigationsAvailable()) return;
    const suggested = state.stream?.request?.name ? `${state.stream.request.name} investigation` : "New investigation";
    showModal(`<div class="modal-header"><div><h2 class="modal-title">Start investigation</h2><p class="modal-copy">Pinned evidence stays in this browser until you export or delete it.</p></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><label>Name<input id="new-investigation-name" class="field" value="${html(suggested)}" maxlength="160" autofocus></label></div><div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="button" class="btn primary" data-action="confirm-new-investigation">Start</button></div>`);
  }

  function pinEvidence(kind, payload) {
    if (!investigationsAvailable()) return null;
    if (!activeInvestigation()) startInvestigation(payload?.workload ? `${payload.workload} investigation` : "Investigation");
    const evidence = personal.addEvidence(state.personal, kind, payload);
    savePersonalState(`${kind === "metric" ? "Metric sample" : "Record"} pinned`);
    return evidence;
  }

  function pinSelectedRecord() {
    if (!investigationsAvailable()) return;
    const selected = selectedLogRecord();
    if (!selected) return toast("Select a record first.", "error");
    const record = selected.record;
    pinEvidence(isRuntimeEventRecord(record) ? "event" : "log", {
      timestamp: record.timestamp,
      type: record.type,
      level: record.level,
      message: record.message,
      source: record.source,
      workload: record.workload || state.stream?.request?.name,
      pod: record.pod,
      container: record.container,
      fields: record.fields,
    });
  }

  function pinLatestMetric() {
    if (!investigationsAvailable()) return;
    const sample = state.metricStream?.samples?.at(-1);
    if (!sample) return toast("No metric sample is available yet.", "error");
    pinEvidence("metric", sample);
  }

  function exportInvestigation(sessionID) {
    if (!investigationsAvailable()) return;
    const session = state.personal.sessions.find(item => item.id === sessionID);
    if (!session) return toast("Investigation not found.", "error");
    const preview = personal.exportBundle(session, []);
    const count = Object.values(preview.counts).reduce((total, value) => total + value, 0);
    showModal(`<div class="modal-header"><div><h2 class="modal-title">Export evidence</h2><p class="modal-copy">Review the automatic redaction result before saving this bundle.</p></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><div class="redaction-summary"><strong>${count} redaction${count === 1 ? "" : "s"} applied</strong><span>${Object.entries(preview.counts).map(([name, value]) => `${html(name)} ${value}`).join(" · ") || "No credential-shaped values detected"}</span></div><label>Additional redaction patterns<textarea id="export-redaction-patterns" class="field mono" rows="5" placeholder="One regular expression per line"></textarea><span class="hint">Patterns are applied case-insensitively to the exported copy only.</span></label><details class="export-preview"><summary>Preview metadata</summary><pre>${html(JSON.stringify({ name: preview.value.investigation.name, evidence: preview.value.investigation.evidence.length, createdAt: preview.value.investigation.createdAt }, null, 2))}</pre></details></div><div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="button" class="btn primary" data-action="confirm-export-investigation" data-id="${html(session.id)}">Save JSON</button></div>`, "wide");
  }

  function confirmExportInvestigation(sessionID) {
    if (!investigationsAvailable()) return;
    const session = state.personal.sessions.find(item => item.id === sessionID);
    if (!session) return;
    const patterns = String(document.getElementById("export-redaction-patterns")?.value || "").split("\n").map(value => value.trim()).filter(Boolean);
    try {
      const exported = personal.exportBundle(session, patterns);
      const filename = `runwake-${session.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "investigation"}.json`;
      personal.downloadJSON(filename, exported.value);
      closeModal();
      toast(`Evidence exported · ${Object.values(exported.counts).reduce((sum, value) => sum + value, 0)} redactions`);
    } catch (error) {
      toast(`Export failed: ${error.message}`, "error");
    }
  }

  function showSavedViewsModal() {
    const views = state.personal.views || [];
    showModal(`<div class="modal-header"><div><h2 class="modal-title">Saved views</h2><p class="modal-copy">Filters and scope only; log content is never included.</p></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><div class="saved-view-list">${views.length ? views.map(view => `<div><span><strong>${html(view.name)}</strong><small>${html(view.kind)} · ${html(relativeTime(view.updatedAt))}</small></span><button type="button" class="btn ghost small" data-action="apply-saved-view" data-id="${html(view.id)}">Open</button><button type="button" class="btn ghost small" data-action="rename-saved-view" data-id="${html(view.id)}">Rename</button><button type="button" class="btn ghost small danger" data-action="delete-saved-view" data-id="${html(view.id)}">Delete</button></div>`).join("") : `<div class="investigation-empty">No saved views yet.</div>`}</div></div>${views.length ? `<div class="modal-footer"><button type="button" class="btn danger" data-action="reset-saved-views">Delete all saved views</button></div>` : ""}`);
  }

  function showSaveWorkloadViewModal() {
    showModal(`<div class="modal-header"><div><h2 class="modal-title">Save workload view</h2><p class="modal-copy">Stores the current search and filters in this browser.</p></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><label>Name<input id="saved-view-name" class="field" value="${html(state.filters.search || "Workload view")}" maxlength="120" autofocus></label></div><div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="button" class="btn primary" data-action="confirm-save-workload-view">Save</button></div>`);
  }

  function saveCurrentWorkloadView() {
    const name = document.getElementById("saved-view-name")?.value.trim();
    if (!name) return toast("Enter a view name.", "error");
    personal.saveView(state.personal, "workloads", name, { filters: { search: state.filters.search, connection: filterValues(state.filters.connection), namespace: filterValues(state.filters.namespace), status: state.filters.status }, browseMode: state.workloadBrowseMode });
    savePersonalState(`${name} saved`);
    closeModal();
    if (state.route?.path === "/workloads") drawWorkloads();
  }

  function showSaveActivityViewModal() {
    const name = state.stream?.request?.targets?.length > 1 ? `${state.stream.request.targets.length} workload logs` : `${state.stream?.request?.name || "Activity"} logs`;
    showModal(`<div class="modal-header"><div><h2 class="modal-title">Save activity view</h2><p class="modal-copy">Stores scope, filters, and formatter preferences. Buffered log content is excluded.</p></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><label>Name<input id="saved-view-name" class="field" value="${html(name)}" maxlength="120" autofocus></label></div><div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="button" class="btn primary" data-action="confirm-save-activity-view">Save</button></div>`);
  }

  function saveCurrentActivityView() {
    const name = document.getElementById("saved-view-name")?.value.trim();
    if (!name || !state.stream) return toast("Enter a view name.", "error");
    const filter = currentLogFilter();
    const profile = state.stream.profile;
    personal.saveView(state.personal, "activity", name, { route: location.hash.replace(/^#/, ""), filter: { needle: filter.needle, mode: filter.mode, level: filter.level, source: filter.source, httpPath: filter.httpPath, httpMethod: filter.httpMethod, httpStatus: filter.httpStatus, before: filter.before, after: filter.after }, formatter: { mode: profile.mode, pattern: profile.pattern, template: profile.template } });
    savePersonalState(`${name} saved`);
    closeModal();
  }

  function applyPendingActivityView() {
    const view = state.pendingActivityView;
    if (!view || !state.stream) return;
    state.pendingActivityView = null;
    const values = { "stream-search": view.state?.filter?.needle, "log-find-mode": view.state?.filter?.mode, "log-level-filter": view.state?.filter?.level, "log-source-filter": view.state?.filter?.source, "log-http-path-filter": view.state?.filter?.httpPath, "log-http-method-filter": view.state?.filter?.httpMethod, "log-http-status-filter": view.state?.filter?.httpStatus, "log-context-before": view.state?.filter?.before, "log-context-after": view.state?.filter?.after };
    for (const [id, value] of Object.entries(values)) {
      const input = document.getElementById(id);
      if (!input || value === undefined) continue;
      if (input.options && ![...input.options].some(option => option.value === String(value))) {
        if (id === "log-source-filter") state.stream.pendingSourceFilter = String(value);
        continue;
      }
      input.value = String(value ?? "");
    }
    Object.assign(state.stream.profile, view.state?.formatter || {});
    scheduleActivityRender(true);
  }

  function applySavedView(viewID) {
    const view = state.personal.views.find(item => item.id === viewID);
    if (!view) return toast("Saved view not found.", "error");
    if (view.kind === "workloads") {
      state.workloadUpdatesScope = "";
      state.filters = { search: String(view.state?.filters?.search || ""), connection: filterValues(view.state?.filters?.connection), namespace: filterValues(view.state?.filters?.namespace), status: String(view.state?.filters?.status || "") };
      state.workloadBrowseMode = view.state?.browseMode || "auto";
      closeModal();
      if (state.route?.path === "/workloads") {
        syncWorkloadFilterControls();
        updateWorkloadView(true);
      } else navigate("/workloads");
    } else if (view.kind === "activity" && view.state?.route) {
      state.pendingActivityView = view;
      closeModal();
      navigate(view.state.route);
    }
  }

  function showRenameSavedViewModal(viewID) {
    const view = state.personal.views.find(item => item.id === viewID);
    if (!view) return;
    showModal(`<div class="modal-header"><div><h2 class="modal-title">Rename saved view</h2></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><label>Name<input id="saved-view-name" class="field" value="${html(view.name)}" maxlength="120" autofocus></label></div><div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="button" class="btn primary" data-action="confirm-rename-saved-view" data-id="${html(view.id)}">Rename</button></div>`);
  }

  function deleteSavedView(viewID) {
    personal.removeView(state.personal, viewID);
    savePersonalState("Saved view deleted");
    showSavedViewsModal();
  }

  function openSelectedLogs() {
    const selectedItems = selectedWorkloadItems();
    if (!selectedItems.length) return toast("Select at least one workload.", "error");
    if (selectedItems.length > WORKLOAD_SELECTION_LIMIT) return toast(WORKLOAD_BULK_ACTION_LIMIT_MESSAGE, "error");
    const targets = selectedItems.map(item => ({ connection_id: item.connection_id, kind: item.kind, namespace: item.namespace || "", name: item.name }));
    navigate(`/activity?${activityQuery(targets.length === 1 ? targets[0] : { targets })}`);
  }

  function showHandoffModal() {
    const context = currentHandoffContext();
    showModal(`<div class="modal-header"><div><h2 class="modal-title">Observability handoffs</h2><p class="modal-copy">Open the current scope in tools that already store and query telemetry.</p></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><div class="handoff-list">${state.personal.handoffs.map(item => `<label><span><strong>${html(item.name)}</strong><small>Use placeholders such as {namespace}, {workload}, {trace_id}, {start}, and {end}.</small></span><input class="field mono" data-handoff-template="${html(item.id)}" value="${html(item.template)}" placeholder="https://example.com/explore?workload={workload}"><output data-handoff-error="${html(item.id)}"></output></label>`).join("")}</div><div class="handoff-context"><strong>Current context</strong><code>${html(JSON.stringify(context))}</code></div></div><div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="button" class="btn primary" data-action="save-handoffs">Save</button></div>`, "wide");
  }

  function currentHandoffContext(record) {
    const request = state.stream?.request || state.metricStream?.request || {};
    const ids = personal.correlationIDs(record || selectedLogRecord()?.record || {});
    return { connection: request.connection_id || "", namespace: request.namespace || "", workload: record?.workload || request.name || "", kind: request.kind || "", pod: record?.pod || request.pod || "", container: record?.container || request.container || "", trace_id: ids[0]?.value || "", start: activeInvestigation()?.createdAt || "", end: new Date().toISOString() };
  }

  function availableHandoffs(record) {
    const context = currentHandoffContext(record);
    return (state.personal.handoffs || []).filter(item => item.enabled && item.template).map(item => {
      try { return { ...item, url: personal.resolveHandoff(item.template, context) }; }
      catch { return null; }
    }).filter(Boolean);
  }

  function previewHandoff(handoffID, recordIndex) {
    const record = Number.isFinite(recordIndex) ? state.stream?.records?.[recordIndex] : selectedLogRecord()?.record;
    const item = availableHandoffs(record).find(candidate => candidate.id === handoffID);
    if (!item) return toast("That handoff is not configured for this context.", "error");
    showModal(`<div class="modal-header"><div><h2 class="modal-title">Open ${html(item.name)}</h2><p class="modal-copy">Review the generated destination before leaving Runwake.</p></div><button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><div class="handoff-preview"><span>Destination</span><code>${html(item.url)}</code></div></div><div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="button" class="btn primary" data-action="confirm-open-handoff" data-url="${html(item.url)}">Open in new tab</button></div>`);
  }

  function openHandoff(url) {
    let destination;
    try { destination = new URL(url); } catch { return toast("The handoff URL is invalid.", "error"); }
    if (!/^https?:$/.test(destination.protocol)) return toast("Only HTTP and HTTPS handoffs can be opened.", "error");
    window.open(destination.href, "_blank", "noopener,noreferrer");
    closeModal();
  }

  function saveHandoffs() {
    let invalid = false;
    document.querySelectorAll("[data-handoff-template]").forEach(input => {
      const item = state.personal.handoffs.find(candidate => candidate.id === input.dataset.handoffTemplate);
      if (!item) return;
      const validation = input.value ? personal.validateHandoff(input.value) : { ok: true };
      const output = document.querySelector(`[data-handoff-error="${input.dataset.handoffTemplate}"]`);
      if (output) output.textContent = validation.ok ? "" : validation.error;
      input.setAttribute("aria-invalid", String(!validation.ok));
      if (!validation.ok) invalid = true;
      else {
        item.template = input.value.trim();
        item.enabled = Boolean(item.template);
      }
    });
    if (invalid) return;
    savePersonalState("Handoffs saved");
    closeModal();
  }

  function personalCommands() {
    const investigationCommands = investigationsAvailable() ? [
      { id: "investigations", label: "Open investigations", detail: "Navigation", run: () => navigate("/investigations") },
      { id: "new-investigation", label: "Start investigation", detail: "Local workflow", run: showNewInvestigationModal },
    ] : [];
    const base = [
      { id: "workloads", label: "Open workloads", detail: "Navigation", run: () => navigate("/workloads") },
      { id: "resources", label: "Open resources", detail: "Navigation", run: () => navigate("/resources") },
      ...investigationCommands,
      { id: "connections", label: "Open connections", detail: "Navigation", run: () => navigate("/connections") },
      { id: "settings", label: "Open settings", detail: "Navigation", run: () => navigate("/settings") },
      { id: "handoffs", label: "Configure observability handoffs", detail: "Local workflow", run: showHandoffModal },
      { id: "diagnostics", label: "Export redacted diagnostics", detail: "Reliability", run: exportDiagnostics },
    ];
    const views = (state.personal.views || []).map(view => ({ id: `view:${view.id}`, label: `Open ${view.name}`, detail: `Saved ${view.kind} view`, run: () => applySavedView(view.id) }));
    const recents = (state.personal.recents || []).map(item => ({ id: `recent:${item.key}`, label: `Recent: ${item.label}`, detail: item.detail || "Recent target", run: () => navigate(item.route) }));
    const workloads = state.workloads.slice(0, 200).map(item => ({ id: `workload:${metricKey(item)}`, label: item.name, detail: `${item.connection} · ${item.namespace || item.kind}`, run: () => navigate(`/activity?${new URLSearchParams({ connection_id: item.connection_id, kind: item.kind, namespace: item.namespace || "", name: item.name }).toString()}`) }));
    return [...base, ...views, ...recents, ...workloads];
  }

  function showCommandPalette(returnFocus = document.activeElement) {
    const commands = personalCommands();
    showModal(`<ui-command class="command-palette">
      <div class="command-palette-header">
        <label class="sr-only" for="command-search">Find a command or workload</label>
        <ui-command-input><input id="command-search" class="command-search" placeholder="Find a command or workload…" autocomplete="off" autofocus></ui-command-input>
        <button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close command palette" title="Close">×</button>
      </div>
      <div class="command-results">
        <ui-command-list>${commands.map(command => `<ui-command-item value="${html(command.id)}">
          <strong>${html(command.label)}</strong><small>${html(command.detail)}</small>
        </ui-command-item>`).join("")}</ui-command-list>
        <ui-command-empty class="command-empty">No matching command or workload.</ui-command-empty>
      </div>
      <footer><span><kbd>↑↓</kbd> Move</span><span><kbd>Enter</kbd> Open</span><span><kbd>Esc</kbd> Close</span></footer>
    </ui-command>`, "command-palette-modal", returnFocus);
    const palette = modalRoot.querySelector("ui-command");
    let lastQuery;
    let matchingIDs;
    palette.filter = (item, query) => {
      if (query !== lastQuery) {
        lastQuery = query;
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        const matches = commands.filter(command => {
          const text = `${command.label} ${command.detail}`.toLowerCase();
          return words.every(word => text.includes(word));
        });
        matchingIDs = new Set(matches.slice(0, 40).map(command => command.id));
      }
      return matchingIDs.has(item.value);
    };
    palette.addEventListener("action", ({ detail }) => void executeCommand(detail.value));
  }

  async function executeCommand(commandID) {
    const command = personalCommands().find(item => item.id === commandID);
    if (!command) return;
    closeModal();
    try {
      await command.run();
    } catch (error) {
      if (!(error instanceof AuthenticationRequired)) toast(error.message, "error");
    }
  }

  function exportDiagnostics() {
    personal.addDiagnostic(state.personal, { type: "diagnostics_export", route: location.hash, version: state.meta?.version || "", online: navigator.onLine });
    const connection = state.connections.find(item => item.id === (state.stream?.request?.connection_id || state.metricStream?.request?.connection_id));
    const bundle = personal.diagnosticsBundle(state.personal, { route: location.hash, version: state.meta?.version || "", connectionKind: connection?.kind || "", connectionID: connection?.id || "", online: navigator.onLine });
    personal.downloadJSON(`runwake-diagnostics-${new Date().toISOString().slice(0, 10)}.json`, bundle);
    savePersonalState("Diagnostics exported");
  }

  function modalFocusableElements(dialog) {
    return [...dialog.querySelectorAll(MODAL_FOCUSABLE)].filter(element => {
      const style = getComputedStyle(element);
      return !element.hidden && style.display !== "none" && style.visibility !== "hidden";
    });
  }

  function trapModalFocus(event) {
    if (event.key !== "Tab") return;
    const dialog = event.currentTarget;
    const focusable = modalFocusableElements(dialog);
    if (!focusable.length) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable.at(-1);
    if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function showModal(content, className = "", returnFocus = document.activeElement) {
    if (!modalRoot.childElementCount) modalReturnFocus = returnFocus;
    const isConfirmation = className.split(/\s+/).includes("confirm-modal");
    if (isConfirmation) {
      modalRoot.innerHTML = `<ui-alert-dialog><ui-alert-dialog-backdrop class="sdk-alert-backdrop" hidden></ui-alert-dialog-backdrop><ui-alert-dialog-content class="modal ${className} sdk-alert-content" hidden tabindex="-1">${content}</ui-alert-dialog-content></ui-alert-dialog>`;
    } else {
      modalRoot.innerHTML = `<div class="modal-backdrop" data-action="backdrop"><section class="modal ${className}" role="dialog" aria-modal="true" tabindex="-1">${content}</section></div>`;
    }
    const dialog = modalRoot.querySelector(isConfirmation ? "ui-alert-dialog-content" : '[role="dialog"]');
    const title = dialog?.querySelector(".modal-title, h1, h2, h3");
    if (title) {
      if (!title.id) title.id = `modal-title-${++modalTitleSequence}`;
      dialog.setAttribute("aria-labelledby", title.id);
    } else if (dialog?.classList.contains("command-palette-modal")) dialog.setAttribute("aria-label", "Command palette");
    else dialog?.setAttribute("aria-label", "Dialog");
    if (!isConfirmation) dialog?.addEventListener("keydown", trapModalFocus);
    if (isConfirmation) {
      const alert = modalRoot.querySelector("ui-alert-dialog");
      alert.addEventListener("openchange", event => {
        if (!event.detail.value) closeModal();
      });
      alert.open = true;
    }
    app.inert = true;
    app.setAttribute("aria-hidden", "true");
    document.body.classList.add("modal-open");
    if (!isConfirmation) requestAnimationFrame(() => {
      const preferred = dialog?.querySelector("[autofocus]") || modalFocusableElements(dialog)[0] || dialog;
      preferred?.focus({ preventScroll: true });
    });
  }

  function closeModal() {
    if (!modalRoot.childElementCount) return;
    modalRoot.innerHTML = "";
    app.inert = false;
    app.removeAttribute("aria-hidden");
    document.body.classList.remove("modal-open");
    const returnTarget = modalReturnFocus;
    modalReturnFocus = null;
    requestAnimationFrame(() => {
      if (returnTarget?.isConnected && !returnTarget.disabled) {
        returnTarget.focus({ preventScroll: true });
      } else if (returnTarget?.dataset.action === "update-docker-container" && routeInfo().path === "/workloads") {
        const key = returnTarget.closest("[data-metric-key]")?.dataset.metricKey;
        const row = [...document.querySelectorAll(".workload-table [data-metric-key]")].find(item => item.dataset.metricKey === key);
        const update = row?.querySelector(".workload-update-button:not(:disabled)");
        (update || row?.querySelector(".workload-name") || document.getElementById("workload-search"))?.focus({ preventScroll: true });
      } else if (returnTarget && routeInfo().path === "/workloads") {
        const menuID = returnTarget.getAttribute("aria-controls");
        if (menuID === "workload-selection-menu" || menuID?.startsWith("workload-actions-")) {
          const trigger = document.getElementById(menuID)?.previousElementSibling;
          (trigger || document.getElementById("workload-search"))?.focus({ preventScroll: true });
        } else if (["manage-enrolled-auto-update", "manage-container-auto-updates"].includes(returnTarget.dataset.action)) {
          document.querySelector('#workload-auto-updates [aria-current="page"]')?.focus({ preventScroll: true });
        }
      }
    });
  }
  function investigationEvidenceLabel(item) {
    const payload = item.payload || {};
    if (item.kind === "metric") return payload.name || "Metric";
    return String(payload.message || payload.summary || item.kind).replace(/\s+/g, " ").trim().slice(0, 110);
  }

  function investigationTimeline(session) {
    const items = [...(session.evidence || [])].sort((a, b) => new Date(a.payload?.timestamp || a.pinnedAt) - new Date(b.payload?.timestamp || b.pinnedAt));
    if (!items.length) return `<div class="investigation-empty">Pin a log record, runtime event, or metric sample while inspecting a workload.</div>`;
    return `<ol class="investigation-timeline">${items.map(item => {
      const label = investigationEvidenceLabel(item);
      const source = item.payload?.workload || item.payload?.source || item.payload?.name;
      return `<li><time>${html(formatTime(item.payload?.timestamp || item.pinnedAt, true))}</time><span class="evidence-kind">${html(item.kind)}</span><div class="investigation-evidence"><strong>${html(label)}</strong>${source && source !== label ? `<small>${html(source)}</small>` : ""}</div></li>`;
    }).join("")}</ol>`;
  }

  function renderInvestigations() {
    if (!investigationsAvailable()) return navigate("/workloads");
    const sessions = state.personal.sessions || [];
    const active = activeInvestigation();
    const viewed = active || sessions.find(item => item.id === state.viewingSessionID && item.readOnly);
    shell(`<section class="page investigations-page">
      <header class="page-header"><div><h1 class="page-title">Investigations</h1><p class="page-description">Runwake stores investigation evidence in this browser.</p></div><div class="header-actions"><label class="btn file-button">Import<input id="investigation-import" type="file" accept="application/json,.json" aria-label="Import investigation"></label>${active ? `<button type="button" class="btn" data-action="close-investigation" data-id="${html(active.id)}">Finish current</button>` : `<button type="button" class="btn primary" data-action="new-investigation">New investigation</button>`}</div></header>
      ${viewed ? `<section class="investigation-workbench">
        <div class="investigation-heading"><input id="investigation-name" class="investigation-name" value="${html(viewed.name)}" aria-label="Investigation name" ${viewed.readOnly ? "readonly" : ""}><span>${viewed.readOnly ? "Imported read-only · " : ""}${viewed.evidence.length} pinned · updated ${html(relativeTime(viewed.updatedAt))}</span></div>
        <div class="investigation-layout"><div>${investigationTimeline(viewed)}</div><aside><label>Notes<textarea id="investigation-notes" class="field" rows="5" placeholder="Record what you observed." ${viewed.readOnly ? "readonly" : ""}>${html(viewed.notes)}</textarea></label><div class="investigation-actions"><button type="button" class="btn" data-action="export-investigation" data-id="${html(viewed.id)}">Export evidence</button>${viewed.readOnly ? "" : `<button type="button" class="btn ghost" data-action="configure-handoffs">Handoffs</button>`}</div></aside></div>
      </section>` : `<div class="investigation-empty-state"><h2>No active investigation</h2><p>Start an investigation to pin logs, runtime events, and metric samples.</p></div>`}
      ${sessions.length ? `<section class="investigation-history"><div class="section-head"><h2 class="section-title">Local history</h2><span class="hint">Latest ${sessions.length} sessions</span></div><div class="investigation-list">${sessions.map(session => `<article><button type="button" data-action="activate-investigation" data-id="${html(session.id)}"><span class="status ${session.status === "active" ? "good" : "other"}">${html(session.status)}</span><strong>${html(session.name)}</strong><small>${session.evidence.length} pinned · ${html(relativeTime(session.updatedAt))}</small></button><div><button type="button" class="btn ghost small" data-action="export-investigation" data-id="${html(session.id)}">Export</button><button type="button" class="btn ghost small danger" data-action="delete-investigation" data-id="${html(session.id)}">Delete</button></div></article>`).join("")}</div></section>` : ""}
    </section>`, "investigations");
    bindInvestigationControls();
  }

  function bindInvestigationControls() {
    const active = activeInvestigation();
    const persist = debounce(() => {
      if (!active) return;
      personal.updateSession(state.personal, active.id, { name: document.getElementById("investigation-name")?.value, notes: document.getElementById("investigation-notes")?.value });
      savePersonalState();
    }, 220);
    document.getElementById("investigation-name")?.addEventListener("input", persist);
    document.getElementById("investigation-notes")?.addEventListener("input", persist);
    document.getElementById("investigation-import")?.addEventListener("change", async event => {
      const file = event.target.files?.[0];
      if (!file) return;
      try {
        const session = personal.importBundle(state.personal, await file.text());
        savePersonalState(`${session.name} imported`);
        renderInvestigations();
      } catch (error) {
        toast(`Import failed: ${error.message}`, "error");
      }
    });
  }

  function showEditConnection(connection) {
    const dockerAccess = connection.kind === "docker" ? `
      <div class="connection-edit-access">
        <span class="connection-edit-label">Docker permissions</span>
        ${renderFixedChoiceMenu("connection-access-mode", "access_mode", "Docker permissions", [
          { value: "read_only", label: "View only", description: "Inspect workloads without changing them." },
          { value: "manage", label: "Manage containers", description: "Start, stop, restart, update, or delete containers and manage Compose projects." },
        ], connection.access_mode === "manage" ? "manage" : "read_only")}
        <span class="hint">Runwake enforces this choice. The Docker endpoint itself remains privileged.</span>
      </div>` : "";
    showModal(`<div class="modal-header">
        <div><h2 id="edit-connection-title" class="modal-title">Edit connection</h2></div>
        <button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <form id="edit-connection-form">
          <label>Connection name<input class="field" name="name" value="${html(connection.name)}" required></label>
          ${dockerAccess}
          <div class="connection-edit-route">
            <span>${html(connection.kind === "kubernetes" ? "Kubernetes" : "Docker")}</span>
            <strong title="${html(connectionScope(connection))}">${html(connectionScope(connection))}</strong>
          </div>
        </form>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" data-action="close-modal">Cancel</button>
        <button type="button" class="btn primary" data-action="save-connection-edit" data-id="${html(connection.id)}">Save</button>
      </div>`, "edit-connection-modal");
    modalRoot.querySelector(".modal")?.setAttribute("aria-labelledby", "edit-connection-title");
    const input = modalRoot.querySelector('[name="name"]');
    input?.focus();
    input?.select();
  }

  async function saveConnectionEdit(id) {
    const form = document.getElementById("edit-connection-form");
    if (!form?.reportValidity()) return;
    const data = new FormData(form);
    const name = String(data.get("name") || "").trim();
    const accessMode = data.has("access_mode") ? String(data.get("access_mode")) : undefined;
    const button = modalRoot.querySelector('[data-action="save-connection-edit"]');
    if (!button) return;
    button.disabled = true;
    button.textContent = "Saving…";
    try {
      await api(`/api/v1/connections/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name, ...(accessMode ? { access_mode: accessMode } : {}) }) });
      state.workloads = state.workloads.filter(item => item.connection_id !== id);
      state.workloadCachedConnections.delete(id);
      state.workloadPendingConnections.delete(id);
      state.workloadObservedAt.delete(id);
      closeModal();
      toast("Connection updated");
      await renderConnections();
    } catch (error) {
      if (error instanceof AuthenticationRequired) throw error;
      toast(error.message, "error");
      button.disabled = false;
      button.textContent = "Save";
    }
  }

  function showDockerContainerLifecycleConfirmation(operation, connectionID, containerID, name) {
    const actions = {
      start: { label: "Start", mark: "▶", description: "Docker will start this container.", detail: "It will use its existing configuration." },
      stop: { label: "Stop", mark: "■", description: "Docker will ask this container to shut down.", detail: "Docker will force it to stop if the grace period expires." },
      restart: { label: "Restart", mark: "↻", description: "Docker will stop and start this container.", detail: "Traffic may be interrupted while the container restarts." },
    };
    const action = actions[operation];
    const titleID = `${operation}-container-title`;
    closeTopologyContextMenu();
    showModal(`<div class="modal-header">
        <div><h2 id="${titleID}" class="modal-title">${action.label} container?</h2><p class="modal-copy">${action.description}</p></div>
        <button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <div class="runtime-action-confirmation">
          <span class="runtime-action-mark" aria-hidden="true">${action.mark}</span>
          <div><strong>${html(name)}</strong><p>${action.detail}</p></div>
        </div>
        <div id="docker-action-error" class="notice error remove-error" role="alert" hidden></div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" data-action="close-modal" autofocus>Cancel</button>
        <button type="button" class="btn primary" data-action="confirm-${operation}-docker-container" data-connection="${html(connectionID)}" data-container="${html(containerID)}" data-name="${html(name)}">${action.label}</button>
      </div>`, "confirm-modal");
    modalRoot.querySelector(".modal")?.setAttribute("aria-labelledby", titleID);
    modalRoot.querySelector("[autofocus]")?.focus();
  }

  function showDeleteDockerContainerConfirmation(connectionID, containerID, name) {
    closeTopologyContextMenu();
    showModal(`<div class="modal-header">
        <div><h2 id="delete-container-title" class="modal-title">Delete container?</h2><p class="modal-copy">Docker will force-remove the container and delete its anonymous volumes.</p></div>
        <button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <div class="remove-confirmation">
          <span class="remove-confirmation-mark" aria-hidden="true">!</span>
          <div><strong>${html(name)}</strong><p>Docker will stop the container if needed, then remove it. Compose tooling may recreate it later.</p></div>
        </div>
        <div id="docker-action-error" class="notice error remove-error" role="alert" hidden></div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" data-action="close-modal" autofocus>Cancel</button>
        <button type="button" class="btn destructive" data-action="confirm-delete-docker-container" data-connection="${html(connectionID)}" data-container="${html(containerID)}" data-name="${html(name)}">Delete container</button>
      </div>`, "confirm-modal");
    modalRoot.querySelector(".modal")?.setAttribute("aria-labelledby", "delete-container-title");
    modalRoot.querySelector("[autofocus]")?.focus();
  }

  function selectedDockerRuntimeTargets() {
    return selectedWorkloadItems()
      .filter(item => !managedDeploymentID(item) && item.platform === "docker" && item.uid && canManageDockerConnection(item.connection_id))
      .map(item => ({ key: metricKey(item), connectionID: item.connection_id, containerID: item.uid, name: item.name }));
  }

  function showSelectedDockerContainersConfirmation(operation) {
    const selectedItems = selectedWorkloadItems();
    if (selectedItems.length > WORKLOAD_SELECTION_LIMIT) {
      toast(WORKLOAD_BULK_ACTION_LIMIT_MESSAGE, "error");
      return;
    }
    const targets = selectedDockerRuntimeTargets();
    if (!targets.length || targets.length !== selectedItems.length || selectedItems.length !== state.selectedWorkloads.size) {
      toast("Select only containers from Docker connections with Manage containers enabled.", "error");
      return;
    }
    const deleting = operation === "delete";
    const count = targets.length;
    const titleID = `${operation}-selected-containers-title`;
    closeTopologyContextMenu();
    showModal(`<div class="modal-header">
        <div><h2 id="${titleID}" class="modal-title">${deleting ? "Delete" : "Restart"} ${count} container${count === 1 ? "" : "s"}?</h2><p class="modal-copy">${deleting ? "Docker will force-remove the selected containers and delete their anonymous volumes." : "Docker will stop and start every selected container."}</p></div>
        <button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <div class="${deleting ? "remove-confirmation" : "runtime-action-confirmation"}">
          <span class="${deleting ? "remove-confirmation-mark" : "runtime-action-mark"}" aria-hidden="true">${deleting ? "!" : "↻"}</span>
          <div><strong>${count} selected container${count === 1 ? "" : "s"}</strong><p>${deleting ? "Running containers will be stopped first. Compose tooling may recreate them later." : "Traffic may be interrupted while the containers restart. Their restart policies remain unchanged."}</p></div>
        </div>
        <ul class="bulk-runtime-targets" aria-label="Selected containers">${targets.map(target => `<li>${html(target.name)}</li>`).join("")}</ul>
        <div id="docker-action-error" class="notice error remove-error" role="alert" hidden></div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" data-action="close-modal" autofocus>Cancel</button>
        <button type="button" class="btn ${deleting ? "destructive" : "primary"}" data-action="confirm-${operation}-selected-containers">${deleting ? "Delete" : "Restart"} ${count} container${count === 1 ? "" : "s"}</button>
      </div>`, "confirm-modal");
    modalRoot.querySelector(".modal")?.setAttribute("aria-labelledby", titleID);
    modalRoot.querySelector("[autofocus]")?.focus();
  }

  async function performSelectedDockerRuntimeAction(button, operation) {
    if (!button) return;
    const selectedItems = selectedWorkloadItems();
    if (selectedItems.length > WORKLOAD_SELECTION_LIMIT) {
      closeModal();
      toast(WORKLOAD_BULK_ACTION_LIMIT_MESSAGE, "error");
      return;
    }
    const targets = selectedDockerRuntimeTargets();
    if (!targets.length || targets.length !== selectedItems.length || targets.length !== state.selectedWorkloads.size) {
      closeModal();
      toast("The selection changed. Select the containers again.", "error");
      return;
    }
    const deleting = operation === "delete";
    const modalButtons = [...modalRoot.querySelectorAll("button")];
    const errorNotice = document.getElementById("docker-action-error");
    modalButtons.forEach(item => { item.disabled = true; });
    if (errorNotice) {
      errorNotice.hidden = true;
      errorNotice.textContent = "";
    }
    const succeeded = [];
    const failed = [];
    for (let index = 0; index < targets.length; index += 1) {
      const target = targets[index];
      button.textContent = `${deleting ? "Deleting" : "Restarting"} ${index + 1}/${targets.length}…`;
      try {
        const path = `/api/v1/connections/${encodeURIComponent(target.connectionID)}/docker/containers/${encodeURIComponent(target.containerID)}${deleting ? "?force=true" : "/restart"}`;
        await api(path, { method: deleting ? "DELETE" : "POST" });
        succeeded.push(target);
        state.selectedWorkloads.delete(target.key);
        if (state.workloadSelectionAnchor === target.key) state.workloadSelectionAnchor = "";
        if (deleting) {
          state.workloads = state.workloads.filter(item => item.uid !== target.containerID || item.connection_id !== target.connectionID);
        }
      } catch (error) {
        if (error instanceof AuthenticationRequired) throw error;
        failed.push({ target, error });
      }
    }
    const connectionIDs = [...new Set(succeeded.map(target => target.connectionID))];
    for (const connectionID of connectionIDs) {
      state.workloadCachedConnections.delete(connectionID);
      state.workloadPendingConnections.add(connectionID);
    }
    if (connectionIDs.length && routeInfo().path === "/workloads") refreshWorkloads(connectionIDs);
    if (!failed.length) {
      closeModal();
      toast(`${succeeded.length} container${succeeded.length === 1 ? "" : "s"} ${deleting ? "deleted" : "restarted"}`);
      return;
    }
    updateWorkloadSelectionBar();
    if (errorNotice) {
      errorNotice.textContent = `${failed.length} container${failed.length === 1 ? "" : "s"} failed: ${failed.map(item => `${item.target.name} — ${item.error.message}`).join("; ")}`;
      errorNotice.hidden = false;
    }
    modalButtons.forEach(item => { item.disabled = false; });
    button.textContent = `Retry ${failed.length}`;
    toast(`${succeeded.length} completed · ${failed.length} failed`, "error");
  }

  async function performDockerRuntimeAction(button, options) {
    if (!button) return;
    const errorNotice = document.getElementById("docker-action-error");
    button.disabled = true;
    const originalLabel = button.textContent;
    button.textContent = options.pendingLabel;
    if (errorNotice) {
      errorNotice.hidden = true;
      errorNotice.textContent = "";
    }
    try {
      const response = await api(options.path, options.request);
      if (options.removeContainerID) {
        state.workloads = state.workloads.filter(item => item.uid !== options.removeContainerID || item.connection_id !== options.connectionID);
      }
      state.workloadCachedConnections.delete(options.connectionID);
      state.workloadPendingConnections.add(options.connectionID);
      closeModal();
      toast(options.successMessage(response));
      const route = routeInfo();
      if (route.path === "/workloads") {
        refreshWorkloads([options.connectionID], { afterMutation: true });
      } else if (route.path === "/topology") {
        await refreshTopology({
          connection_id: route.params.get("connection_id") || "",
          project: route.params.get("project") || "",
          focus: options.removeContainerID ? "" : route.params.get("focus") || "",
        });
      }
    } catch (error) {
      if (error instanceof AuthenticationRequired) throw error;
      if (errorNotice) {
        errorNotice.textContent = error.message;
        errorNotice.hidden = false;
      }
      button.disabled = false;
      button.textContent = originalLabel;
    }
  }

  function showDeleteConnectionConfirmation(connection) {
    const managesAgent = Boolean(connection.deployment);
    const description = managesAgent
      ? "Runwake will first remove the managed agent resources, then delete this connection."
      : "This removes the saved route. It does not stop or modify the runtime.";
    showModal(`<div class="modal-header">
        <div><h2 id="remove-connection-title" class="modal-title">Remove connection?</h2><p class="modal-copy">This action cannot be undone.</p></div>
        <button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <div class="remove-confirmation">
          <span class="remove-confirmation-mark" aria-hidden="true">!</span>
          <div><strong>${html(connection.name)}</strong><p>${description}</p></div>
        </div>
        <div id="remove-connection-error" class="notice error remove-error" role="alert" hidden></div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" data-action="close-modal" autofocus>Cancel</button>
        <button type="button" class="btn destructive" data-action="confirm-delete-connection" data-id="${html(connection.id)}">Remove</button>
      </div>`, "confirm-modal");
    modalRoot.querySelector(".modal")?.setAttribute("aria-labelledby", "remove-connection-title");
    modalRoot.querySelector("[autofocus]")?.focus();
  }

  async function deleteConnection(id) {
    const connection = state.connections.find(item => item.id === id);
    const button = modalRoot.querySelector('[data-action="confirm-delete-connection"]');
    const errorNotice = document.getElementById("remove-connection-error");
    if (!connection || !button) return;
    button.disabled = true;
    button.textContent = "Removing…";
    if (errorNotice) {
      errorNotice.hidden = true;
      errorNotice.textContent = "";
    }
    try {
      await api(`/api/v1/connections/${encodeURIComponent(connection.id)}`, { method: "DELETE" });
      state.connections = state.connections.filter(item => item.id !== connection.id);
      state.workloads = state.workloads.filter(item => item.connection_id !== connection.id);
      state.workloadCachedConnections.delete(connection.id);
      state.workloadPendingConnections.delete(connection.id);
      state.workloadObservedAt.delete(connection.id);
      closeModal();
      toast("Connection removed");
      await renderConnections();
    } catch (error) {
      if (error instanceof AuthenticationRequired) throw error;
      if (errorNotice) {
        errorNotice.textContent = error.message;
        errorNotice.hidden = false;
      }
      button.disabled = false;
      button.textContent = "Remove";
    }
  }

  function showDeleteSSHProfileConfirmation(profile) {
    showModal(`<div class="modal-header">
        <div><h2 id="remove-ssh-profile-title" class="modal-title">Remove SSH profile?</h2><p class="modal-copy">This action cannot be undone.</p></div>
        <button type="button" class="btn ghost icon-button" data-action="close-modal" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <div class="remove-confirmation">
          <span class="remove-confirmation-mark" aria-hidden="true">!</span>
          <div><strong>${html(profile.name)}</strong><p>Existing connections keep their copy. This removes only the reusable profile.</p></div>
        </div>
        <div id="remove-ssh-profile-error" class="notice error remove-error" role="alert" hidden></div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" data-action="close-modal" autofocus>Cancel</button>
        <button type="button" class="btn destructive" data-action="confirm-delete-ssh-profile" data-id="${html(profile.id)}">Remove</button>
      </div>`, "confirm-modal");
    modalRoot.querySelector(".modal")?.setAttribute("aria-labelledby", "remove-ssh-profile-title");
    modalRoot.querySelector("[autofocus]")?.focus();
  }

  async function deleteSSHProfile(id) {
    const profile = state.sshProfiles.find(item => item.id === id);
    const button = modalRoot.querySelector('[data-action="confirm-delete-ssh-profile"]');
    const errorNotice = document.getElementById("remove-ssh-profile-error");
    if (!profile || !button) return;
    button.disabled = true;
    button.textContent = "Removing…";
    if (errorNotice) {
      errorNotice.hidden = true;
      errorNotice.textContent = "";
    }
    try {
      await api(`/api/v1/ssh-profiles/${encodeURIComponent(profile.id)}`, { method: "DELETE" });
      state.sshProfiles = state.sshProfiles.filter(item => item.id !== profile.id);
      closeModal();
      toast("SSH profile removed");
      renderSSHProfileSettings();
    } catch (error) {
      if (error instanceof AuthenticationRequired) throw error;
      if (errorNotice) {
        errorNotice.textContent = error.message;
        errorNotice.hidden = false;
      }
      button.disabled = false;
      button.textContent = "Remove";
    }
  }

  function environmentFrom(value) {
    const result = {};
    String(value || "").split(/\r?\n/).forEach((line, index) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) return;
      const separator = line.indexOf("=");
      if (separator < 1) throw new Error(`Environment line ${index + 1} must use KEY=value`);
      const key = line.slice(0, separator).trim();
      const item = line.slice(separator + 1);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Environment line ${index + 1} has an invalid variable name`);
      result[key] = item;
    });
    return result;
  }

  function listFrom(value) {
    return [...new Set(String(value || "").split(/[\n,]/).map(item => item.trim()).filter(Boolean))];
  }
  function connectionName(id) { return state.connections.find(item => item.id === id)?.name || id; }
  function debounce(fn, delay) {
    let timer;
    return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), delay); };
  }
  registerActionHandler("connections", [
    "add-connection",
    "add-connection-kind",
    "filter-connections",
    "toggle-connection-menu",
    "view-connection-details",
    "edit-connection",
    "save-connection-edit",
    "view-connection-workloads",
    "view-watchtower",
    "close-watchtower",
    "switch-add-kind",
    "settings-tab",
    "manage-ssh-profiles",
    "add-ssh-profile",
    "view-ssh-profile-details",
    "save-ssh-profile",
    "save-inline-ssh-profile",
    "cancel-inline-ssh",
    "test-ssh-profile",
    "delete-ssh-profile",
    "confirm-delete-ssh-profile",
    "test-draft-connection",
    "test-agent-ssh",
    "submit-connection",
    "close-modal",
    "backdrop",
    "test-connection",
    "delete-connection",
    "confirm-delete-connection",
    "deploy-agent",
    "submit-agent",
    "copy-code",
    "finish-agent-setup"
  ], async (action, { target, event }) => {
    switch (action) {
        case "add-connection":
          await Promise.all([state.settings ? Promise.resolve(state.settings) : loadSettings(), state.sshProfilesLoaded ? Promise.resolve(state.sshProfiles) : loadSSHProfiles()]);
          showAddConnection();
          break;
        case "add-connection-kind":
          await Promise.all([state.settings ? Promise.resolve(state.settings) : loadSettings(), state.sshProfilesLoaded ? Promise.resolve(state.sshProfiles) : loadSSHProfiles()]);
          showAddConnection(target.dataset.kind || "kubernetes");
          break;
        case "filter-connections":
          state.connectionFilter = target.dataset.filter || "all";
          drawConnections();
          break;
        case "toggle-connection-menu":
          toggleConnectionMenu(target.closest(".connection-action-menu"));
          break;
        case "view-connection-details": {
          const connection = state.connections.find(item => item.id === target.dataset.id);
          if (connection) showConnectionRegistryDetails(connection);
          break;
        }
        case "edit-connection": {
          const connection = state.connections.find(item => item.id === target.dataset.id);
          if (connection) showEditConnection(connection);
          break;
        }
        case "save-connection-edit":
          await saveConnectionEdit(target.dataset.id);
          break;
        case "close-watchtower":
          state.watchtowerConnectionID = "";
          await renderWorkloads();
          break;
        case "view-watchtower":
          state.watchtowerConnectionID = target.dataset.id || "";
          state.filters = { search: "", connection: [state.watchtowerConnectionID], namespace: [], status: "" };
          state.workloadBrowseMode = "auto";
          navigate("/workloads");
          break;
        case "view-connection-workloads":
          state.watchtowerConnectionID = "";
          state.filters.connection = target.dataset.id ? [target.dataset.id] : [];
          state.filters.namespace = [];
          state.filters.status = "";
          state.filters.search = "";
          state.workloadBrowseMode = "auto";
          navigate("/workloads");
          break;
        case "switch-add-kind": showAddConnection(target.dataset.kind); break;
        case "settings-tab":
          state.settingsTab = target.dataset.tab === "ssh" ? "ssh" : "general";
          if (state.settingsTab === "ssh") renderSSHProfileSettings();
          else await renderSettings();
          break;
        case "manage-ssh-profiles":
          closeModal();
          state.settingsTab = "ssh";
          navigate("/settings");
          break;
        case "add-ssh-profile": showSSHProfileModal(); break;
        case "view-ssh-profile-details": {
          const profile = state.sshProfiles.find(item => item.id === target.dataset.id);
          if (profile) showSSHProfileRegistryDetails(profile);
          break;
        }
        case "save-ssh-profile": await saveSSHProfile(); break;
        case "save-inline-ssh-profile": await saveInlineSSHProfile(); break;
        case "cancel-inline-ssh": {
          const select = document.getElementById("ssh-profile-select");
          if (select && state.sshProfiles.length) {
            select.value = state.sshProfiles[0].id;
            updateSSHProfileSelection();
            updateDockerConnectionName();
          }
          break;
        }
        case "test-ssh-profile": {
          target.disabled = true;
          target.textContent = "Testing…";
          try {
            const response = await api(`/api/v1/ssh-profiles/${encodeURIComponent(target.dataset.id)}/test`, { method: "POST" });
            toast(response.message || "SSH profile is ready");
          } finally {
            target.disabled = false;
            target.textContent = "Test";
          }
          break;
        }
        case "delete-ssh-profile": {
          const profile = state.sshProfiles.find(item => item.id === target.dataset.id);
          if (profile) showDeleteSSHProfileConfirmation(profile);
          break;
        }
        case "confirm-delete-ssh-profile": await deleteSSHProfile(target.dataset.id); break;
        case "test-draft-connection": await testDraftConnection(); break;
        case "test-agent-ssh": await testAgentSSH(); break;
        case "submit-connection": await submitConnection(); break;
        case "close-modal": closeModal(); break;
        case "backdrop": if (event.target === target) closeModal(); break;
        case "test-connection": {
          target.disabled = true;
          target.textContent = "Testing…";
          const result = await api(`/api/v1/connections/${encodeURIComponent(target.dataset.id)}/test`, { method: "POST" });
          toast(result.message || `Connected${result.details?.server_version ? ` · ${result.details.server_version}` : ""}`);
          target.disabled = false;
          target.textContent = "Test";
          break;
        }
        case "delete-connection": {
          const connection = state.connections.find(item => item.id === target.dataset.id);
          if (connection) showDeleteConnectionConfirmation(connection);
          break;
        }
        case "confirm-delete-connection": await deleteConnection(target.dataset.id); break;
        case "deploy-agent": {
          if (!state.settings) await loadSettings();
          const connection = state.connections.find(item => item.id === target.dataset.id);
          if (connection) showAgentModal(connection);
          break;
        }
        case "submit-agent": await submitAgent(target.dataset.id); break;
        case "copy-code": {
          await navigator.clipboard.writeText(document.getElementById(target.dataset.target)?.textContent || "");
          toast("Copied");
          break;
        }
        case "finish-agent-setup": {
          closeModal();
          toast("Agent connection created");
          await renderConnections();
          break;
        }
      default:
        return;
    }
  });
  registerActionHandler("personal workflows", [
    "open-command-palette",
    "new-investigation",
    "confirm-new-investigation",
    "activate-investigation",
    "close-investigation",
    "delete-investigation",
    "export-investigation",
    "confirm-export-investigation",
    "pin-selected-record",
    "pin-latest-metric",
    "configure-handoffs",
    "save-handoffs",
    "export-diagnostics",
    "check-for-update",
    "open-release",
    "open-handoff",
    "confirm-open-handoff",
    "save-workload-view",
    "confirm-save-workload-view",
    "save-activity-view",
    "confirm-save-activity-view",
    "apply-saved-view",
    "rename-saved-view",
    "confirm-rename-saved-view",
    "delete-saved-view",
    "reset-saved-views",
    "manage-saved-views"
  ], async (action, { target, event }) => {
    switch (action) {
        case "open-command-palette": showCommandPalette(target); break;
        case "new-investigation": showNewInvestigationModal(); break;
        case "confirm-new-investigation": {
          const name = document.getElementById("new-investigation-name")?.value.trim();
          if (!name) return toast("Enter an investigation name.", "error");
          startInvestigation(name);
          closeModal();
          if (state.route?.path === "/investigations") renderInvestigations();
          break;
        }
        case "activate-investigation":
          {
            const selected = state.personal.sessions.find(item => item.id === target.dataset.id);
            if (selected?.readOnly) {
              state.viewingSessionID = selected.id;
              renderInvestigations();
              break;
            }
          }
          state.personal.sessions.forEach(session => {
            if (session.status === "active" && session.id !== target.dataset.id) personal.closeSession(state.personal, session.id);
          });
          {
            const session = state.personal.sessions.find(item => item.id === target.dataset.id);
            if (session) {
              session.status = "active";
              session.closedAt = "";
              session.updatedAt = new Date().toISOString();
            }
          }
          state.personal.activeSessionId = target.dataset.id || "";
          savePersonalState("Investigation activated");
          renderInvestigations();
          break;
        case "close-investigation":
          personal.closeSession(state.personal, target.dataset.id || "");
          savePersonalState("Investigation finished");
          renderInvestigations();
          break;
        case "delete-investigation":
          personal.removeSession(state.personal, target.dataset.id || "");
          savePersonalState("Investigation deleted");
          renderInvestigations();
          break;
        case "export-investigation": exportInvestigation(target.dataset.id || ""); break;
        case "confirm-export-investigation": confirmExportInvestigation(target.dataset.id || ""); break;
        case "pin-selected-record": pinSelectedRecord(); break;
        case "pin-latest-metric": pinLatestMetric(); break;
        case "configure-handoffs": showHandoffModal(); break;
        case "save-handoffs": saveHandoffs(); break;
        case "export-diagnostics": exportDiagnostics(); break;
        case "check-for-update": await checkForUpdate(target); break;
        case "open-release": {
          const release = new URL(target.dataset.url || "", "https://github.com");
          if (release.protocol === "https:" && release.hostname === "github.com") window.open(release.href, "_blank", "noopener,noreferrer");
          break;
        }
        case "open-handoff": previewHandoff(target.dataset.id || "", Number(target.dataset.index)); break;
        case "confirm-open-handoff": openHandoff(target.dataset.url || ""); break;
        case "save-workload-view": showSaveWorkloadViewModal(); break;
        case "confirm-save-workload-view": saveCurrentWorkloadView(); break;
        case "save-activity-view": showSaveActivityViewModal(); break;
        case "confirm-save-activity-view": saveCurrentActivityView(); break;
        case "apply-saved-view": applySavedView(target.dataset.id || ""); break;
        case "rename-saved-view": showRenameSavedViewModal(target.dataset.id || ""); break;
        case "confirm-rename-saved-view": {
          const name = document.getElementById("saved-view-name")?.value.trim();
          if (!name) return toast("Enter a view name.", "error");
          personal.renameView(state.personal, target.dataset.id || "", name);
          savePersonalState("Saved view renamed");
          showSavedViewsModal();
          break;
        }
        case "delete-saved-view": deleteSavedView(target.dataset.id || ""); break;
        case "reset-saved-views":
          state.personal.views = [];
          savePersonalState("Saved views cleared");
          showSavedViewsModal();
          break;
        case "manage-saved-views": showSavedViewsModal(); break;
      default:
        return;
    }
  });
  registerActionHandler("workloads", [
    "clear-workload-selection",
    "restart-selected-containers",
    "delete-selected-containers",
    "confirm-restart-selected-containers",
    "confirm-delete-selected-containers",
    "open-selected-logs",
    "open-workload-preview",
    "refresh-workloads",
    "check-workload-images",
    "toggle-workload-image-schedule",
    "toggle-workload-image-updates",
    "manage-selected-auto-updates",
    "manage-container-auto-updates",
    "manage-enrolled-auto-update",
    "show-auto-update-hourly-checks",
    "load-workload-metrics",
    "show-workload-list",
    "toggle-running-workloads",
    "wake-workload-project",
    "toggle-exited-workloads",
    "filter-workload-state",
    "show-workload-overview",
    "open-workload-group",
    "clear-filters",
    "open-connections",
    "back-workloads",
    "filter-workloads-from-activity",
    "filter-workloads-from-topology",
    "refresh-topology"
  ], async (action, { target, event }) => {
    switch (action) {
        case "clear-workload-selection":
          state.selectedWorkloads.clear();
          state.workloadSelectionAnchor = "";
          updateWorkloadSelectionBar();
          document.getElementById("workload-search")?.focus({ preventScroll: true });
          break;
        case "restart-selected-containers":
          showSelectedDockerContainersConfirmation("restart");
          break;
        case "delete-selected-containers":
          showSelectedDockerContainersConfirmation("delete");
          break;
        case "confirm-restart-selected-containers":
          await performSelectedDockerRuntimeAction(target, "restart");
          break;
        case "confirm-delete-selected-containers":
          await performSelectedDockerRuntimeAction(target, "delete");
          break;
        case "open-selected-logs": openSelectedLogs(); break;
        case "open-workload-preview": {
          const row = target.closest("[data-workload]");
          if (row) await openWorkloadPreview(JSON.parse(decodeURIComponent(row.dataset.workload)), target);
          break;
        }
        case "refresh-workloads":
          refreshWorkloads(state.filters.connection);
          break;
        case "check-workload-images":
          await checkWorkloadImages();
          break;
        case "toggle-workload-image-schedule":
          await toggleWorkloadImageSchedule(target.dataset.connection);
          break;
        case "toggle-workload-image-updates":
          state.workloadUpdatesScope = state.workloadUpdatesScope ? "" : workloadImageCheckFilterKey();
          updateWorkloadView(true);
          break;
        case "manage-selected-auto-updates":
        case "manage-container-auto-updates":
        case "manage-enrolled-auto-update":
          showWorkloadAutoUpdateConfirmation(action, target);
          break;
        case "show-auto-update-hourly-checks":
          showAutoUpdateHourlyChecks(target.dataset.connection);
          break;
        case "load-workload-metrics":
          loadWorkloadMetrics(state.workloadRenderID, state.filters.connection, true);
          break;
        case "filter-workload-state": {
          const previousState = state.filters.status;
          state.filters.status = target.dataset.state;
          state.workloadBrowseMode = "list";
          syncWorkloadFilterControls();
          updateWorkloadView(true);
          const button = document.querySelector(`.workload-state-filter[data-state="${CSS.escape(previousState)}"]`);
          (button || document.getElementById("workload-filter-toggle"))?.focus({ preventScroll: true });
          break;
        }
        case "show-workload-list":
          state.workloadBrowseMode = "list";
          updateWorkloadView(true);
          break;
        case "toggle-running-workloads":
          toggleRunningWorkloads(target);
          break;
        case "wake-workload-project":
          await wakeWorkloadProject(target.dataset.group);
          break;
        case "toggle-exited-workloads":
          toggleExitedWorkloads(target);
          break;
        case "show-workload-overview":
          state.workloadUpdatesScope = "";
          state.filters.search = "";
          state.filters.namespace = [];
          state.workloadBrowseMode = "auto";
          syncWorkloadFilterControls();
          updateWorkloadView(true);
          break;
        case "open-workload-group":
          state.filters.connection = target.dataset.connection ? [target.dataset.connection] : [];
          state.filters.namespace = target.dataset.namespace ? [target.dataset.namespace] : [];
          state.filters.search = target.dataset.search || "";
          state.workloadBrowseMode = target.dataset.level === "connection" ? "auto" : "list";
          syncWorkloadFilterControls();
          updateWorkloadView(true);
          break;
        case "clear-filters":
          state.workloadUpdatesScope = "";
          state.filters = { search: "", connection: [], namespace: [], status: "" };
          state.workloadBrowseMode = "auto";
          if (state.watchtowerConnectionID) {
            state.watchtowerConnectionID = "";
            await renderWorkloads();
            break;
          }
          syncWorkloadFilterControls();
          updateWorkloadView(true);
          break;
        case "open-connections": navigate("/connections"); break;
        case "back-workloads": navigate("/workloads"); break;
        case "filter-workloads-from-activity":
          state.filters = {
            search: target.dataset.search || "",
            connection: target.dataset.connection ? [target.dataset.connection] : [],
            namespace: target.dataset.namespace ? [target.dataset.namespace] : [],
            status: "",
          };
          navigate("/workloads");
          break;
        case "filter-workloads-from-topology":
          state.filters = { search: "", connection: target.dataset.connection ? [target.dataset.connection] : [], namespace: [], status: "" };
          navigate("/workloads");
          break;
        case "refresh-topology":
          await refreshTopology({ connection_id: target.dataset.connection || "", project: target.dataset.project || "", focus: target.dataset.focus || "" });
          break;
      default:
        return;
    }
  });
  registerActionHandler("runtime operations", [
    "start-docker-container",
    "stop-docker-container",
    "restart-docker-container",
    "delete-docker-container",
    "update-docker-container",
    "confirm-start-docker-container",
    "confirm-stop-docker-container",
    "confirm-restart-docker-container",
    "confirm-delete-docker-container"
  ], async (action, { target, event }) => {
    switch (action) {
        case "start-docker-container":
        case "stop-docker-container":
        case "restart-docker-container":
          showDockerContainerLifecycleConfirmation(action.split("-")[0], target.dataset.connection || "", target.dataset.container || "", target.dataset.name || "Container");
          break;
        case "delete-docker-container":
          showDeleteDockerContainerConfirmation(target.dataset.connection || "", target.dataset.container || "", target.dataset.name || "Container");
          break;
        case "update-docker-container":
          showDockerImageUpdateConfirmation(target);
          break;
        case "confirm-start-docker-container":
        case "confirm-stop-docker-container":
        case "confirm-restart-docker-container": {
          const operation = action.split("-")[1];
          const pendingLabels = { start: "Starting…", stop: "Stopping…", restart: "Restarting…" };
          const completed = { start: "started", stop: "stopped", restart: "restarted" };
          await performDockerRuntimeAction(target, {
            connectionID: target.dataset.connection || "",
            path: `/api/v1/connections/${encodeURIComponent(target.dataset.connection || "")}/docker/containers/${encodeURIComponent(target.dataset.container || "")}/${operation}`,
            request: { method: "POST" },
            pendingLabel: pendingLabels[operation],
            successMessage: () => `${target.dataset.name || "Container"} ${completed[operation]}`,
          });
          break;
        }
        case "confirm-delete-docker-container":
          await performDockerRuntimeAction(target, {
            connectionID: target.dataset.connection || "",
            path: `/api/v1/connections/${encodeURIComponent(target.dataset.connection || "")}/docker/containers/${encodeURIComponent(target.dataset.container || "")}?force=true`,
            request: { method: "DELETE" },
            pendingLabel: "Deleting…",
            removeContainerID: target.dataset.container || "",
            successMessage: () => `${target.dataset.name || "Container"} deleted`,
          });
          break;
      default:
        return;
    }
  });
  registerActionHandler("topology", [
    "toggle-topology-node",
    "toggle-all-topology-nodes",
    "open-topology-project",
    "open-topology-connected",
    "open-topology-logs",
    "toggle-topology-context-node",
    "set-all-topology-nodes",
    "filter-topology-node-workloads",
    "copy-topology-node-name",
    "zoom-topology",
    "reset-topology-zoom",
    "show-full-topology"
  ], async (action, { target, event }) => {
    switch (action) {
        case "toggle-topology-node":
          toggleTopologyNode(target.closest(".topology-node"));
          break;
        case "toggle-all-topology-nodes":
          toggleAllTopologyNodes();
          break;
        case "open-topology-project":
          closeTopologyContextMenu();
          navigate(`/topology?${new URLSearchParams({ connection_id: target.dataset.connection || "", project: target.dataset.project || "", ...resourceReturnParams() }).toString()}`);
          break;
        case "open-topology-connected":
          closeTopologyContextMenu();
          navigate(`/topology?${new URLSearchParams({ connection_id: target.dataset.connection || "", project: target.dataset.project || "", focus: target.dataset.focus || "", ...resourceReturnParams() }).toString()}`);
          break;
        case "open-topology-logs": {
          const request = JSON.parse(decodeURIComponent(target.dataset.request || ""));
          closeTopologyContextMenu();
          navigate(`/activity?${new URLSearchParams({ ...request, ...resourceReturnParams() }).toString()}`);
          break;
        }
        case "toggle-topology-context-node": {
          const node = document.getElementById(target.dataset.node || "");
          closeTopologyContextMenu();
          toggleTopologyNode(node);
          break;
        }
        case "set-all-topology-nodes": {
          const expanded = target.dataset.expanded === "true";
          closeTopologyContextMenu();
          setAllTopologyNodes(expanded);
          break;
        }
        case "filter-topology-node-workloads":
          closeTopologyContextMenu();
          state.filters = {
            search: target.dataset.search || "",
            connection: target.dataset.connection ? [target.dataset.connection] : [],
            namespace: [],
            status: "",
          };
          state.workloadBrowseMode = "list";
          navigate("/workloads");
          break;
        case "copy-topology-node-name":
          await navigator.clipboard.writeText(target.dataset.value || "");
          closeTopologyContextMenu();
          toast("Copied");
          break;
        case "zoom-topology":
          applyTopologyZoom(state.topologyZoom + Number(target.dataset.zoom || 0));
          break;
        case "reset-topology-zoom":
          applyTopologyZoom(1);
          break;
        case "show-full-topology":
          navigate(`/topology?${new URLSearchParams({ connection_id: target.dataset.connection || "", project: target.dataset.project || "", ...resourceReturnParams() }).toString()}`);
          break;
      default:
        return;
    }
  });
  registerActionHandler("activity", [
    "show-activity-view",
    "show-metrics-view",
    "show-topology-view",
    "reconnect-stream",
    "clear-stream",
    "previous-log-match",
    "next-log-match",
    "log-jump-back",
    "log-jump-forward",
    "jump-log-match",
    "select-log-record",
    "show-event-log-window",
    "close-event-log-window",
    "format-log-record",
    "copy-log-record",
    "toggle-log-entry",
    "focus-log-pod",
    "focus-log-source",
    "toggle-log-menu",
    "clear-log-menu-search",
    "select-fixed-choice",
    "select-workload-filter",
    "toggle-workload-filter-option",
    "clear-workload-filter-draft",
    "apply-workload-filter",
    "select-log-format",
    "select-log-target",
    "reset-log-scope",
    "toggle-log-filters",
    "toggle-log-filter-picker",
    "add-log-filter",
    "remove-log-filter",
    "toggle-log-inspector",
    "toggle-log-formatter",
    "toggle-log-shortcuts",
    "clear-log-filters",
    "reset-log-formatter"
  ], async (action, { target, event }) => {
    switch (action) {
        case "show-activity-view": {
          const request = JSON.parse(decodeURIComponent(target.dataset.request));
          navigate(`/activity?${activityQuery(request).toString()}`);
          break;
        }
        case "show-metrics-view": {
          const request = JSON.parse(decodeURIComponent(target.dataset.request));
          const query = activityQuery(request, { view: "metrics" });
          navigate(`/activity?${query.toString()}`);
          break;
        }
        case "show-topology-view": {
          const request = JSON.parse(decodeURIComponent(target.dataset.topologyRequest));
          navigate(`/topology?${new URLSearchParams(request).toString()}`);
          break;
        }
        case "reconnect-stream": if (state.stream) {
          const container = document.getElementById("stream");
          startActivityStream(state.stream.request, state.stream.records, { liveOnly: true, scrollTop: container?.scrollTop, follow: document.getElementById("stream-follow")?.checked });
        } break;
        case "clear-stream": if (state.stream) {
          closeEventLogWindow({ restoreFocus: false });
          state.stream.records = [];
          state.stream.seen.clear();
          state.stream.renderedCount = 0;
          state.stream.matchedCount = 0;
          state.stream.matchIndexes = [];
          state.stream.visibleIndexes = [];
          state.stream.activeMatch = -1;
          state.stream.selectedKey = "";
          state.stream.jumpHistory = [];
          state.stream.jumpIndex = -1;
          state.stream.renderedVisibleMax = -1;
          scheduleActivityRender(true);
        } break;
        case "previous-log-match": navigateLogMatch(-1); break;
        case "next-log-match": navigateLogMatch(1); break;
        case "log-jump-back": moveLogJump(-1); break;
        case "log-jump-forward": moveLogJump(1); break;
        case "jump-log-match": jumpToLogIndex(Number(target.dataset.index)); break;
        case "select-log-record": selectLogRecord(Number(target.dataset.index)); break;
        case "show-event-log-window": openEventLogWindow(target.dataset.key, target); break;
        case "close-event-log-window": closeEventLogWindow(); break;
        case "format-log-record": formatSelectedLogRecord(Number(target.dataset.index), target.dataset.format); break;
        case "copy-log-record": await copyLogRecord(Number(target.dataset.index)); break;
        case "toggle-log-entry": toggleLogEntry(Number(target.dataset.index)); break;
        case "focus-log-pod":
          if (state.stream) applyLogScope(state.stream.request, target.dataset.pod || "", "");
          break;
        case "focus-log-source":
          if (state.stream) applyLogScope(state.stream.request, target.dataset.pod || "", target.dataset.container || "");
          break;
        case "toggle-log-menu":
          toggleLogMenu(target.closest(".log-menu-field"), undefined, true);
          break;
        case "clear-log-menu-search": {
          const field = target.closest(".log-menu-field");
          const search = field?.querySelector("[data-log-menu-search]");
          if (search) {
            search.value = "";
            filterLogMenuOptions(field, "");
            search.focus();
          }
          break;
        }
        case "select-fixed-choice":
          selectFixedChoice(target);
          break;
        case "select-workload-filter": {
          const field = target.closest(".workload-filter-menu");
          const filter = target.dataset.filter || "";
          const input = field?.querySelector("input[type=hidden]");
          if (!field || !input || !["connection", "namespace", "status"].includes(filter)) break;
          input.value = target.dataset.value || "";
          updateWorkloadFilterMenu(filter, input.value);
          closeLogMenus(true);
          input.dispatchEvent(new Event("change", { bubbles: true }));
          break;
        }
        case "toggle-workload-filter-option": {
          const field = target.closest(".workload-filter-menu");
          if (!field || field.dataset.multiple !== "true") break;
          const options = [...field.querySelectorAll(".log-menu-option")];
          if (!target.dataset.value) {
            for (const option of options) {
              const selected = !option.dataset.value;
              option.classList.toggle("selected", selected);
              option.setAttribute("aria-selected", String(selected));
            }
          } else {
            target.classList.toggle("selected");
            target.setAttribute("aria-selected", String(target.classList.contains("selected")));
            const allOption = options.find(option => !option.dataset.value);
            allOption?.classList.remove("selected");
            allOption?.setAttribute("aria-selected", "false");
            if (!options.some(option => option.dataset.value && option.classList.contains("selected"))) {
              allOption?.classList.add("selected");
              allOption?.setAttribute("aria-selected", "true");
            }
          }
          updateWorkloadFilterDraftSummary(field);
          break;
        }
        case "clear-workload-filter-draft": {
          const field = target.closest(".workload-filter-menu");
          for (const option of field?.querySelectorAll(".log-menu-option") || []) {
            const selected = !option.dataset.value;
            option.classList.toggle("selected", selected);
            option.setAttribute("aria-selected", String(selected));
          }
          updateWorkloadFilterDraftSummary(field);
          break;
        }
        case "apply-workload-filter": {
          const field = target.closest(".workload-filter-menu");
          const input = field?.querySelector("input[type=hidden]");
          const filter = field?.dataset.workloadFilter || "";
          if (!field || !input || !["connection", "namespace"].includes(filter)) break;
          const values = [...field.querySelectorAll(".log-menu-option.selected")]
            .map(option => option.dataset.value)
            .filter(Boolean);
          input.value = JSON.stringify(values);
          updateWorkloadFilterMenu(filter, values);
          closeLogMenus(true);
          input.dispatchEvent(new Event("change", { bubbles: true }));
          break;
        }
        case "select-log-format":
          selectLogFormat(target.dataset.value || "auto");
          break;
        case "select-log-target": {
          const input = document.getElementById(`stream-${target.dataset.target}`);
          if (input) input.value = target.dataset.value || "";
          closeLogMenus();
          if (state.stream) applyLogScope(state.stream.request);
          break;
        }
        case "reset-log-scope":
          if (state.stream) applyLogScope(state.stream.request, "", "");
          break;
        case "toggle-log-filters": setLogToolPanel("filters"); break;
        case "toggle-log-filter-picker": toggleLogFilterPicker(); break;
        case "add-log-filter": showLogFilter(target.dataset.filter || ""); break;
        case "remove-log-filter": removeLogFilter(target.dataset.filter || ""); break;
        case "toggle-log-inspector": setLogInspector(); break;
        case "toggle-log-formatter": setLogToolPanel("formatter"); break;
        case "toggle-log-shortcuts": setLogToolPanel("shortcuts"); break;
        case "clear-log-filters": clearLogFilters(); break;
        case "reset-log-formatter": resetLogFormatter(); break;
      default:
        return;
    }
  });
  const composeActionLabels = { start: "Start", stop: "Stop", restart: "Restart" };

  function composeScopeAttributes(connection, project, service = "") {
    return `data-connection="${html(connection)}" data-project="${html(project)}" data-service="${html(service)}"`;
  }

  function composeScopeButtons(connection, project, service = "") {
    const scope = service ? "service" : "project";
    const attrs = composeScopeAttributes(connection, project, service);
    return `<button type="button" class="btn" data-action="compose-logs" ${attrs}> ${service ? "Service" : "Project"} logs</button>
      ${canManageDockerConnection(connection) ? `<button type="button" class="btn" data-action="compose-preview" ${attrs}>Manage ${scope}</button>` : ""}`;
  }

  async function showComposeOperation(data, apply = false) {
    const { connection, project, service = "", operation = "start", revision } = data;
    const scope = service ? "service" : "project";
    const attrs = composeScopeAttributes(connection, project, service);
    const label = composeActionLabels[operation];
    closeTopologyContextMenu();
    showModal(`<div class="modal-header"><div><h2 class="modal-title">${apply ? label : "Manage"} ${scope}</h2>
      <p class="modal-copy">${[connectionName(connection), project, service].filter(Boolean).map(html).join(" / ")}</p></div></div>
      <div class="modal-body">${apply ? "" : `<div class="compose-operation-options" role="group" aria-label="Operation">${Object.entries(composeActionLabels).map(([key, title]) => `<button type="button" class="btn small" aria-pressed="${operation === key}" data-action="compose-preview" ${attrs} data-operation="${key}">${title}</button>`).join("")}</div>`}
      <div class="compose-operation-content" role="status">${apply ? "Applying operation…" : "Checking current containers…"}</div></div>
      <div class="modal-footer"><button type="button" class="btn" data-action="close-modal" autofocus>Close</button></div>`, "compose-operation-modal");
    const content = modalRoot.querySelector(".compose-operation-content");
    const footer = modalRoot.querySelector(".modal-footer");
    try {
      const plan = await api(`/api/v1/connections/${encodeURIComponent(connection)}/docker/compose/${apply ? "apply" : "preview"}`, {
        method: "POST", body: JSON.stringify({ project, service, action: operation, ...(apply ? { revision } : {}) }),
      });
      if (apply && state.route?.path === "/topology" && routeInfo().params.get("connection_id") === connection) {
        void refreshTopology({ connection_id: connection, project: routeInfo().params.get("project"), focus: routeInfo().params.get("focus") || "" });
      }
      if (!content.isConnected) {
        if (apply) toast(`${label} ${scope} · ${plan.status}`);
        return;
      }
      const ready = plan.targets.filter(target => target.status === "ready").length;
      const heading = apply ? {completed: "Operation complete", partial: "Partially completed", blocked: "Operation blocked"}[plan.status] : `${ready} of ${plan.targets.length} containers to ${operation}`;
      content.innerHTML = `<h3>${html(heading)}</h3>${apply ? "" : '<p class="hint">Order follows dependency labels within this scope. Docker starts containers without waiting for service health. One-off containers are excluded.</p>'}
        ${composeOperationTargets(plan.targets)}`;
      if (!apply && ready) footer.insertAdjacentHTML("beforeend", `<button type="button" class="btn primary" data-action="compose-apply" ${attrs} data-operation="${operation}" data-revision="${html(plan.revision)}">${label} ${ready} container${ready === 1 ? "" : "s"}</button>`);
    } catch (error) {
      if (error instanceof AuthenticationRequired) throw error;
      if (!content.isConnected) return;
      content.textContent = error.message;
      footer.insertAdjacentHTML("beforeend", `<button type="button" class="btn" data-action="compose-preview" ${attrs} data-operation="${operation}">Refresh preview</button>`);
    }
  }

  function composeOperationTargets(targets) {
    if (!targets.length) return "";
    const hasDetails = targets.some(target => target.detail);
    return `<div class="table-scroll compose-targets" role="region" aria-label="Operation targets" tabindex="0"><table class="data-table">
      <thead><tr><th scope="col">Container</th><th scope="col">Result</th><th scope="col">Service</th><th scope="col">State</th><th scope="col">ID</th>${hasDetails ? '<th scope="col">Details</th>' : ""}</tr></thead>
      <tbody>${targets.map(target => `<tr><th scope="row">${html(target.name)}</th><td>${html(target.status)}</td><td>${html(target.service)}</td><td>${html(target.state)}</td>
        <td><code>${html(target.id)}</code></td>${hasDetails ? `<td>${html(target.detail || "—")}</td>` : ""}</tr>`).join("")}</tbody></table></div>`;
  }

  function composeLogsBackLink(request) {
    if (!request.compose_logs || !request.topology_project) return "";
    const query = new URLSearchParams({ connection_id: request.connection_id, project: request.topology_project });
    return `<a class="btn ghost small activity-back" href="#/topology?${html(query.toString())}">← Project topology</a>`;
  }

  function navigateComposeLogs(targets, project, service) {
    const scope = { topology_project: project, compose_logs: service || project };
    const query = activityQuery(targets.length === 1 ? targets[0] : { targets }, scope);
    closeModal();
    navigate(`/activity?${query}`);
  }

  function openComposeLogs({ connection, project, service }) {
    closeTopologyContextMenu();
    const targets = state.workloads.filter(item => {
      const labels = item.labels || {};
      const member = item.docker?.compose_service || labels["com.docker.compose.service"];
      const oneOff = String(labels["com.docker.compose.oneoff"] || "").toLowerCase();
      return item.connection_id === connection && composeProjectName(item) === project && member &&
        (!service || member === service) && ["", "false", "0"].includes(oneOff);
    }).map(item => ({ connection_id: connection, kind: item.kind, name: item.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!targets.length) return toast("No Compose containers in this scope.", "error");
    if (targets.length <= 12) return navigateComposeLogs(targets, project, service);
    showModal(`<div class="modal-header"><div><h2 class="modal-title">Choose log sources</h2><p class="modal-copy">Open up to 12 of ${targets.length} containers from ${html(service || project)}.</p></div></div>
      <div class="modal-body"><div class="compose-log-choices"></div><div class="compose-log-pages">
        <button type="button" class="btn small" id="compose-log-previous">Previous</button><span class="hint" role="status"></span><button type="button" class="btn small" id="compose-log-next">Next</button></div></div>
      <div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Cancel</button><button type="button" class="btn primary" id="open-compose-log-selection">Open logs</button></div>`, "compose-operation-modal");
    const choices = modalRoot.querySelector(".compose-log-choices");
    const previous = modalRoot.querySelector("#compose-log-previous");
    const next = modalRoot.querySelector("#compose-log-next");
    const open = modalRoot.querySelector("#open-compose-log-selection");
    const summary = modalRoot.querySelector(".compose-log-pages [role=status]");
    const selected = new Set();
    let offset = 0;
    const pageSize = 24;
    function updateSelection() {
      const end = Math.min(targets.length, offset + pageSize);
      summary.textContent = `${offset + 1}–${end} of ${targets.length} · ${selected.size} selected`;
      previous.disabled = offset === 0;
      next.disabled = end === targets.length;
      open.disabled = !selected.size;
      for (const input of choices.querySelectorAll("input")) input.disabled = !input.checked && selected.size >= 12;
    }
    function showPage() {
      choices.innerHTML = targets.slice(offset, offset + pageSize).map((target, index) => `<label><input type="checkbox" value="${index + offset}" ${selected.has(index + offset) ? "checked" : ""}> ${html(target.name)}</label>`).join("");
      updateSelection();
    }
    choices.addEventListener("change", ({ target }) => {
      const index = Number(target.value);
      if (target.checked) selected.add(index);
      else selected.delete(index);
      updateSelection();
    });
    previous.addEventListener("click", () => { offset -= pageSize; showPage(); });
    next.addEventListener("click", () => { offset += pageSize; showPage(); });
    open.addEventListener("click", () => navigateComposeLogs([...selected].map(index => targets[index]), project, service));
    showPage();
  }

  registerActionHandler("Compose operations", ["compose-preview", "compose-apply", "compose-logs"], async (action, { target }) => {
    switch (action) {
      case "compose-preview": return showComposeOperation(target.dataset);
      case "compose-apply": return showComposeOperation(target.dataset, true);
      case "compose-logs": return openComposeLogs(target.dataset);
    }
  });
  registerActionHandler("authentication", ["sign-out"], async (action, { target }) => {
    switch (action) {
      case "sign-out":
        if (target.disabled) return;
        target.disabled = true;
        try { await signOut(); } catch (error) { target.disabled = false; throw error; }
        return;
    }
  });

  document.addEventListener("click", async event => {
    if (!event.target.closest(".log-menu-field")) closeLogMenus();
    if (!event.target.closest(".connection-action-menu")) closeConnectionMenus();
    if (!event.target.closest(".topology-context-menu")) closeTopologyContextMenu();
    const nav = event.target.closest("[data-nav]");
    if (nav) { navigate(nav.dataset.nav); return; }
    const topology = event.target.closest("[data-topology]");
    if (topology) {
      const request = JSON.parse(decodeURIComponent(topology.dataset.topology));
      navigate(`/topology?${new URLSearchParams(request).toString()}`);
      return;
    }
    const selectionCell = event.target.closest(".workload-select-cell");
    if (selectionCell) {
      const selection = event.target.closest("[data-select-workload]");
      if (selection) {
        setWorkloadSelection(selection.dataset.selectWorkload, selection.checked, event.shiftKey);
      } else if (event.shiftKey) {
        const label = event.target.closest(".workload-select-control");
        const checkbox = label?.control;
        if (checkbox) {
          event.preventDefault();
          checkbox.focus({ preventScroll: true });
          setWorkloadSelection(checkbox.dataset.selectWorkload, !checkbox.checked, true);
        }
      }
      return;
    }
    const workload = event.target.closest("[data-workload]");
    if (workload && !event.target.closest("[data-action], input, button, a, select, textarea")) {
      const request = JSON.parse(decodeURIComponent(workload.dataset.workload));
      navigate(`/activity?${activityQuery(request, { view: "overview" })}`);
      return;
    }
    const target = event.target.closest("[data-action]");
    if (!target) return;
    const action = target.dataset.action;
    if (action !== "toggle-connection-menu") closeConnectionMenus();
    if (!investigationsAvailable() && INVESTIGATION_ACTIONS.has(action)) return;
    try {
      const handled = await dispatchAction(action, { target, event });
      if (!handled) console.warn(`Unhandled UI action: ${action}`);
    } catch (error) {
      if (!(error instanceof AuthenticationRequired)) toast(error.message, "error");
      if (action === "test-connection") {
        target.disabled = false;
        target.textContent = "Test";
      }
    }
  });
  document.addEventListener("dblclick", event => {
    const node = event.target.closest?.("[data-topology-node]");
    if (!node || event.target.closest("button, a, input, select, textarea, .topology-attachments")) return;
    event.preventDefault();
    openTopologyNodeView(node);
  });

  document.addEventListener("contextmenu", event => {
    const node = event.target.closest?.("[data-topology-node]");
    if (!node || event.target.closest(".topology-attachments")) {
      closeTopologyContextMenu();
      return;
    }
    event.preventDefault();
    showTopologyContextMenu(node, event.clientX, event.clientY);
  });

  document.addEventListener("scroll", event => {
    closeTopologyContextMenu();
    if (state.route?.path !== "/connections" || event.target.closest?.(".connection-menu")) return;
    const menu = document.querySelector(".connection-registry .connection-menu:not([hidden])");
    if (menu) closeConnectionMenus();
  }, true);
  window.addEventListener("resize", () => {
    closeTopologyContextMenu();
    if (workloadActionMenuOpen() || document.querySelector(".connection-registry .connection-menu:not([hidden])")) closeConnectionMenus(true);
    if (state.route?.path === "/workloads") updateWorkloadWindow();
  });

  document.addEventListener("keydown", event => {
    if (!state.authenticated) return;
    if (document.querySelector("ui-dialog.workload-preview")) return;
    const selection = event.target.closest?.("[data-select-workload]");
    if (selection && event.shiftKey && event.key === " ") {
      event.preventDefault();
      if (!event.repeat) setWorkloadSelection(selection.dataset.selectWorkload, !selection.checked, true);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      showCommandPalette();
      return;
    }
    const topologyMenu = event.target.closest?.(".topology-context-menu");
    if (topologyMenu) {
      const items = [...topologyMenu.querySelectorAll('[role="menuitem"]')];
      const item = event.target.closest('[role="menuitem"]');
      const itemIndex = items.indexOf(item);
      if (event.key === "Escape") {
        event.preventDefault();
        closeTopologyContextMenu(true);
        return;
      }
      if (item && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        let nextIndex = itemIndex;
        if (event.key === "ArrowDown") nextIndex = (itemIndex + 1) % items.length;
        if (event.key === "ArrowUp") nextIndex = (itemIndex - 1 + items.length) % items.length;
        if (event.key === "Home") nextIndex = 0;
        if (event.key === "End") nextIndex = items.length - 1;
        items[nextIndex]?.focus();
        return;
      }
    }
    const topologyNode = event.target.closest?.("[data-topology-node]");
    if (topologyNode && !event.target.closest(".topology-context-menu, .topology-attachments")) {
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        const bounds = topologyNode.getBoundingClientRect();
        showTopologyContextMenu(topologyNode, bounds.left + Math.min(36, bounds.width / 2), bounds.top + Math.min(44, bounds.height), true);
        return;
      }
      if (event.target === topologyNode && event.key === "Enter") {
        event.preventDefault();
        openTopologyNodeView(topologyNode);
        return;
      }
    }
    if (event.key === "Escape" && modalRoot.childElementCount) {
      closeModal();
      return;
    }
    const connectionMenuField = event.target.closest?.(".connection-action-menu");
    if (connectionMenuField) {
      const menu = connectionMenuField.querySelector(".connection-menu");
      const items = [...connectionMenuField.querySelectorAll('[role="menuitem"]')];
      const item = event.target.closest('[role="menuitem"]');
      const itemIndex = items.indexOf(item);
      if (event.key === "Escape" && menu && !menu.hidden) {
        event.preventDefault();
        closeConnectionMenus(true);
        return;
      }
      if (event.target.matches(".connection-menu-trigger") && ["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        toggleConnectionMenu(connectionMenuField, true);
        if (event.key === "ArrowUp") requestAnimationFrame(() => items.at(-1)?.focus());
        return;
      }
      if (item && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        let nextIndex = itemIndex;
        if (event.key === "ArrowDown") nextIndex = (itemIndex + 1) % items.length;
        if (event.key === "ArrowUp") nextIndex = (itemIndex - 1 + items.length) % items.length;
        if (event.key === "Home") nextIndex = 0;
        if (event.key === "End") nextIndex = items.length - 1;
        items[nextIndex]?.focus();
        return;
      }
    }
    if (event.key === "Escape" && document.querySelector(".connection-menu:not([hidden])")) {
      event.preventDefault();
      closeConnectionMenus();
      return;
    }
    const logMenuField = event.target.closest?.(".log-menu-field");
    if (logMenuField) {
      const menu = logMenuField.querySelector(".log-menu");
      const options = [...logMenuField.querySelectorAll(".log-menu-option, .workload-selection-action")].filter(item => !item.hidden && !item.disabled);
      const option = event.target.closest(".log-menu-option, .workload-selection-action");
      const optionIndex = options.indexOf(option);
      const menuSearch = event.target.closest("[data-log-menu-search]");
      if (event.key === "Escape" && menu && !menu.hidden) {
        event.preventDefault();
        closeLogMenus(true);
        return;
      }
      if (menuSearch && ["ArrowDown", "ArrowUp"].includes(event.key) && options.length) {
        event.preventDefault();
        options[event.key === "ArrowDown" ? 0 : options.length - 1]?.focus();
        return;
      }
      if (menuSearch && event.key === "Enter" && options.length) {
        event.preventDefault();
        options[0].click();
        return;
      }
      if (event.target.matches(".log-menu-trigger") && event.key.length === 1 && event.key !== " " && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        toggleLogMenu(logMenuField, true);
        focusLogMenuSearch(logMenuField, event.key);
        return;
      }
      if (event.target.matches(".log-menu-trigger") && ["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        toggleLogMenu(logMenuField, true);
        const selected = options.find(item => item.classList.contains("selected"));
        (selected || options[event.key === "ArrowDown" ? 0 : options.length - 1])?.focus();
        return;
      }
      if (option && options.length && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        let nextIndex = optionIndex;
        if (event.key === "ArrowDown") nextIndex = (optionIndex + 1) % options.length;
        if (event.key === "ArrowUp") nextIndex = (optionIndex - 1 + options.length) % options.length;
        if (event.key === "Home") nextIndex = 0;
        if (event.key === "End") nextIndex = options.length - 1;
        options[nextIndex]?.focus();
        return;
      }
    }
    if (event.key === "Escape" && document.querySelector(".log-menu:not([hidden])")) {
      event.preventDefault();
      closeLogMenus();
      return;
    }
    const workload = event.target.closest?.("[data-workload]");
    const nativeControl = event.target.closest?.("button, a, input, select, textarea, [contenteditable='true']");
    if (workload && !nativeControl && (event.key === "Enter" || event.key === " ")) workload.click();
    const row = event.target.closest?.(".stream-row");
    if (row && !nativeControl && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      selectLogRecord(Number(row.dataset.index));
      return;
    }
    if (!state.stream || routeInfo().path !== "/activity") return;
    const editing = event.target.matches?.("input, textarea, select, [contenteditable='true']");
    const search = document.getElementById("stream-search");
    if (event.key === "Escape" && !editing && state.stream.eventLogPivot) {
      event.preventDefault();
      closeEventLogWindow();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      search?.focus();
      search?.select();
      return;
    }
    if (event.altKey && event.key === "ArrowLeft") {
      event.preventDefault();
      moveLogJump(-1);
      return;
    }
    if (event.altKey && event.key === "ArrowRight") {
      event.preventDefault();
      moveLogJump(1);
      return;
    }
    if (event.target === search && event.key === "Enter") {
      event.preventDefault();
      navigateLogMatch(event.shiftKey ? -1 : 1);
      return;
    }
    if (event.target === search && event.key === "Escape") {
      event.preventDefault();
      search.value = "";
      scheduleActivityRender(true);
      return;
    }
    if (!editing && event.key === "/") {
      event.preventDefault();
      search?.focus();
      return;
    }
    if (!editing && event.key === "?") {
      event.preventDefault();
      setLogToolPanel("shortcuts");
      return;
    }
    if (!editing && event.key === "End") {
      event.preventDefault();
      if (state.stream.eventLogPivot) {
        closeEventLogWindow({ resume: true });
        return;
      }
      const follow = document.getElementById("stream-follow");
      if (follow) follow.checked = true;
      scrollLogToLatest();
    }
  });
  window.addEventListener("hashchange", renderRoute);
  void refreshAuth();
})();
