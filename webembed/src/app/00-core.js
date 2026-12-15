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
      return `<svg class="brand-mark" aria-hidden="true" viewBox="0 0 32 32" fill="none" stroke-width="4" stroke-linecap="round">
        <path stroke="#abbfff" d="M4 10C12 -2 18 19 28 6"/>
        <path stroke="#779aff" d="M4 18C12 6 18 27 28 14"/>
        <path stroke="#487bff" d="M4 26C12 14 18 35 28 22"/>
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
