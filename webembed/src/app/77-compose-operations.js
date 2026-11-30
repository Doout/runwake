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
