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

  function workloadAutoUpdateDisclosure() {
    const historyOpen = state.route?.params?.get("update_history") === "1";
    const hasDocker = state.connections.some(directDockerConnection);
    return `<details id="workload-auto-updates" class="workload-image-schedules" ${historyOpen ? "open" : ""}>
      <summary>Runwake auto-updates <span data-auto-update-count></span></summary>
      <div class="workload-image-schedule-body">
        ${workloadUpdateHistoryDisclosure(historyOpen)}
        ${hasDocker ? "<p>At hourly image checks, Runwake can replace enrolled containers when a new build of their current tag is available.</p>" : ""}
        <div data-auto-update-rows></div>
      </div>
    </details>`;
  }

  function workloadAutoUpdateResult(enrollment) {
    const labels = {
      updated: "Updated", failed: "Update failed", skipped: "Skipped",
      blocked: "Blocked", current: "Tag current", pending: "Waiting for a check",
      updating: "Updating…", unavailable: "Unavailable", error: "Update failed",
    };
    const label = Object.hasOwn(labels, enrollment.status) ? labels[enrollment.status] : "";
    const time = enrollment.last_attempt_at;
    return [label, time ? workloadImageScheduleTime(time) : "", enrollment.detail ? html(enrollment.detail) : ""]
      .filter(Boolean).join(" · ");
  }

  function workloadAutoUpdateList(connection) {
    const entry = workloadAutoUpdates.get(connection.id);
    const status = entry?.status;
    const observed = new Map(state.workloads.filter(item => item.connection_id === connection.id).map(item => [item.uid, item]));
    const enrolled = Object.entries(status?.enrolled || {}).sort(([idA, a], [idB, b]) =>
      (a.name || observed.get(idA)?.name || idA).localeCompare(b.name || observed.get(idB)?.name || idB));
    const summary = entry?.loadError ? "Could not refresh auto-updates. Runwake will retry." : !status ? "Loading…"
      : !status.available ? status.reason || "Auto-updates unavailable."
      : status.schedule_enabled ? "Hourly checks on" : "Paused because hourly checks are off";
    return `<section class="workload-auto-update-connection">
      <strong><bdi>${html(connection.name)}</bdi></strong>
      <div>${html(summary)}</div>
      ${status && !status.schedule_enabled && (status.available || enrolled.length) ? `<button type="button" class="table-text-action" data-action="show-auto-update-hourly-checks" data-connection="${html(connection.id)}">Manage hourly checks</button>` : ""}
      ${status && !enrolled.length ? "<p>No enrolled containers.</p>" : ""}
      ${enrolled.length ? `<ul class="workload-auto-update-list">${enrolled.map(([id, enrollment]) => {
        const workload = observed.get(id);
        const name = workload?.name || enrollment.name || id.slice(0, 12);
        const result = workloadAutoUpdateResult(enrollment);
        return `<li class="workload-image-schedule-row">
          <div class="workload-image-schedule-info"><strong><bdi>${html(name)}</bdi></strong>${workload ? "" : " · Outside current inventory"}
            <div><code>${html(enrollment.reference)}</code></div>
            ${result ? `<div>${result}</div>` : ""}
          </div>
          <button type="button" class="btn ghost small" data-action="manage-enrolled-auto-update" data-connection="${html(connection.id)}" data-container="${html(id)}" aria-label="Manage auto-updates for ${html(name)}">Manage…</button>
        </li>`;
      }).join("")}</ul>` : ""}
    </section>`;
  }

  function updateWorkloadAutoUpdateControls() {
    const disclosure = document.getElementById("workload-auto-updates");
    if (!disclosure) return;
    const connections = visibleWorkloadImageScheduleConnections();
    const total = connections.reduce((sum, connection) => sum + Object.keys(workloadAutoUpdates.get(connection.id)?.status?.enrolled || {}).length, 0);
    const count = disclosure.querySelector("[data-auto-update-count]");
    const label = total ? `${total.toLocaleString()} enrolled` : "";
    if (count.textContent !== label) count.textContent = label;
    if (!disclosure.open) return;
    const rows = disclosure.querySelector("[data-auto-update-rows]");
    const markup = connections.length ? connections.map(workloadAutoUpdateList).join("")
      : "<p>No Direct Docker connections in the current Workloads view.</p>";
    if (rows.dataset.markup === markup) return;
    const focused = rows.contains(document.activeElement) ? document.activeElement.dataset : null;
    rows.dataset.markup = markup;
    rows.innerHTML = markup;
    if (focused) {
      const next = [...rows.querySelectorAll("[data-action]")].find(button =>
        button.dataset.action === focused.action && button.dataset.connection === focused.connection && button.dataset.container === focused.container);
      (next || disclosure.querySelector("summary")).focus({ preventScroll: true });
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

  function startWorkloadAutoUpdatePolling() {
    stopWorkloadAutoUpdatePolling();
    const connections = state.connections.filter(directDockerConnection);
    const revisions = new Map(connections.map(connection => [connection.id, connection.updated_at]));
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
    requestAnimationFrame(() => {
      const disclosure = document.getElementById("workload-image-schedules");
      if (!disclosure) return;
      workloadImageScheduleFocusID = connectionID;
      disclosure.open = true;
      updateWorkloadImageScheduleControls();
      queueWorkloadImageScheduleReads(visibleWorkloadImageScheduleConnections(true), true);
      disclosure.querySelector("summary").focus();
    });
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
      const reference = workloadAutoUpdateEnrollment(status, item.uid)?.reference || workloadImageReference(item).reference;
      return `<li><bdi>${html(item.name)}</bdi>${reference ? ` <code>${html(reference)}</code>` : ""}${item.platform ? "" : ` · Outside current inventory (<code>${html(item.uid.slice(0, 12))}</code>)`}</li>`;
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
