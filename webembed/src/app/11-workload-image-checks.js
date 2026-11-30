  const WORKLOAD_IMAGE_CHECK_CONCURRENCY = 2;
  const WORKLOAD_IMAGE_SCHEDULE_POLL_MS = 30000;
  const WORKLOAD_IMAGE_SCHEDULE_REVALIDATE_MS = 10 * 60 * 1000;
  const WORKLOAD_IMAGE_SCHEDULE_CONCURRENCY = 4;
  const workloadImageSchedules = new Map();
  let workloadImageSchedulePolling = null;
  let workloadImageScheduleFocusID = "";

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
    const canShowUpdates = !active && matches.some(item => hasRegistryImageUpdate(workloadRegistryImageResult(item)));
    updateFilter.hidden = !showingUpdates && !canShowUpdates;
    panel.hidden = !status && updateFilter.hidden;
    const filterText = showingUpdates ? "Show all workloads" : "Show updates";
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

  function workloadImageScheduleDisclosure() {
    return `<details id="workload-image-schedules" class="workload-image-schedules" hidden>
      <summary>Hourly image checks <span id="workload-image-schedule-count"></span></summary>
      <div class="workload-image-schedule-body">
        <p>Runwake checks public image tags hourly, even when this page is closed. Turning on checks also resumes Runwake auto-updates for enrolled containers.</p>
        <div id="workload-image-schedule-rows"></div>
      </div>
    </details>`;
  }

  function workloadImageScheduleTime(value) {
    return `<time datetime="${html(value)}">${html(formatTime(value, true))}</time>`;
  }

  function workloadImageScheduleRow(connection) {
    const entry = workloadImageSchedules.get(connection.id);
    const status = entry?.status;
    const action = status?.enabled ? "Turn off" : "Turn on";
    const stateLabel = status?.enabled ? (status.running ? "Checking now…" : "On") : "Off";
    const summary = status && [
      stateLabel,
      status.last_checked_at ? `Last check ${workloadImageScheduleTime(status.last_checked_at)}`
        : (status.enabled && !status.running ? "Waiting for first check" : ""),
      status.enabled && status.next_check_at ? `Next check ${workloadImageScheduleTime(status.next_check_at)}` : "",
    ].filter(Boolean).join(" · ");
    return `<div class="workload-image-schedule-row">
      <div class="workload-image-schedule-info">
        <strong><bdi>${html(connection.name)}</bdi></strong>
        <div role="status">${summary || (entry?.loadError ? "Status unavailable" : "Loading…")}</div>
        ${status?.error ? `<div class="workload-image-schedule-error">${html(status.error)}</div>` : ""}
        ${entry?.loadError ? '<div class="workload-image-schedule-error">Could not load hourly checks. Retrying automatically.</div>' : ""}
        ${entry?.saveError ? '<div class="workload-image-schedule-error" role="status">Could not save hourly checks. Try again.</div>' : ""}
      </div>
      ${status ? `<button type="button" class="btn ghost small" data-action="toggle-workload-image-schedule" data-connection="${html(connection.id)}" aria-label="${action} hourly image checks for ${html(connection.name)}" aria-disabled="${Boolean(entry.writing)}">${entry.writing ? "Saving…" : action}</button>` : ""}
    </div>`;
  }

  function visibleWorkloadImageScheduleConnections(includeFocused = false) {
    return state.connections.filter(connection => directDockerConnection(connection)
      && ((includeFocused && connection.id === workloadImageScheduleFocusID)
        || (filterIncludes(state.filters.connection, connection.id)
          && (!state.watchtowerConnectionID || connection.id === state.watchtowerConnectionID))));
  }

  function updateWorkloadImageScheduleControls() {
    const disclosure = document.getElementById("workload-image-schedules");
    if (!disclosure) return;
    const connections = visibleWorkloadImageScheduleConnections(true);
    disclosure.hidden = !connections.length;
    if (!connections.length) return;
    const statuses = connections.map(connection => workloadImageSchedules.get(connection.id)?.status);
    const enabled = statuses.filter(status => status?.enabled).length;
    const count = document.getElementById("workload-image-schedule-count");
    const label = statuses.every(Boolean) ? (connections.length === 1 ? (enabled ? "On" : "Off") : `${enabled} on`) : "";
    if (count.textContent !== label) count.textContent = label;
    if (!disclosure.open) return;
    const rows = document.getElementById("workload-image-schedule-rows");
    const markup = connections.map(workloadImageScheduleRow).join("");
    if (rows.dataset.markup === markup) return;
    const focused = rows.contains(document.activeElement) ? document.activeElement.dataset.connection : "";
    rows.dataset.markup = markup;
    rows.innerHTML = markup;
    if (focused) [...rows.querySelectorAll("button")].find(button => button.dataset.connection === focused)?.focus({ preventScroll: true });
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
    workloadImageScheduleFocusID = "";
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
    // Opening the disclosure prioritizes its visible connections in a fleet-wide queue.
    poll.queue = opened ? new Map([...due, ...poll.queue]) : new Map([...poll.queue, ...due]);
    drainWorkloadImageScheduleReads(poll);
  }

  function startWorkloadImageSchedulePolling() {
    if (state.route?.path !== "/workloads") return;
    stopWorkloadImageSchedulePolling();
    const connections = state.connections.filter(directDockerConnection);
    const revisions = new Map(connections.map(connection => [connection.id, connection.updated_at]));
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
