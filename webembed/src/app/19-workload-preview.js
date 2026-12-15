  let activeWorkloadPreview = null;

  function closeWorkloadPreview() {
    activeWorkloadPreview?.api.close();
  }

  function openWorkloadPreview(request, trigger) {
    if (modalRoot.childElementCount) return;
    closeWorkloadPreview();
    const item = state.workloads.find(workload => matchesWorkloadRequest(workload, request));
    const dialog = document.createElement("ui-dialog");
    dialog.className = "workload-preview";
    dialog.innerHTML = workloadPreviewMarkup(request, item);
    activeWorkloadPreview = dialog;
    let cancelLogs;
    dialog.addEventListener("openchange", event => {
      if (event.detail.value) return;
      cancelLogs?.();
      if (activeWorkloadPreview === dialog) activeWorkloadPreview = null;
    });
    dialog.addEventListener("openchangecomplete", event => {
      if (event.detail.value) return;
      dialog.remove();
      if (activeWorkloadPreview || modalRoot.childElementCount || state.route?.path !== "/workloads") return;
      // Inventory refreshes can replace a virtualized row while its dialog is open.
      const row = trigger.isConnected ? null : [...document.querySelectorAll(".workload-table [data-metric-key]")]
        .find(candidate => candidate.dataset.metricKey === metricKey(request));
      const target = trigger.isConnected ? trigger : row?.querySelector('[data-action="open-workload-preview"]');
      (target || document.getElementById("workload-search"))?.focus({ preventScroll: true });
    });
    document.body.append(dialog);
    dialog.open = true;
    if (item) cancelLogs = openInspectionLogPreview(request, snapshot => {
      if (activeWorkloadPreview === dialog) renderWorkloadPreviewLogs(dialog, snapshot);
    });
  }

  function workloadPreviewMarkup(request, item) {
    const overview = `#/activity?${html(activityQuery(request, { view: "overview" }))}`;
    const scope = [item?.kind || request.kind, item?.connection || connectionName(request.connection_id), request.topology_project || request.namespace].filter(Boolean).join(" / ");
    return `<ui-dialog-backdrop class="preview-backdrop" hidden></ui-dialog-backdrop>
      <ui-dialog-content class="preview-panel" initial-focus="ui-dialog-close button" hidden>
        <header class="preview-toolbar">
          <ui-dialog-description title="${html(scope)}">${workloadIcon(item?.platform === "docker" ? "cluster" : "layers")}${html(scope)}</ui-dialog-description>
          <a href="${overview}">Overview ${workloadIcon("deployment")}</a>
          <ui-dialog-close><button type="button" class="btn ghost icon-button" aria-label="Close preview" title="Close preview (Esc)">${activityIcon("M6 6l12 12M18 6 6 18")}</button></ui-dialog-close>
        </header>
        <section class="preview-summary">
          <ui-dialog-title>${html(request.name)}</ui-dialog-title>
          ${item ? workloadPreviewFacts(item) : '<p role="status">This workload is no longer in the inventory.</p>'}
        </section>
        <section class="preview-console" aria-label="Recent logs">
          <header>${workloadIcon("logs")}<h2>Recent logs</h2>
            <span class="preview-count"></span>
            <a href="#/activity?${html(activityQuery(request))}">Full logs ${workloadIcon("deployment")}</a>
          </header>
          <div class="preview-message" role="status">${item ? "Loading recent logs…" : "Logs unavailable"}</div>
          <div class="preview-lines mono" role="region" aria-label="Log output" tabindex="0" hidden></div>
        </section>
      </ui-dialog-content>`;
  }

  function workloadPreviewFacts(item) {
    const docker = item.platform === "docker";
    const stateText = workloadStateText(item);
    const lifecycle = workloadLifecycleBucket(item);
    const health = lifecycle === "running" ? item.docker?.health : "";
    const status = health && !stateText.toLowerCase().includes(health.toLowerCase()) ? `${stateText} · ${health}` : stateText;
    const evidence = docker ? dockerWorkloadStateDetail(item) : item.desired ? `${item.ready || 0}/${item.desired} ready` : "";
    const images = docker ? [workloadImageReference(item).reference].filter(Boolean) : item.images || [];
    const routes = workloadRouteLinks(item);
    const key = metricKey(item);
    const inactive = docker && ["dormant", "terminal"].includes(lifecycle);
    const metric = workloadInventoryMetric(key, inactive);
    return `<div class="preview-state">
        <span class="workload-state-label ${statusBucket(item)}">${html(status)}</span>
        ${evidence && !status.includes(evidence) ? `<span>${html(evidence)}</span>` : ""}
      </div>
      <dl class="preview-location">
        ${images.length ? `<dt>${images.length > 1 ? "Images" : "Image"}</dt><dd>${images.map(image => `<code>${html(image)}</code>`).join("")}</dd>` : ""}
        ${routes.length ? `<dt>${routes.length > 1 ? "Routes" : "Route"}</dt><dd>${routes.map(({ url }) => workloadRouteLink(url, true)).join("")}</dd>` : ""}
      </dl>
      <dl class="preview-metrics" data-metric-key="${html(key)}"${inactive ? ' data-workload-metric-inactive="true"' : ""}>
        <div><dt>CPU</dt><dd data-metric-cell="cpu">${metricCPUCell(metric)}</dd></div>
        <div><dt>Memory</dt><dd data-metric-cell="memory">${metricMemoryCell(metric)}</dd></div>
        <div><dt>Restarts</dt><dd>${html(item.restarts ?? 0)}</dd></div>
      </dl>`;
  }

  function renderWorkloadPreviewLogs(dialog, { status, lines }) {
    const output = dialog.querySelector(".preview-lines");
    const message = dialog.querySelector(".preview-message");
    if (!lines.length) {
      message.textContent = status === "unavailable" ? "Couldn’t load recent logs. Try opening full logs." : "No recent log output";
      return;
    }
    message.hidden = true;
    output.hidden = false;
    dialog.querySelector(".preview-count").textContent = status === "unavailable" ? "Partial output"
      : `${lines.length} ${lines.length === 1 ? "line" : "lines"}`;
    for (const { timestamp, text, source, level } of lines) {
      const row = document.createElement("div");
      const time = document.createElement("time");
      if (timestamp) {
        time.dateTime = timestamp;
        time.title = formatTime(timestamp, true);
        time.textContent = formatTime(timestamp);
      }
      const entry = document.createElement("span");
      if (source) {
        const origin = document.createElement("bdi");
        origin.textContent = source;
        entry.append(origin, " ");
      }
      if (level === "warning" || level === "error") {
        row.dataset.level = level;
        const severity = document.createElement("strong");
        severity.textContent = level === "warning" ? "WARN" : "ERROR";
        entry.append(severity, " ");
      }
      entry.append(text);
      row.append(time, entry);
      output.append(row);
    }
    output.scrollTop = output.scrollHeight;
  }
