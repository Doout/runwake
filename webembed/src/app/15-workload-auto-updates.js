  const workloadAutoUpdates = new Map();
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
    return `<span class="workload-auto-update-state ${active ? "active" : ""}">${active ? "Auto-update on" : "Auto-update paused"}</span>`;
  }

  function workloadWatchtowerWorker(item) {
    return item.labels?.["io.runwake.update-worker"] === "true"
      || /(?:^|\/)(?:containrrr|nickfedor)\/watchtower(?:[:@]|$)/.test(item.images?.[0] || "");
  }

  function workloadAutoUpdateEnrollmentBlock(item, checkHost = false) {
    if (!item || item.platform !== "docker" || !canManageDockerConnection(item.connection_id)) return "Auto-updates require a direct Docker connection with Manage containers access.";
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
    if (!id || !items.every(item => item.platform === "docker" && item.connection_id === id && /^[a-f0-9]{64}$/.test(item.uid || ""))) return null;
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
    return `<section id="workload-auto-updates" class="fleet-surface" data-connection="${html(connection.id)}" aria-labelledby="automation-heading">
      <header class="fleet-heading"><div><h2 id="automation-heading">Automation</h2>
        <p>Hourly checks find new builds. Runwake replaces only the containers you enroll.</p></div>
        ${resourcePicker("automation-connection", "Automation connection", "Choose a connection", options, connection.id, true)}
      </header>
      <div id="workload-image-schedule-rows" data-connection="${html(connection.id)}"></div>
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
  }

  function workloadAutoUpdateResultLabel(enrollment) {
    const labels = {
      updated: "Updated", failed: "Update failed", skipped: "Skipped",
      blocked: "Blocked", current: "Tag current", pending: "Waiting for a check",
      updating: "Updating…", unavailable: "Unavailable", error: "Update failed",
    };
    return Object.hasOwn(labels, enrollment.status) ? labels[enrollment.status] : "Waiting for a check";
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
          return `<tr><td><span class="fleet-cell" title="${html(name)}"><strong><bdi>${html(name)}</bdi></strong>${item ? "" : " · Outside current inventory"}</span></td>
            <td><code class="fleet-cell" title="${html(reference)}">${html(reference)}</code></td>
            <td>${result}</td>${available ? "" : `<td>${enrollment.last_attempt_at ? workloadImageScheduleTime(enrollment.last_attempt_at) : "—"}</td>`}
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
      ? "At hourly checks, Runwake will replace the named containers when it finds a new build of their current image tag. Expect a service interruption during each replacement."
      : "Hourly checks are off. Runwake will save enrollment as paused. Once hourly checks are on, a new build of the current image tag can replace the named containers and interrupt service.";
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
