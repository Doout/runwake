  function deploymentNodes(exclude = "") {
    return state.connections.filter(node => directDockerConnection(node) && node.access_mode === "manage" && node.id !== exclude);
  }

  function drawDeployments() {
    state.deploymentRouting = null;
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
    const placement = location => [
      connectionName(location.connection_id),
      location.container_id && `Container ${location.container_id}`,
      location.volume_name && `Volume ${location.volume_name}`,
    ].filter(Boolean).join(" · ");
    showModal(`<div class="modal-header"><h2 class="modal-title">${html(item.name)}</h2></div><div class="modal-body">
      <dl class="deployment-facts">${deploymentFact("Last recorded state", deploymentStatus(item))}${deploymentFact("Current node", connectionName(item.connection_id))}${item.container_id ? deploymentFact("Container", item.container_id) : ""}${deploymentFact("Image", item.image)}
      ${deploymentFact("TCP port", item.host_port ? `${item.host_port} → ${item.container_port}` : "Unpublished")}${deploymentFact("Data mount", item.volume_path || "None")}${item.volume_name ? deploymentFact("Volume name", item.volume_name) : ""}
      ${item.route ? `<dt>Stable URL</dt><dd>${deploymentRouteLink(item.route)}</dd>${deploymentFact("Route status", item.route.status)}` : ""}
      ${item.pending ? deploymentFact("Pending placement", placement(item.pending)) : ""}${(item.retained || []).map(location => deploymentFact("Retained placement", placement(location))).join("")}</dl>
      ${item.message ? `<p class="notice">${html(item.message)}</p>` : ""}
      ${item.status === "running" && !deploymentCanMove(item) ? `<p class="hint">${item.route ? "Moving requires an active route, an allowed host port and two managed nodes configured for Routebell." : "Moving requires Manage containers access on the current node and another direct Docker or Podman connection."}</p>` : ""}
      ${item.status === "route_pending" && item.route && !item.pending ? '<button type="button" class="btn small" id="detail-retry-route">Retry route</button><p class="deployment-feedback" role="status"></p>' : ""}
      ${deploymentCanRetire(item) ? '<details class="deployment-more"><summary>More actions</summary><button type="button" class="btn danger small" id="detail-retire">Remove application</button></details>' : ""}
      ${item.container_id ? `<div class="deployment-links"><a href="#/activity?${html(activityQuery(request, {view:"overview"}))}">Open workload</a><a href="#/activity?${html(activityQuery(request))}">Open logs</a></div>` : ""}</div>
      <div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Close</button>${deploymentCanMove(item) ? '<button type="button" class="btn primary" id="detail-move">Move application</button>' : ""}</div>`, "deployment-modal");
    modalRoot.querySelectorAll(".deployment-links a").forEach(link => link.addEventListener("click", closeModal));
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
        if (form.isConnected) feedback.textContent = error.message;
        else if (!(error instanceof AuthenticationRequired)) toast(error.message, "error");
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

  function showDeploymentCreate() {
    const nodes = deploymentNodes();
    if (!nodes.length) return;
    const routing = state.deploymentRouting;
    const form = deploymentForm("Deploy application", `
      <label>Application name<input autofocus class="field" name="name" required maxlength="63" pattern="[a-z0-9][a-z0-9\\-]*" title="Use lowercase letters, digits and hyphens." placeholder="e.g. web"></label>
      <label>Public image<input class="field" name="image" required placeholder="e.g. nginx:alpine" spellcheck="false"></label>
      ${deploymentPicker(nodes, "Deployment node")}
      ${routing ? `<div><label class="deployment-route-choice"><input type="checkbox" name="publish_route" aria-describedby="deployment-route-hint"> Publish a stable URL</label><p class="hint" id="deployment-route-hint"></p><output class="deployment-url-preview" id="deployment-route-preview"></output></div>` : ""}
      <details><summary>Ports, storage and environment</summary><div class="deployment-options">
        <fieldset class="deployment-ports"><legend>Published TCP port</legend><label>Host port<input type="number" class="field" name="host_port" min="1" max="65535"></label><label>Container port<input type="number" class="field" name="container_port" min="1" max="65535"></label></fieldset><p class="hint">Publishing a port makes it available on the host’s network interfaces. ${routing ? "Check firewall access on the deployment node." : "Configure external routes and firewall access separately."}</p>
        <label>Data volume mount path<input class="field" name="volume_path" placeholder="/data" spellcheck="false"></label>
        <div><div id="deployment-variables"></div><button class="btn small" type="button" id="add-variable">Add environment variable</button></div>
      </div></details>`, "Deploy");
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
        hint.textContent = !eligible ? "Choose a node configured for Routebell to publish a URL." : publish ? `Publish a host port from ${routing.port_min} to ${routing.port_max} and enter the application’s container port.` : "Routebell keeps the same address when you move this application.";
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
      if (fields.volume_path.value.trim()) payload.volume_path = fields.volume_path.value.trim();
      if (fields.host_port.value || fields.container_port.value) {
        if (!fields.host_port.value || !fields.container_port.value) throw new Error("Enter both the host port and the container port.");
        payload.host_port = Number(fields.host_port.value);
        payload.container_port = Number(fields.container_port.value);
      }
      let item;
      try { item = await api("/api/v1/deployments", {method:"POST", body:JSON.stringify(payload)}); }
      finally { void refreshDeploymentList(); }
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
      ${item.volume_path ? "<p>Named data volumes remain on their nodes.</p>" : hasContainers ? "<p>Removing containers discards files in their writable layers.</p>" : ""}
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
        ${retained.length ? `<p>Data volumes retained on their nodes</p><dl class="deployment-facts">${retained.map(location => deploymentFact(connectionName(location.connection_id), location.volume_name)).join("")}</dl>` : "<p>The application has been removed.</p>"}</div>
        <div class="modal-footer"><button type="button" class="btn" data-action="close-modal">Close</button></div>`, "deployment-modal");
    });
  }
