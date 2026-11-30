  let workloadUpdateHistory = null;

  const updateHistoryOutcomes = {
    running: ["In progress", "info"],
    updated: ["Updated", "good"],
    failed: ["Failed", "bad"],
    rolled_back: ["Rolled back", "warn"],
    incomplete: ["Recovery incomplete", "bad"],
    interrupted: ["Interrupted", "warn"],
  };

  function updateHistoryConnections() {
    return state.connections.filter(directDockerConnection).sort((a, b) => a.name.localeCompare(b.name));
  }

  function updateHistoryFilters(params) {
    const requested = params?.get("history_connection") || "";
    return {
      connection: updateHistoryConnections().some(connection => connection.id === requested) ? requested : "",
      failures: params?.get("history_failures") === "1",
    };
  }

  function updateHistoryReturnPath({ connection, failures }) {
    const params = new URLSearchParams({ update_history: "1" });
    if (connection) params.set("history_connection", connection);
    if (failures) params.set("history_failures", "1");
    return `/workloads?${params}`;
  }

  function writeUpdateHistoryRoute(filters, open) {
    const params = state.route.params;
    for (const [key, value] of [["update_history", "1"], ["history_connection", filters.connection], ["history_failures", filters.failures ? "1" : ""]]) {
      if (open && value) params.set(key, value);
      else params.delete(key);
    }
    const query = params.toString();
    const hash = `#/workloads${query ? `?${query}` : ""}`;
    if (location.hash !== hash) history.replaceState(history.state, "", hash);
  }

  function workloadUpdateHistoryDisclosure(open) {
    const { connection, failures } = updateHistoryFilters(state.route?.params);
    const options = [["all", "All connections"], ...updateHistoryConnections().map(item => [`connection:${item.id}`, item.name])];
    const picker = resourcePicker("update-history-connection", "History connection", "All connections", options,
      connection ? `connection:${connection}` : "all");
    return `<details id="workload-update-history" class="workload-update-history" ${open ? "open" : ""}>
      <summary>Update history</summary>
      <div class="update-history-controls">
        ${picker}
        <label class="update-history-failure-filter"><input type="checkbox" data-update-history-failures ${failures ? "checked" : ""}>Failures only</label>
        <button type="button" class="btn ghost small" data-update-history-refresh>Refresh history</button>
      </div>
      <div class="update-history-results" role="region" aria-label="Update attempts" tabindex="0" hidden>
        <ol class="update-history-list" role="list"></ol>
      </div>
      <div class="update-history-footer">
        <p data-update-history-notice role="status"></p>
        <button type="button" class="btn ghost small" data-update-history-more hidden>Load more</button>
      </div>
    </details>`;
  }

  function updateHistoryDigestSummary(digest) {
    if (!digest) return "Unknown";
    const shortened = /^(\w+:)([a-f\d]{12})[a-f\d]+$/i.exec(digest);
    return shortened ? `${shortened[1]}${shortened[2]}…` : digest;
  }

  function updateHistoryDigestLabel(type) {
    if (type === "oci_config_digest") return "config digest";
    if (type === "docker_image_id") return "Docker image ID";
    return "digest";
  }

  function updateHistoryAttemptRow(attempt, returnPath) {
    const [label, tone] = Object.hasOwn(updateHistoryOutcomes, attempt.outcome)
      ? updateHistoryOutcomes[attempt.outcome] : ["Unknown outcome", "other"];
    const name = attempt.workload_name || attempt.container_id?.slice(0, 12) || "Unknown container";
    const logs = updateHistoryLogsLink(attempt, returnPath);
    const hasDigest = attempt.previous_digest || attempt.attempted_digest;
    return `<li class="update-history-attempt" tabindex="-1">
      <div class="update-history-attempt-header">
        <strong><bdi>${html(name)}</bdi></strong>
        <span class="status ${tone}">${label}</span>
      </div>
      <div class="update-history-attempt-meta">
        <time datetime="${html(attempt.started_at)}">${html(formatTime(attempt.started_at, true))}</time>
        <bdi>${html(attempt.connection_name || attempt.connection_id)}</bdi>
        ${attempt.compose_project ? `<bdi>Compose: ${html(attempt.compose_project)}</bdi>` : ""}
        ${attempt.connection_current === false ? "<span>Connection no longer current</span>" : ""}
      </div>
      ${attempt.reference ? `<div class="update-history-reference"><code>${html(attempt.reference)}</code></div>` : ""}
      ${hasDigest ? `<details class="update-history-digests">
        <summary aria-label="Image digests"><code>${html(updateHistoryDigestSummary(attempt.previous_digest))}</code> <span aria-hidden="true">→</span> <code>${html(updateHistoryDigestSummary(attempt.attempted_digest))}</code></summary>
        <dl>
          <dt>Previous ${updateHistoryDigestLabel(attempt.previous_digest_type)}</dt><dd><code>${html(attempt.previous_digest || "Unknown")}</code></dd>
          <dt>Attempted ${updateHistoryDigestLabel(attempt.attempted_digest_type)}</dt><dd><code>${html(attempt.attempted_digest || "Unknown")}</code></dd>
        </dl>
      </details>` : ""}
      ${attempt.detail ? `<p class="update-history-detail">${html(attempt.detail)}</p>` : ""}
      ${logs ? `<a class="update-history-logs table-text-action" href="${html(logs)}" aria-label="View logs for ${html(name)}">View logs</a>`
        : '<span class="update-history-logs">Logs unavailable</span>'}
    </li>`;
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

  function updateHistoryNotice(section, page, failures) {
    const notice = section.querySelector("[data-update-history-notice]");
    const more = section.querySelector("[data-update-history-more]");
    const refresh = section.querySelector("[data-update-history-refresh]");
    notice.textContent = page.error || (page.request ? "Loading update history…" : !page.loaded ? ""
      : !page.attempts.length ? (failures ? "No failed update attempts." : "No scheduled update attempts.")
      : `${page.attempts.length.toLocaleString()} ${page.attempts.length === 1 ? "attempt" : "attempts"} shown`);
    notice.classList.toggle("workload-image-schedule-error", Boolean(page.error));
    more.hidden = !page.cursor;
    more.setAttribute("aria-disabled", String(Boolean(page.request)));
    refresh.setAttribute("aria-disabled", String(Boolean(page.request)));
  }

  function showUpdateHistoryRows(section, page) {
    const list = section.querySelector(".update-history-list");
    list.innerHTML = page.attempts.map(attempt => updateHistoryAttemptRow(attempt, page.path)).join("");
    list.parentElement.hidden = !page.attempts.length;
    list.parentElement.scrollTop = 0;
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
    if (append) query.set("cursor", page.cursor);
    page.error = "";
    page.request = controller;
    updateHistoryNotice(section, page, filters.failures);
    try {
      const result = await api(`/api/v1/docker/update-history?${query}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!append) page.attempts = [];
      const previous = new Set(page.attempts.map(attempt => attempt.id));
      const added = (result.attempts || []).filter(attempt => !previous.has(attempt.id));
      page.attempts.push(...added);
      page.cursor = result.next_cursor || "";
      page.loaded = true;
      if (!append) {
        showUpdateHistoryRows(section, page);
        return;
      }
      const list = section.querySelector(".update-history-list");
      const oldLast = list.lastElementChild;
      list.insertAdjacentHTML("beforeend", added.map(attempt => updateHistoryAttemptRow(attempt, page.path)).join(""));
      list.parentElement.hidden = !page.attempts.length;
      if (!page.cursor && document.activeElement === section.querySelector("[data-update-history-more]")) {
        (oldLast?.nextElementSibling || list.lastElementChild)?.focus();
      }
    } catch (error) {
      if (controller.signal.aborted || error instanceof AuthenticationRequired) return;
      page.error = append ? "Could not load more attempts. Try Load more again." : "Could not load update history. Use Refresh history to try again.";
    } finally {
      if (!controller.signal.aborted) {
        page.request = null;
        updateHistoryNotice(section, page, filters.failures);
      }
    }
  }

  function bindWorkloadUpdateHistory() {
    const disclosure = document.getElementById("workload-auto-updates");
    const section = document.getElementById("workload-update-history");
    if (!section) return;
    const filters = updateHistoryFilters(state.route.params);
    let visible = false;
    const toggle = () => {
      const open = disclosure.open && section.open;
      if (!section.isConnected || open === visible) return;
      visible = open;
      writeUpdateHistoryRoute(filters, open);
      if (!open) {
        clearWorkloadUpdateHistory();
        return;
      }
      if (workloadUpdateHistory?.loaded && workloadUpdateHistory.path === updateHistoryReturnPath(filters)) {
        showUpdateHistoryRows(section, workloadUpdateHistory);
        updateHistoryNotice(section, workloadUpdateHistory, filters.failures);
      } else {
        void loadWorkloadUpdateHistory(section, filters);
      }
    };
    const applyFilters = () => {
      if (!visible) return;
      writeUpdateHistoryRoute(filters, true);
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
    section.querySelector("[data-update-history-failures]").addEventListener("change", ({ target }) => {
      filters.failures = target.checked;
      applyFilters();
    });
    section.querySelector("[data-update-history-refresh]").addEventListener("click", () => void loadWorkloadUpdateHistory(section, filters));
    section.querySelector("[data-update-history-more]").addEventListener("click", () => void loadWorkloadUpdateHistory(section, filters, true));
    disclosure.addEventListener("toggle", toggle);
    section.addEventListener("toggle", toggle);
    toggle();
  }
