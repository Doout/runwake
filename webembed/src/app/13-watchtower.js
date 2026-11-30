  // Label-derived configuration only; registry availability and worker flags are not inspected.
  function watchtowerClassification(workload, workers) {
    const labels = workload.labels || {};
    const enable = labels["com.centurylinklabs.watchtower.enable"];
    const scope = labels["com.centurylinklabs.watchtower.scope"] || "";
    if (enable === "false" || labels["com.docker.job.id"]) return "Excluded";
    if (enable !== "true" || !scope) return "Unconfigured";
    if (!workers.some(worker => worker.labels?.["com.centurylinklabs.watchtower.scope"] === scope)) return "Unconfigured";
    if (workload.docker?.state && workload.docker.state !== "running") return "Excluded";
    if (!workload.docker?.state) return "Unconfigured";
    if (labels["com.centurylinklabs.watchtower.monitor-only"] === "true") return "Monitor only";
    return "Enrolled";
  }

  function watchtowerWorkerState(worker) {
    const runtime = worker.docker?.state || "";
    if (runtime === "running") return "Running";
    if (["created", "exited", "dead"].includes(runtime)) return "Stopped";
    return "Unknown";
  }

  function watchtowerPanel() {
    const connection = dockerConnection(state.watchtowerConnectionID);
    if (!connection) return "";
    const items = state.workloads.filter(item => item.connection_id === connection.id && item.platform === "docker");
    const workers = items.filter(item => item.labels?.["io.runwake.update-worker"] === "true" && item.labels?.["com.centurylinklabs.watchtower.scope"]);
    const targets = items.filter(item => !workers.includes(item));
    const observed = state.workloadCachedConnections.has(connection.id);
    const workerRows = workers.map(worker => {
      const scope = worker.labels["com.centurylinklabs.watchtower.scope"];
      const workerState = watchtowerWorkerState(worker);
      const operation = workerState === "Running" ? "stop" : workerState === "Stopped" ? "start" : "";
      const action = operation && canManageDockerConnection(connection.id) && /^[a-f0-9]{64}$/i.test(worker.uid || "")
        ? `<button type="button" class="btn small" data-action="${operation}-docker-container" data-connection="${html(connection.id)}" data-container="${html(worker.uid)}" data-name="${html(worker.name)}">${operation === "stop" ? "Pause worker" : "Resume worker"}</button>` : "";
      return `<li><span><strong>${html(worker.name)}</strong> · ${html(workerState)}<br><small>Scope: ${html(scope)}</small></span>${action}</li>`;
    }).join("");
    const groups = ["Enrolled", "Monitor only", "Excluded", "Unconfigured"].map(label => {
      const matches = targets.filter(item => watchtowerClassification(item, workers) === label);
      return `<details><summary>${label} <span>${matches.length}</span></summary>${matches.length ? `<ul>${matches.slice(0, 100).map(item => `<li>${html(item.name)}${item.labels?.["com.centurylinklabs.watchtower.scope"] ? ` <small>· ${html(item.labels["com.centurylinklabs.watchtower.scope"])}</small>` : ""}</li>`).join("")}</ul>${matches.length > 100 ? `<p>Showing 100 of ${matches.length}; use the workload list to inspect more.</p>` : ""}` : `<p>None observed.</p>`}</details>`;
    }).join("");
    return `<section class="watchtower-panel" aria-labelledby="watchtower-title"><div class="watchtower-heading"><div><h2 id="watchtower-title">Watchtower updates · ${html(connection.name)}</h2><p>Watchtower configuration from the current workload inventory. Refresh to check the latest state.</p></div><button type="button" class="btn ghost small" data-action="close-watchtower">Close</button></div>
      ${!observed ? `<p role="status">Inventory is not yet available for this connection.</p>` : ""}
      ${state.workloadErrors[connection.id] ? `<p role="status">The latest refresh failed; displayed inventory may be stale.</p>` : ""}
      <h3>Update workers</h3>${workers.length ? `<ul class="watchtower-workers">${workerRows}</ul>` : `<p>No scoped Runwake update worker observed on this connection.</p>`}
      ${!canManageDockerConnection(connection.id) ? `<p>To pause or resume a worker here, enable Manage containers on this direct Docker connection.</p>` : ""}
      <div class="watchtower-groups">${groups}</div>
      <p>To enroll a container, set <code>com.centurylinklabs.watchtower.enable=true</code> and set <code>com.centurylinklabs.watchtower.scope</code> to the worker’s scope, then recreate the container. Set <code>com.centurylinklabs.watchtower.monitor-only=true</code> to monitor without updating, or <code>enable=false</code> to exclude it. Pause the worker to stop its update checks.</p>
      <p>Use named volumes or bind mounts for persistent data. Watchtower attaches fresh anonymous volumes when it replaces a container.</p>
      <p>Enrolled means matching labels and a running container; the worker may be stopped. Stopped containers and Docker jobs are excluded. These labels describe configuration, not update availability. Worker options and runtime conditions can affect behavior.</p></section>`;
  }
