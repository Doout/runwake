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
