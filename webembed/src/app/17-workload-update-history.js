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
