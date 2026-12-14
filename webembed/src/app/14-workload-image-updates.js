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
