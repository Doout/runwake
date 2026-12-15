  function overviewFacts(title, rows) {
    const facts = rows.map(([label, value]) => {
      const entries = (Array.isArray(value) ? value : [value]).filter(item => item !== undefined && item !== null && item !== "");
      return entries.length ? `<div><dt>${html(label)}</dt><dd>${entries.map(item => `<span>${html(item)}</span>`).join("")}</dd></div>` : "";
    }).join("");
    return facts ? `<section class="overview-section"><h2>${html(title)}</h2><dl class="overview-facts">${facts}</dl></section>` : "";
  }

  function overviewTime(value) {
    if (!value || String(value).startsWith("0001-") || !Number.isFinite(Date.parse(value))) return "";
    return formatTime(value, true);
  }

  function workloadOverview(request, workload, pending = false, failure = "") {
    const error = failure || state.workloadErrors[request.connection_id];
    if (!workload) {
      const message = error || (pending ? "Looking up workload…" : "This workload was not found on the selected connection.");
      return `<p class="overview-message" role="status">${html(message)}</p>`;
    }
    const docker = workload.docker || {};
    const isContainer = String(workload.kind).toLowerCase() === "container";
    const imageUpdate = workloadImageUpdate(workload);
    const imageComparison = imageUpdate ? "At workload discovery, the local tag pointed to a different image on this Docker host."
      : isContainer ? "No local image change evidence available." : "";
    const registryCheck = workloadRegistryImageResult(workload);
    const registryStatus = workloadRegistryStatus(workload, registryCheck);
    const registryComparison = registryCheck?.status === "update_available"
      ? "New build. The configured tag pointed to a different image for this container’s platform."
      : registryCheck?.status === "current" ? "Tag current. The configured tag matched the running image for this container’s platform."
        : [registryStatus, registryCheck?.detail].filter(Boolean).join(". ");
    const registrySource = registryCheck?.registry_host
      || (registryCheck?.source === "registry" && registryCheck.status !== "unknown" ? "Public registry" : "");
    const imageChecks = overviewFacts("Image checks", [
      ["Image comparison", imageComparison],
      ["Local tag", imageUpdate?.reference],
      ["Container image ID", imageUpdate?.running_id],
      ["Local tag image ID", imageUpdate?.available_id],
      ["Registry check", registryComparison],
      ["Newer published tag", registryCheck?.newer_tag],
      ["Registry source", registrySource],
      ["Checked", overviewTime(registryCheck?.checked_at)],
      ["Running image config ID", registryCheck?.running_id],
      ["Registry image config ID", registryCheck?.registry_id],
    ]);
    const runtime = overviewFacts("Runtime", [
      ["Image", isContainer ? workloadImageReference(workload).reference : workload.images],
      ["Health", docker.health],
      ["Wake manager", docker.wake_manager === "routebell" ? "Routebell" : ""],
      ["Restart policy", docker.restart_policy],
      ["Stop reason", docker.stop_reason === "runwake" && dockerDormantState(workload) === "stopped" ? "Stopped by Runwake" : ""],
      ["Docker runtime error", docker.state_error ? "Reported by the Docker engine" : ""],
      ["Exit code", docker.exit_code],
      ["Termination", docker.oom_killed ? "Out of memory" : ""],
      ["Restarts", workload.restarts],
      ["Created", overviewTime(workload.created_at)],
      ["Started", overviewTime(docker.started_at) || overviewTime(workload.started_at)],
      ["Finished", overviewTime(docker.finished_at)],
      [isContainer ? "Container ID" : "UID", workload.uid],
    ]);
    const placement = isContainer ? overviewFacts("Container configuration", [
      ["Compose project", composeProjectName(workload)],
      ["Compose service", docker.compose_service || workload.labels?.["com.docker.compose.service"]],
      ["Depends on", docker.depends_on],
      ["Hostname", docker.hostname],
      ["Networks", docker.networks?.map(network => network.name)],
      ["Ports", docker.ports?.map(formatDockerPort)],
      ["Mounts", docker.mounts?.map(mount => [mount.name || mount.source, mount.destination].filter(Boolean).join(" → ") + (mount.read_only ? " (read-only)" : ""))],
    ]) : overviewFacts("Workload configuration", [
      ["Namespace", workload.namespace],
      ["Kind", workload.kind],
      ["Containers", workload.containers],
      ["Selector", workload.selector],
      ["Ready", workload.desired ? `${workload.ready || 0} of ${workload.desired}` : ""],
    ]);
    const sample = state.metrics.get(metricKey(workload));
    const readings = sample && !sample.error ? [
      ["CPU", formatCPU(sample)], ["Memory", formatMemory(sample)],
      ["Network received", sample.network_receive_bytes ? formatBytes(sample.network_receive_bytes) : ""],
      ["Processes", sample.pids],
    ].filter(([, value]) => value !== undefined && value !== null && value !== "") : [];
    const measuredAt = overviewTime(sample?.timestamp);
    const metricsURL = `#/activity?${activityQuery(request, { view: "metrics" })}`;
    const routes = workloadRouteLinks(workload);
    const routeSection = routes.length ? `<section class="overview-section overview-routes"><h2>Routes</h2><ul>${routes.map(({ url }) => `<li>${workloadRouteLink(url)}</li>`).join("")}</ul></section>` : "";
    return `${error ? `<p class="overview-message" role="status">Workload details unavailable · ${html(error)}</p>` : ""}
      <section class="overview-usage"><header><h2>Resource usage</h2><a href="${html(metricsURL)}">Live metrics <span aria-hidden="true">→</span></a></header>
      ${readings.length ? `<dl class="overview-readings">${readings.map(([label, value]) => `<div><dt>${html(label)}</dt><dd>${html(value)}</dd></div>`).join("")}</dl>${measuredAt ? `<p>Sampled ${html(measuredAt)}</p>` : ""}` : `<p>${html(sample?.error || "No resource sample available.")}</p>`}
      </section>
      <div class="overview-columns">
        ${runtime || imageChecks ? `<div>${runtime}${imageChecks}</div>` : ""}
        ${placement || routeSection ? `<div>${placement}${routeSection}</div>` : ""}
      </div>`;
  }
