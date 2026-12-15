  function workloadDiscoveryConnections() {
    if (workloadArea() === "automation") {
      const connection = workloadAutomationConnection();
      return connection ? [connection] : [];
    }
    return state.watchtowerConnectionID ? state.connections.filter(connection => connection.id === state.watchtowerConnectionID) : state.connections;
  }

  async function renderWorkloads() {
    cancelWorkloadImageCheckOnFilterChange();
    const renderID = ++state.workloadRenderID;
    stopWorkloadStream();
    state.workloadRefreshing = false;
    state.workloadRefreshScope = [];
    state.workloadStreamTotal = 0;
    state.workloadStreamCompleted = 0;
    state.workloadDiscovered = 0;
    try {
      await loadConnections();
      if (renderID !== state.workloadRenderID || state.route?.path !== "/workloads") return;
      if (["history", "deployments"].includes(workloadArea())) {
        drawWorkloads();
        return;
      }
      const available = new Set(state.connections.map(connection => connection.id));
      state.workloads = state.workloads.filter(item => available.has(item.connection_id));
      for (const id of state.workloadCachedConnections) {
        if (!available.has(id)) state.workloadCachedConnections.delete(id);
      }
      for (const id of state.workloadPendingConnections) {
        if (!available.has(id)) state.workloadPendingConnections.delete(id);
      }
      for (const id of state.workloadObservedAt.keys()) {
        if (!available.has(id)) state.workloadObservedAt.delete(id);
      }
      for (const id of state.workloadRoutebell.keys()) {
        if (!available.has(id)) state.workloadRoutebell.delete(id);
      }
      const discoveryConnections = workloadDiscoveryConnections();
      const uncachedConnections = discoveryConnections
        .map(connection => connection.id)
        .filter(id => !state.workloadCachedConnections.has(id));
      if (uncachedConnections.length) await loadCachedWorkloads(uncachedConnections);
    } catch (error) {
      if (error instanceof AuthenticationRequired) return;
      if (renderID !== state.workloadRenderID) return;
      state.workloadRefreshing = false;
      throw error;
    }
    if (renderID !== state.workloadRenderID || state.route?.path !== "/workloads") return;
    const discoveryConnections = workloadDiscoveryConnections();
    const missingConnections = discoveryConnections
      .map(connection => connection.id)
      .filter(id => !state.workloadCachedConnections.has(id) || state.workloadPendingConnections.has(id));
    state.workloadRefreshing = missingConnections.length > 0;
    state.workloadRefreshScope = missingConnections;
    const pollConnections = workloadArea() === "automation" ? discoveryConnections : state.connections.filter(directDockerConnection);
    startWorkloadImageSchedulePolling(pollConnections);
    startWorkloadAutoUpdatePolling(pollConnections);
    drawWorkloads();
    if (workloadArea() === "inventory") {
      loadWorkloadRoutebell(discoveryConnections.filter(connection => !missingConnections.includes(connection.id)));
    }
    if (!state.connections.length) {
      state.workloadRefreshing = false;
      updateWorkloadView();
      return;
    }
    if (missingConnections.length) {
      startWorkloadStream(renderID, true, missingConnections);
    } else if (workloadArea() === "inventory" && !state.metrics.size && discoveryConnections.length) {
      loadWorkloadMetrics(renderID, state.watchtowerConnectionID ? [state.watchtowerConnectionID] : []);
    }
  }

  function refreshWorkloads(connectionFilter = [], { afterMutation = false } = {}) {
    if (state.workloadRefreshing && !afterMutation) return;
    let connectionIDs = filterValues(connectionFilter);
    if (state.workloadRefreshing && connectionIDs.length) {
      const currentScope = filterValues(state.workloadRefreshScope);
      connectionIDs = currentScope.length ? [...new Set([...currentScope, ...connectionIDs])] : [];
    }
    const targetConnectionIDs = connectionIDs.length
      ? connectionIDs
      : state.connections.map(connection => connection.id);
    for (const id of targetConnectionIDs) state.workloadPendingConnections.add(id);
    const renderID = ++state.workloadRenderID;
    stopWorkloadStream();
    state.workloadRefreshing = true;
    state.workloadRefreshScope = connectionIDs;
    state.workloadStreamTotal = 0;
    state.workloadStreamCompleted = 0;
    state.workloadDiscovered = 0;
    if (connectionIDs.length) {
      state.workloadErrors = { ...state.workloadErrors };
      for (const id of connectionIDs) delete state.workloadErrors[id];
    } else {
      state.workloadErrors = {};
    }
    updateWorkloadView();
    if (!state.connections.length) {
      state.workloadRefreshing = false;
      state.workloadRefreshScope = [];
      updateWorkloadView();
      return;
    }
    startWorkloadStream(renderID, true, connectionIDs);
  }

  function workloadArea(params = state.route?.params) {
    if (params?.get("update_history") === "1") return "history";
    if (params?.get("view") === "deployments") return "deployments";
    return params?.get("view") === "automation" ? "automation" : "inventory";
  }

  function workloadIcon(name) {
    const paths = {
      inventory: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
      deployments: "M4 15v5h16v-5M12 15V3M6 9l6-6 6 6",
      history: "M3 4v6h6M3 10a9 9 0 1 1 2 8M12 7v5l3 2",
      automation: "M13 2 4 14h7l-1 8 10-13h-8z",
      save: "M6 3h12v18l-6-4-6 4Z",
      refresh: "M20 10a8 8 0 1 0-1 7M20 4v6h-6",
      add: "M5 12h14M12 5v14",
      more: "M5 12h.1M12 12h.1M19 12h.1",
      filter: "M3 7h4m4 0h10M3 17h10m4 0h4M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0m6 10a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
      logs: "M4 5h16v14H4zM8 9l3 3-3 3m5 0h3",
      preview: "M4 5h16v14H4zM13 5v14M16 9h1m-1 3h1m-1 3h1",
      layers: "M2 7l10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5",
      node: "M3 4h18v16H3ZM3 12h18M7 8h1m-1 8h1",
      cluster: "M12 2l9 5v10l-9 5-9-5V7ZM3 7l9 5 9-5M12 12v10",
      topology: "M9 2h6v5H9ZM2 16h6v5H2Zm14 0h6v5h-6ZM12 7v5M5 16v-4h14v4",
      deployment: "M4 12h16M14 6l6 6-6 6",
    };
    return `<svg class="workload-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${name === "more" ? 4 : 1.7}" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
  }

  function workloadAreaNavigation(area, actions = "") {
    const links = [
      ["inventory", "Inventory", "/workloads"],
      ["deployments", "Deployments", "/workloads?view=deployments"],
      ["history", "Update history", "/workloads?update_history=1"],
      ["automation", "Automation", "/workloads?view=automation"],
    ];
    return `<header class="workload-area-header">
      <div class="workload-heading">
        <h1 class="page-title">Workloads</h1>
        ${area === "inventory" ? `<div id="workload-result-state">${workloadResultState()}</div>` : ""}
        ${actions}
      </div>
      <nav class="workload-area-nav" aria-label="Workloads views">${links.map(([key, title, path]) =>
        `<a href="#${path}" ${area === key ? 'aria-current="page"' : ""}>${workloadIcon(key)}${title}</a>`).join("")}</nav>
    </header>`;
  }

  function drawWorkloads() {
    const area = workloadArea();
    if (area === "deployments") return drawDeployments();
    if (area !== "inventory") {
      shell(`<section class="page workload-management-page">
        ${workloadAreaNavigation(area)}
        ${area === "history" ? workloadUpdateHistoryView() : workloadAutomationView()}
      </section>`, "workloads");
      if (area === "history") bindWorkloadUpdateHistory();
      else bindWorkloadAutomation();
      return;
    }
    pruneWorkloadImageCheckResults();
    const filters = state.filters;
    const namespaces = [...new Set(state.workloads.map(item => item.namespace).filter(Boolean))].sort();
    const matches = filteredWorkloads();
    const filtered = workloadImageUpdateView(matches);
    setWorkloadViewItems(filtered);
    if (state.workloadReturnScope !== JSON.stringify([filters, state.workloadBrowseMode, state.watchtowerConnectionID])) state.workloadWindowScrollTop = 0;
    const body = `
      <section class="page workloads-page" aria-busy="${state.workloadRefreshing}">
        ${workloadAreaNavigation(area, state.connections.length ? `<button type="button" class="btn primary workload-add" data-action="add-connection">${workloadIcon("add")}Add connection</button>` : "")}
        <div id="watchtower-panel">${watchtowerPanel()}</div>
        <div id="workload-errors">${workloadErrorNotice()}</div>
        <div id="metrics-availability">${metricsAvailability()}</div>
        ${state.connections.length ? `
          <div id="workload-inventory-status">${workloadInventoryStatus()}</div>
          ${savedWorkloadViews()}
          <div class="workload-toolbar">
            <div class="search-wrap"><label class="sr-only" for="workload-search">Search workloads</label><input id="workload-search" class="field" type="search" placeholder="Search" value="${html(filters.search)}"></div>
            <button class="btn workload-filter-toggle" type="button" id="workload-filter-toggle" aria-controls="workload-filter-grid" aria-expanded="false">${workloadIcon("filter")}<span class="workload-filter-label">Filters</span><span id="workload-filter-count" class="workload-filter-count" ${workloadActiveFilterCount() ? "" : "hidden"}>${html(workloadActiveFilterCount())}</span></button>
            <button type="button" id="workload-image-update-filter" class="btn workload-update-filter" data-action="toggle-workload-image-updates" aria-pressed="false" hidden>Updates available</button>
            <div class="workload-header-actions">
              <button type="button" class="btn workload-header-action" data-action="save-workload-view" aria-label="Save workload view" title="Save workload view">${workloadIcon("save")}</button>
              <button type="button" id="refresh-workloads" class="btn workload-header-action" data-action="refresh-workloads" aria-label="${html(workloadRefreshTitle())}" title="${html(workloadRefreshTitle())}" ${state.workloadRefreshing ? "disabled" : ""}>${workloadIcon("refresh")}</button>
              <details id="workload-more-options" class="workload-more-options" hidden><summary class="btn workload-header-action" aria-label="More options" title="More options">${workloadIcon("more")}</summary><div class="workload-more-options-menu"><button type="button" id="check-workload-images" data-action="check-workload-images" aria-describedby="workload-image-check-reason">Check images</button><span id="workload-image-check-reason"></span></div></details>
            </div>
          </div>
          <div class="workload-filter-grid" id="workload-filter-grid" hidden>
            ${renderWorkloadFilterMenu("connection-filter", "connection", "Connection", [{ value: "", label: "All connections" }, ...state.connections.map(connection => ({ value: connection.id, label: connection.name }))], filters.connection, true)}
            ${renderWorkloadFilterMenu("namespace-filter", "namespace", "Namespace", [{ value: "", label: "All namespaces" }, ...namespaces.map(namespace => ({ value: namespace, label: namespace }))], filters.namespace, true)}
            ${renderWorkloadFilterMenu("status-filter", "status", "State", [{ value: "", label: "Any state" }, { value: "good", label: "Ready" }, { value: "warn", label: "Needs attention" }, { value: "bad", label: "Failed" }, { value: "other", label: "Other" }], filters.status)}
            <button id="workload-filter-clear" type="button" class="workload-filter-reset" data-action="clear-filters" ${workloadActiveFilterCount() ? "" : "hidden"}>Clear filters</button>
          </div>
          <div id="workload-image-check" class="workload-image-check">
            <span id="workload-image-check-status" role="status" aria-live="polite"></span>
          </div>
          ` : ""}
        <span id="workload-selection-announcement" class="sr-only" role="status" aria-live="polite"></span><div id="workload-content">${workloadContent(filtered)}</div>
      </section>`;
    shell(body, "workloads");
    rememberWorkloadSelectionMarkup();
    bindWorkloadControls();
    updateNamespaceOptions();
    updateWorkloadImageCheckControls(matches);
    updateWorkloadAutoUpdateControls();
  }

  function savedWorkloadViews() {
    const views = (state.personal.views || []).filter(item => item.kind === "workloads");
    if (!views.length) return "";
    return `<div class="saved-view-strip" aria-label="Saved workload views"><span>Saved views</span><div>${views.map(view => `<button type="button" class="saved-view-button" data-action="apply-saved-view" data-id="${html(view.id)}">${html(view.name)}</button>`).join("")}</div><button type="button" class="btn ghost small" data-action="manage-saved-views">Manage</button></div>`;
  }

  function workloadSelectionBar() {
    const selectedItems = selectedWorkloadItems();
    const selected = selectedItems.length;
    if (!selected) return "";
    const { count, hidden } = workloadSelectionLabels(selectedItems);
    const summary = `${count}${hidden}`;
    const everySelectionIsManageable = selected === state.selectedWorkloads.size
      && selectedItems.every(item => !managedDeploymentID(item) && item.platform === "docker" && item.uid && canManageDockerConnection(item.connection_id));
    const includesDocker = selectedItems.some(item => item.platform === "docker");
    const overLimit = selected > WORKLOAD_SELECTION_LIMIT;
    const disabled = overLimit ? "disabled" : "";
    const containerLabel = selected === 1 ? "container" : "containers";
    const runtimeActions = everySelectionIsManageable
      ? `<button type="button" class="workload-selection-action" data-action="restart-selected-containers" ${disabled}>Restart ${containerLabel}…</button>`
      : includesDocker ? `<span class="workload-selection-note">${selectedItems.some(managedDeploymentID) ? "Manage deployed applications in Deployments." : "Runtime actions require managed Docker containers only."}</span>` : "";
    return `<div class="log-menu-field workload-selection-bar"><button type="button" class="log-menu-trigger table-text-action workload-selection-trigger" data-action="toggle-log-menu" aria-haspopup="dialog" aria-controls="workload-selection-menu" aria-expanded="false" aria-label="${summary}" title="${summary}"><span>${selected.toLocaleString()} selected${hidden}</span><span class="log-menu-chevron" aria-hidden="true"></span></button><div id="workload-selection-menu" class="log-menu workload-selection-menu" role="dialog" aria-label="Selected workload actions" hidden><div class="workload-selection-heading">${summary}</div><div class="workload-selection-actions"><button type="button" class="workload-selection-action" data-action="open-selected-logs" ${disabled}>${selected === 1 ? "View logs" : "Open merged logs"}</button>${workloadAutoUpdateSelectionAction(selectedItems, disabled)}${runtimeActions}${overLimit ? `<span class="workload-selection-note">${html(WORKLOAD_BULK_ACTION_LIMIT_MESSAGE)}</span>` : ""}<button type="button" class="workload-selection-action" data-action="clear-workload-selection">Clear selection</button>${everySelectionIsManageable ? `<div class="workload-selection-divider"></div><button type="button" class="workload-selection-action danger" data-action="delete-selected-containers" ${disabled}>Delete ${containerLabel}…</button>` : ""}</div></div></div>`;
  }

  function workloadSelectionLabels(selectedItems) {
    const hiddenKeys = new Set(selectedItems.map(metricKey));
    for (const item of state.workloadViewItems) {
      if (!hiddenKeys.size) break;
      hiddenKeys.delete(metricKey(item));
    }
    const count = selectedItems.length;
    return {
      count: `${count.toLocaleString()} workload${count === 1 ? "" : "s"} selected`,
      hidden: hiddenKeys.size ? ` · ${hiddenKeys.size.toLocaleString()} hidden` : "",
    };
  }

  function selectedWorkloadItems() {
    return state.workloads.filter(item => state.selectedWorkloads.has(metricKey(item)));
  }

  function setWorkloadSelection(key, checked, extend) {
    let keys = [key];
    let hasRange = false;
    if (extend && state.workloadSelectionAnchor) {
      const visibleKeys = state.workloadViewItems.map(metricKey);
      const anchor = visibleKeys.indexOf(state.workloadSelectionAnchor);
      const endpoint = visibleKeys.indexOf(key);
      if (anchor >= 0 && endpoint >= 0) {
        const start = Math.min(anchor, endpoint);
        const end = Math.max(anchor, endpoint);
        keys = visibleKeys.slice(start, end + 1);
        hasRange = true;
      }
    }
    const selected = state.selectedWorkloads;
    for (const item of keys) {
      if (checked) selected.add(item);
      else selected.delete(item);
    }
    if (!hasRange) state.workloadSelectionAnchor = key;
    updateWorkloadSelectionBar();
  }

  function rememberWorkloadSelectionMarkup() {
    const target = document.getElementById("workload-selection-bar");
    if (target) target.dataset.selectionMarkup = workloadSelectionBar();
  }

  function updateWorkloadSelectionBar({ announce = true } = {}) {
    const target = document.getElementById("workload-selection-bar");
    if (target) {
      const markup = workloadSelectionBar();
      if (target.dataset.selectionMarkup !== markup) {
        const focused = target.contains(document.activeElement) ? document.activeElement : null;
        const focusedAction = focused?.dataset.action;
        const oldField = target.querySelector(".log-menu-field");
        const wasOpen = Boolean(target.querySelector(".log-menu:not([hidden])"));
        const opensUp = oldField?.classList.contains("opens-up");
        const alignsRight = oldField?.classList.contains("aligns-right");
        target.innerHTML = markup;
        target.dataset.selectionMarkup = markup;
        if (wasOpen) {
          const field = target.querySelector(".log-menu-field");
          field?.classList.toggle("opens-up", Boolean(opensUp));
          field?.classList.toggle("aligns-right", Boolean(alignsRight));
          const menu = target.querySelector(".log-menu");
          const trigger = target.querySelector(".log-menu-trigger");
          if (menu && trigger) {
            menu.hidden = false;
            trigger.setAttribute("aria-expanded", "true");
          }
        }
        if (focused) {
          const next = [...target.querySelectorAll("[data-action]")].find(item => item.dataset.action === focusedAction && !item.disabled);
          (next || target.querySelector(".log-menu-trigger") || document.getElementById("workload-search"))?.focus({ preventScroll: true });
        }
      }
    }
    const announcement = document.getElementById("workload-selection-announcement");
    if (announce && announcement) {
      const { count, hidden } = workloadSelectionLabels(selectedWorkloadItems());
      announcement.textContent = `${count}${hidden}`;
    }
    document.querySelectorAll("[data-select-workload]").forEach(input => {
      input.checked = state.selectedWorkloads.has(input.dataset.selectWorkload);
    });
    updateWorkloadGroupSelection();
  }

  function renderWorkloadFilterMenu(inputID, filter, label, options, selected, multiple = false) {
    const menuID = `${inputID}-menu`;
    const optionsID = `${menuID}-options`;
    const selectedValues = filterValues(selected);
    const selectedOptions = options.filter(option => selectedValues.includes(option.value));
    const selectedLabel = multiple && selectedOptions.length > 1
      ? `${selectedOptions.length} ${filter === "connection" ? "connections" : "namespaces"}`
      : selectedOptions[0]?.label || options[0]?.label || "";
    const fullLabel = selectedOptions.length ? selectedOptions.map(option => option.label).join(", ") : options[0]?.label || "";
    return `<div class="log-menu-field workload-filter-menu" data-workload-filter="${html(filter)}" data-options="${html(workloadFilterSignature(options))}" data-multiple="${multiple}">
      <input id="${html(inputID)}" type="hidden" value="${html(multiple ? JSON.stringify(selectedValues) : selectedValues[0] || "")}">
      <button type="button" class="log-menu-trigger" data-action="toggle-log-menu" aria-label="${html(label)}: ${html(fullLabel)}" title="${html(fullLabel)}" aria-haspopup="dialog" aria-controls="${menuID}" aria-expanded="false">
        <span data-log-menu-label>${html(selectedLabel)}</span><span class="log-menu-chevron" aria-hidden="true"></span>
      </button>
      <div id="${menuID}" class="log-menu" role="dialog" aria-label="Choose ${html(label.toLowerCase())}" hidden>
        ${renderLogMenuSearch(`Search ${label.toLowerCase()}…`, optionsID)}
        <div class="log-menu-results-meta" data-log-menu-summary>${options.length} options</div>
        <div id="${optionsID}" role="listbox" aria-label="${html(label)} options" aria-multiselectable="${multiple}" data-log-menu-options>${workloadFilterOptions(options, selectedValues, filter, multiple)}</div>
        ${renderLogMenuEmpty()}
        ${multiple ? `<div class="workload-multiselect-footer"><span data-workload-selection-count>${selectedValues.length ? `${selectedValues.length} selected` : "All"}</span><div><button type="button" class="workload-filter-clear" data-action="clear-workload-filter-draft">Clear</button><button type="button" class="workload-filter-apply" data-action="apply-workload-filter">Apply</button></div></div>` : ""}
      </div>
    </div>`;
  }

  function renderFixedChoiceMenu(inputID, name, label, options, selected) {
    const selectedOption = options.find(option => option.value === selected) || options[0];
    const menuID = `${inputID}-menu`;
    return `<div class="log-menu-field fixed-choice-menu" data-fixed-choice-menu data-choice-label="${html(label)}">
      <input id="${html(inputID)}" type="hidden" name="${html(name)}" value="${html(selectedOption.value)}">
      <button type="button" class="log-menu-trigger" data-action="toggle-log-menu" aria-label="${html(label)}: ${html(selectedOption.label)}" aria-haspopup="listbox" aria-controls="${html(menuID)}" aria-expanded="false">
        <span data-log-menu-label>${html(selectedOption.label)}</span><span class="log-menu-chevron" aria-hidden="true"></span>
      </button>
      <div id="${html(menuID)}" class="log-menu fixed-choice-popover" role="listbox" aria-label="${html(label)}" hidden>
        <div data-log-menu-options>
          ${options.map(option => `<button type="button" class="log-menu-option fixed-choice-option ${option.value === selectedOption.value ? "selected" : ""}" role="option" aria-selected="${option.value === selectedOption.value}" data-action="select-fixed-choice" data-value="${html(option.value)}" data-label="${html(option.label)}" data-search="${html(`${option.label} ${option.description}`.toLowerCase())}">
            <span class="fixed-choice-copy"><strong>${html(option.label)}</strong><small>${html(option.description)}</small></span><span class="log-menu-check" aria-hidden="true">✓</span>
          </button>`).join("")}
        </div>
      </div>
    </div>`;
  }

  function selectFixedChoice(option) {
    const field = option?.closest("[data-fixed-choice-menu]");
    const input = field?.querySelector("input[type=hidden]");
    const value = option?.dataset.value || "";
    const label = option?.dataset.label || "";
    if (!field || !input || !value || !label) return;
    input.value = value;
    field.querySelector("[data-log-menu-label]")?.replaceChildren(document.createTextNode(label));
    const trigger = field.querySelector(".log-menu-trigger");
    if (trigger) trigger.setAttribute("aria-label", `${field.dataset.choiceLabel}: ${label}`);
    for (const item of field.querySelectorAll(".log-menu-option")) {
      const selected = item === option;
      item.classList.toggle("selected", selected);
      item.setAttribute("aria-selected", String(selected));
    }
    closeLogMenus(true);
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function workloadFilterOptions(options, selected, filter, multiple = false) {
    const selectedValues = new Set(filterValues(selected));
    return options.map(option => {
      const isSelected = option.value ? selectedValues.has(option.value) : selectedValues.size === 0;
      return `<button type="button" class="log-menu-option ${isSelected ? "selected" : ""}" role="option" aria-selected="${isSelected}" data-action="${multiple ? "toggle-workload-filter-option" : "select-workload-filter"}" data-filter="${html(filter)}" data-value="${html(option.value)}" data-label="${html(option.label)}" data-search="${html(option.label.toLowerCase())}" title="${html(option.label)}"><span>${html(option.label)}</span><span class="log-menu-check" aria-hidden="true">✓</span></button>`;
    }).join("");
  }

  function workloadFilterSignature(options) {
    return JSON.stringify(options);
  }

  function startWorkloadStream(renderID, preserveExisting, connectionFilter = []) {
    const connectionIDs = filterValues(connectionFilter);
    const query = connectionQuery(connectionIDs);
    const source = new EventSource(`/api/v1/workloads/stream${query}`);
    const initialItems = new Map((preserveExisting ? state.workloads : []).map(item => [metricKey(item), item]));
    const targetConnections = new Set(connectionIDs.length ? connectionIDs : state.connections.map(connection => connection.id));
    const stream = {
      source,
      renderID,
      connectionIDs,
      targetConnections,
      complete: false,
      fallingBack: false,
      seen: new Set(),
      initialKeys: new Set(initialItems.keys()),
      items: initialItems,
    };
    state.workloadStream = stream;

    source.addEventListener("start", event => {
      if (state.workloadStream !== stream) return;
      const payload = JSON.parse(event.data);
      state.workloadStreamTotal = Number(payload.connections || 0);
      scheduleWorkloadView();
    });
    source.addEventListener("workload", event => {
      if (state.workloadStream !== stream) return;
      const workload = JSON.parse(event.data);
      const key = metricKey(workload);
      stream.seen.add(key);
      stream.items.set(key, workload);
      state.workloadDiscovered = stream.seen.size;
      scheduleWorkloadView();
    });
    source.addEventListener("connection-complete", event => {
      if (state.workloadStream !== stream) return;
      const payload = JSON.parse(event.data);
      state.workloadStreamCompleted += 1;
      if (payload.error) state.workloadErrors[payload.connection_id] = payload.error;
      else {
        delete state.workloadErrors[payload.connection_id];
        state.workloadCachedConnections.add(payload.connection_id);
        state.workloadObservedAt.set(payload.connection_id, new Date().toISOString());
      }
      state.workloadPendingConnections.delete(payload.connection_id);
      scheduleWorkloadView();
    });
    source.addEventListener("complete", event => {
      if (state.workloadStream !== stream) return;
      stream.complete = true;
      if (state.workloadRenderTimer) clearTimeout(state.workloadRenderTimer);
      state.workloadRenderTimer = 0;
      const payload = JSON.parse(event.data);
      const failures = new Set(Object.keys(payload.errors || {}));
      state.workloadErrors = { ...state.workloadErrors, ...(payload.errors || {}) };
      state.workloads = [...stream.items.entries()]
        .filter(([key, item]) => {
          if (!stream.targetConnections.has(item.connection_id)) return true;
          if (failures.has(item.connection_id)) return stream.initialKeys.has(key) || stream.seen.has(key);
          return stream.seen.has(key);
        })
        .map(([, item]) => item)
        .sort(compareWorkloads);
      pruneWorkloadImageCheckResults();
      state.workloadRefreshing = false;
      state.workloadRefreshScope = [];
      source.close();
      state.workloadStream = null;
      updateWorkloadView();
      loadWorkloadMetrics(renderID, connectionIDs);
      refreshWorkloadRoutebell(connectionIDs);
    });
    source.addEventListener("error", () => {
      if (state.workloadStream !== stream || stream.complete || stream.fallingBack) return;
      stream.fallingBack = true;
      source.close();
      loadWorkloads(connectionIDs).then(() => {
        if (renderID !== state.workloadRenderID || state.route?.path !== "/workloads") return;
        state.workloadRefreshing = false;
        state.workloadRefreshScope = [];
        for (const id of stream.targetConnections) state.workloadPendingConnections.delete(id);
        state.workloadStream = null;
        updateWorkloadView();
        loadWorkloadMetrics(renderID, connectionIDs);
        refreshWorkloadRoutebell(connectionIDs);
      }).catch(error => {
        if (error instanceof AuthenticationRequired) return;
        if (renderID !== state.workloadRenderID) return;
        state.workloadRefreshing = false;
        state.workloadRefreshScope = [];
        state.workloadStream = null;
        updateWorkloadView();
        toast(`Refresh failed: ${error.message}`, "error");
      });
    });
  }

  function stopWorkloadStream() {
    if (state.workloadStream?.source) state.workloadStream.source.close();
    state.workloadStream = null;
    if (state.workloadRenderTimer) clearTimeout(state.workloadRenderTimer);
    state.workloadRenderTimer = 0;
    if (state.workloadWindowFrame) cancelAnimationFrame(state.workloadWindowFrame);
    state.workloadWindowFrame = 0;
    if (state.workloadScrollIdleTimer) clearTimeout(state.workloadScrollIdleTimer);
    state.workloadScrollIdleTimer = 0;
    state.workloadScrollActive = false;
    state.workloadViewPending = false;
  }

  function scheduleWorkloadView() {
    if (state.workloadRenderTimer) return;
    state.workloadRenderTimer = setTimeout(() => {
      state.workloadRenderTimer = 0;
      const stream = state.workloadStream;
      if (stream) state.workloads = [...stream.items.values()].sort(compareWorkloads);
      updateWorkloadView();
    }, WORKLOAD_STREAM_RENDER_MS);
  }

  function setWorkloadViewItems(items) {
    const { search, connection, namespace, status } = state.filters;
    const scope = JSON.stringify([search, connection, namespace, status, state.workloadUpdatesScope]);
    if (state.workloadExitedScope !== scope) {
      state.workloadExitedScope = scope;
      state.workloadCollapsedGroups = new Set();
      state.workloadExitedOpen = Boolean(search.trim() || status === "bad" || status === "warn" || status === "other");
    }
    const main = [];
    const exited = [];
    const groups = new Map();
    const counts = { good: 0, warn: 0, bad: 0, other: 0, stopped: 0, paused: 0, exited: 0 };
    for (const item of items) {
      const lifecycle = workloadLifecycleBucket(item);
      const bucket = statusBucket(item);
      counts[bucket]++;
      const dormant = lifecycle === "dormant" ? dockerDormantState(item) : "";
      if (bucket === "other") {
        if (dormant) counts[dormant]++;
        else if (item.platform === "docker" && lifecycle === "terminal" && dockerRuntimeState(item) === "exited") counts.exited++;
      }
      if (item.platform === "docker" && lifecycle === "terminal") {
        exited.push(item);
      } else if (item.platform === "docker" && (lifecycle === "running" || lifecycle === "dormant")) {
        const project = composeProjectName(item);
        const key = workloadRunningGroupKey(item.connection_id, project);
        if (!groups.has(key)) {
          const group = {
            key, project, connectionID: item.connection_id, connection: item.connection || item.connection_id,
            items: [], metricKeys: [], running: 0, stopped: 0, paused: 0, updates: 0,
            issues: { bad: { count: 0, names: [] }, warn: { count: 0, names: [] } },
          };
          groups.set(key, group);
          main.push({ group });
        }
        const group = groups.get(key);
        group.items.push(item);
        if (bucket === "bad" || bucket === "warn") {
          const issue = group.issues[bucket];
          issue.count++;
          if (issue.names.length < 3) issue.names.push(item.name);
        }
        if (lifecycle === "running") {
          group.running++;
          if (hasRegistryImageUpdate(workloadRegistryImageResult(item))) group.updates++;
        } else {
          group[dormant]++;
        }
      } else {
        main.push({ item });
      }
    }
    if (groups.size) {
      for (const item of state.workloads) {
        if (item.platform !== "docker" || workloadLifecycleBucket(item) !== "running") continue;
        const group = groups.get(workloadRunningGroupKey(item.connection_id, composeProjectName(item)));
        if (group) group.metricKeys.push(metricKey(item));
      }
      for (const group of groups.values()) group.metrics = workloadGroupMetrics(group);
    }
    const rows = [];
    const visible = [];
    const addItem = item => {
      rows.push({ itemIndex: visible.length });
      visible.push(item);
    };
    for (const { group, item } of main) {
      if (group) {
        rows.push({ group, itemIndex: visible.length });
        if (!state.workloadCollapsedGroups.has(group.key)) group.items.forEach(addItem);
      } else {
        addItem(item);
      }
    }
    state.workloadRunningGroups = groups;
    state.workloadMainCount = items.length - exited.length;
    state.workloadMainRowCount = rows.length;
    state.workloadExitedItems = exited;
    if (state.workloadExitedOpen) exited.forEach(addItem);
    state.workloadRows = rows;
    state.workloadViewItems = visible;
    if (state.workloadSelectionAnchor && !state.workloadViewItems.some(item => metricKey(item) === state.workloadSelectionAnchor)) {
      state.workloadSelectionAnchor = "";
    }
    state.workloadStateCounts = counts;
    state.workloadViewVersion += 1;
  }

  function updateWorkloadView(resetScroll = false) {
    if (state.route?.path !== "/workloads") return;
    const content = document.getElementById("workload-content");
    if (!content) {
      updateWorkloadAutoUpdateControls();
      return;
    }
    const viewport = document.getElementById("workload-table-scroll");
    if (!resetScroll && ((state.workloadScrollActive && viewport) || workloadActionMenuOpen())) {
      state.workloadViewPending = true;
      return;
    }
    state.workloadViewPending = false;
    const matches = filteredWorkloads();
    updateWorkloadImageCheckControls(matches);
    updateWorkloadAutoUpdateControls();
    const items = workloadImageUpdateView(matches);
    setWorkloadViewItems(items);
    const displayMode = workloadDisplayMode(items);
    const shouldShowTable = state.connections.length && state.workloads.length && items.length && displayMode === "list";
    if (!shouldShowTable || !viewport) {
      const overviewScroll = document.getElementById("workload-overview-scroll")?.scrollTop || 0;
      content.innerHTML = workloadContent(items);
      rememberWorkloadSelectionMarkup();
      content.dataset.workloadView = displayMode;
      state.workloadWindowScrollTop = 0;
      bindWorkloadViewport();
      const nextOverview = document.getElementById("workload-overview-scroll");
      if (nextOverview && !resetScroll) nextOverview.scrollTop = overviewScroll;
    } else {
      content.dataset.workloadView = "list";
      if (resetScroll) {
        state.workloadWindowScrollTop = 0;
        viewport.scrollTop = 0;
      }
      updateWorkloadWindow(true);
    }
    updateWorkloadSelectionBar({ announce: false });
    const stateSummary = document.getElementById("workload-result-state");
    if (stateSummary) {
      const summary = workloadResultState();
      if (stateSummary.innerHTML !== summary) stateSummary.innerHTML = summary;
    }
    updateNamespaceOptions();
    const watchtower = document.getElementById("watchtower-panel");
    if (watchtower && state.watchtowerConnectionID) {
      const openGroups = [...watchtower.querySelectorAll("details")].map(item => item.open);
      const focused = watchtower.contains(document.activeElement) ? document.activeElement : null;
      const focusAction = focused?.dataset.action;
      const focusContainer = focused?.dataset.container;
      const focusSummary = focused?.tagName === "SUMMARY" ? [...watchtower.querySelectorAll("summary")].indexOf(focused) : -1;
      watchtower.innerHTML = watchtowerPanel();
      watchtower.querySelectorAll("details").forEach((item, index) => { item.open = Boolean(openGroups[index]); });
      if (focusSummary >= 0) watchtower.querySelectorAll("summary")[focusSummary]?.focus();
      else if (focusAction) [...watchtower.querySelectorAll("[data-action]")].find(item => item.dataset.action === focusAction && item.dataset.container === focusContainer)?.focus();
    }
    const errors = document.getElementById("workload-errors");
    if (errors) errors.innerHTML = workloadErrorNotice();
    const status = document.getElementById("workload-inventory-status");
    if (status) status.innerHTML = workloadInventoryStatus();
    const page = content.closest(".page");
    if (page) page.setAttribute("aria-busy", String(state.workloadRefreshing));
    const refresh = document.getElementById("refresh-workloads");
    if (refresh) {
      refresh.disabled = state.workloadRefreshing;
      refresh.title = workloadRefreshTitle();
      refresh.setAttribute("aria-label", workloadRefreshTitle());
    }
    updateWorkloadFilterSummary();
  }

  function workloadActiveFilterCount() {
    return Number(filterValues(state.filters.connection).length > 0)
      + Number(filterValues(state.filters.namespace).length > 0)
      + Number(Boolean(state.filters.status));
  }

  function updateWorkloadFilterSummary() {
    const count = workloadActiveFilterCount();
    const badge = document.getElementById("workload-filter-count");
    const clear = document.getElementById("workload-filter-clear");
    if (badge) {
      badge.textContent = String(count);
      badge.hidden = !count;
    }
    if (clear) clear.hidden = !count;
  }

  function workloadRefreshTitle() {
    const connectionIDs = filterValues(state.workloadRefreshing ? state.workloadRefreshScope : state.filters.connection);
    if (connectionIDs.length === 1) return `Refresh ${connectionName(connectionIDs[0])} only`;
    if (connectionIDs.length > 1) return `Refresh ${connectionIDs.length} selected connections`;
    return "Refresh all connections";
  }

  function filteredWorkloads() {
    const filters = state.filters;
    const needle = filters.search.toLowerCase();
    const workloads = { running: [], dormant: [], other: [], terminal: [] };
    for (const item of state.workloads) {
      const registry = needle ? workloadRegistryImageResult(item) : null;
      const haystack = [
        item.name,
        managedDeploymentID(item) && item.labels["io.runwake.deployment.name"],
        managedDeploymentID(item) && item.labels["io.runwake.deployment.image"],
        item.kind,
        item.connection,
        item.namespace,
        composeProjectName(item),
        composeServiceName(item),
        dockerDormantState(item),
        ...(item.images || []),
        registry?.newer_tag,
        hasRegistryImageUpdate(registry) ? "image update" : "",
      ].join(" ").toLowerCase();
      if ((!needle || haystack.includes(needle))
        && filterIncludes(filters.connection, item.connection_id)
        && filterIncludes(filters.namespace, item.namespace)
        && (!filters.status || statusBucket(item) === filters.status)) {
        workloads[workloadLifecycleBucket(item)].push(item);
      }
    }
    return workloads.running.concat(workloads.dormant, workloads.other, workloads.terminal);
  }

  function dockerRuntimeState(item) {
    return String(item.docker?.state || item.state || "").split(" · ", 1)[0].trim().toLowerCase();
  }

  function dockerDormantState(item) {
    if (item.platform !== "docker") return "";
    const runtimeState = dockerRuntimeState(item);
    if (runtimeState === "paused") return "paused";
    const runtime = item.docker;
    if (runtimeState !== "exited" || !runtime || runtime.oom_killed || runtime.dead || runtime.state_error) return "";
    if (runtime.stop_reason === "runwake") return "stopped";
    const oneOff = String(item.labels?.["com.docker.compose.oneoff"] || "").toLowerCase();
    const normalExit = runtime.exit_code === 0 || runtime.exit_code === 143;
    if (!normalExit || oneOff === "true" || oneOff === "1") return "";
    const service = runtime.wake_manager === "routebell" || ["always", "unless-stopped"].includes(runtime.restart_policy);
    const project = composeProjectName(item);
    const managed = project && state.workloadRoutebell.get(item.connection_id)?.has(project);
    return service || managed ? "stopped" : "";
  }

  function workloadStateText(item, fallback = "Unknown") {
    const dormant = dockerDormantState(item);
    return dormant ? dormant.charAt(0).toUpperCase() + dormant.slice(1) : item.state || fallback;
  }

  function workloadLifecycleBucket(item) {
    if (item.platform === "docker") {
      const runtimeState = dockerRuntimeState(item);
      if (runtimeState === "running") return "running";
      if (dockerDormantState(item)) return "dormant";
      if (runtimeState === "exited" || runtimeState === "dead") return "terminal";
    } else if (item.kind === "Pod") {
      if (item.state === "Running") return "running";
      if (item.state === "Succeeded" || item.state === "Failed") return "terminal";
    }
    return "other";
  }

  function compareWorkloads(a, b) {
    return String(a.connection || "").localeCompare(String(b.connection || ""))
      || String(a.namespace || "").localeCompare(String(b.namespace || ""))
      || String(a.name || "").localeCompare(String(b.name || ""))
      || String(a.kind || "").localeCompare(String(b.kind || ""));
  }

  function updateNamespaceOptions() {
    const field = document.querySelector('[data-workload-filter="namespace"]');
    if (!field) return;
    const value = filterValues(state.filters.namespace);
    field.hidden = !value.length && !state.connections.some(connection => connection.kind !== "docker" && filterIncludes(state.filters.connection, connection.id));
    const namespaces = [...new Set([...value, ...state.workloads.filter(item => filterIncludes(state.filters.connection, item.connection_id)).map(item => item.namespace).filter(Boolean)])].sort();
    const options = [{ value: "", label: "All namespaces" }, ...namespaces.map(namespace => ({ value: namespace, label: namespace }))];
    const signature = workloadFilterSignature(options);
    if (field.dataset.options !== signature) {
      const menuOpen = !field.querySelector(".log-menu")?.hidden;
      const draftValues = menuOpen
        ? [...field.querySelectorAll(".log-menu-option.selected")].map(option => option.dataset.value).filter(Boolean)
        : value;
      field.dataset.options = signature;
      const container = field.querySelector("[data-log-menu-options]");
      if (container) container.innerHTML = workloadFilterOptions(options, draftValues, "namespace", true);
      const search = field.querySelector("[data-log-menu-search]");
      filterLogMenuOptions(field, search?.value || "");
      if (menuOpen) updateWorkloadFilterDraftSummary(field);
      else updateWorkloadFilterMenu("namespace", value);
      return;
    }
    updateWorkloadFilterMenu("namespace", value);
  }

  function workloadErrorNotice() {
    const failures = Object.entries(state.workloadErrors);
    if (!failures.length) return "";
    return `<div class="notice warning">${failures.length} connection${failures.length === 1 ? "" : "s"} could not be read. ${failures.map(([id, value]) => `${html(connectionName(id))}: ${html(value)}`).join(" · ")}</div>`;
  }

  function workloadInventoryStatus() {
    if (!state.workloadRefreshing) return "";
    const total = state.workloadStreamTotal;
    const refreshScope = filterValues(state.workloadRefreshScope);
    const progress = refreshScope.length
      ? refreshScope.length === 1 ? `Refreshing ${connectionName(refreshScope[0])}` : `Refreshing ${refreshScope.length} connections`
      : total ? `${state.workloadStreamCompleted}/${total} runtimes responded` : "Opening runtime streams";
    return `<div class="inventory-status streaming" role="status" aria-live="polite"><span class="inventory-signal" aria-hidden="true"></span><span>${html(progress)}</span><strong>${state.workloadDiscovered ? `${state.workloadDiscovered} discovered` : "Waiting for first workload"}</strong></div>`;
  }

  function loadWorkloadMetrics(renderID, connectionFilter = [], force = false) {
    if (workloadArea() !== "inventory") return;
    if (!state.connections.length) return;
    const connectionIDs = filterValues(connectionFilter);
    const workloadCount = connectionIDs.length
      ? state.workloads.filter(item => connectionIDs.includes(item.connection_id)).length
      : state.workloads.length;
    if (!force && workloadCount > WORKLOAD_AUTO_METRICS_LIMIT) {
      state.workloadMetricsDeferred = true;
      state.workloadMetricsLoading = false;
      updateWorkloadWindow(true);
      return;
    }
    state.workloadMetricsDeferred = false;
    state.workloadMetricsLoading = true;
    updateWorkloadWindow(true);
    loadMetrics(connectionIDs).then(() => {
      if (renderID !== state.workloadRenderID || state.route?.path !== "/workloads") return;
      state.workloadMetricsLoaded = true;
      refreshWorkloadMetrics();
    }).catch(error => {
      if (!(error instanceof AuthenticationRequired)) toast(`Metrics: ${error.message}`, "error");
    }).finally(() => {
      if (renderID !== state.workloadRenderID || state.route?.path !== "/workloads") return;
      state.workloadMetricsLoading = false;
      updateWorkloadWindow(true);
    });
  }

  function metricsAvailability() {
    const count = Object.keys(state.metricErrors).length;
    if (!count) return "";
    return `<details class="metrics-availability"><summary>Metrics unavailable on ${count} connection${count === 1 ? "" : "s"}</summary><div>${Object.entries(state.metricErrors).map(([id, value]) => `${html(connectionName(id))}: ${html(value)}`).join(" · ")}</div></details>`;
  }

  function workloadInventoryMetric(key, inactive) {
    return inactive ? { error: "Live metrics require a running container" } : state.metrics.get(key);
  }

  function refreshWorkloadMetrics() {
    document.querySelectorAll("[data-metric-key]").forEach(row => {
      const metric = workloadInventoryMetric(row.dataset.metricKey, row.dataset.workloadMetricInactive === "true");
      const cpu = row.querySelector("[data-metric-cell=cpu]");
      const memory = row.querySelector("[data-metric-cell=memory]");
      if (cpu) cpu.innerHTML = metricCPUCell(metric);
      if (memory) memory.innerHTML = metricMemoryCell(metric);
    });
    for (const group of state.workloadRunningGroups.values()) group.metrics = workloadGroupMetrics(group);
    document.querySelectorAll("[data-running-group]").forEach(row => {
      const group = state.workloadRunningGroups.get(row.dataset.runningGroup);
      if (!group) return;
      const cpu = row.querySelector(".workload-group-cpu");
      const memory = row.querySelector(".workload-group-memory");
      cpu.innerHTML = workloadGroupMetricCell(group, "cpu");
      memory.innerHTML = workloadGroupMetricCell(group, "memory");
    });
    const availability = document.getElementById("metrics-availability");
    if (availability) availability.innerHTML = metricsAvailability();
  }

  function workloadContent(items) {
    if (!state.connections.length) {
      return emptyState("No connections", "Add a Kubernetes cluster or Docker host to list workloads and stream live activity.", "Add connection", "add-connection");
    }
    if (state.workloadRefreshing && !state.workloads.length) {
      return `<div class="workload-discovery" role="status"><div class="discovery-track" aria-hidden="true"><span></span></div><strong>Discovering workloads</strong></div>`;
    }
    if (!state.workloads.length && Object.keys(state.workloadErrors).length) {
      return emptyState("No workload data", "Runwake could not read workloads from the configured connections. Review the errors above and test each connection.", "Open connections", "open-connections");
    }
    if (!items.length) {
      return `<div class="workload-empty-selection" id="workload-selection-bar">${workloadSelectionBar()}</div>${emptyState("No matching workloads", "Change the search or filters to see other workloads.", "Clear filters", "clear-filters")}`;
    }
    if (workloadDisplayMode(items) === "overview") return workloadOverviewContent(items);
    const initialEnd = Math.min(state.workloadRows.length, 24);
    return `<div class="workload-results">
      <div id="workload-table-scroll" class="table-wrap workload-table-scroll" tabindex="0" role="region" aria-label="Workload results">
        <table class="data-table workload-table" aria-rowcount="${workloadTableRowCount()}">
          <thead><tr aria-rowindex="1"><th class="workload-select-heading"><span class="sr-only">Select</span></th><th aria-label="Workload"><span class="workload-name-heading-full" aria-hidden="true">Workload</span><span class="workload-name-heading-compact" aria-hidden="true">Name</span></th><th id="inventory-state">State</th><th id="inventory-location">Image / scope</th><th>Route</th><th>Update</th><th>CPU</th><th>Memory</th><th><span class="sr-only">Actions</span></th></tr></thead>
          <tbody id="workload-main-rows">${workloadWindowRows(0, initialEnd, 0, state.workloadMainRowCount)}</tbody>
          <tbody id="workload-exited-header" class="workload-exited-header" ${state.workloadExitedItems.length ? "" : "hidden"}>
            <tr aria-rowindex="${state.workloadMainRowCount + 2}"><td colspan="9">
              <button type="button" id="workload-exited-toggle" class="workload-exited-toggle" data-action="toggle-exited-workloads" aria-expanded="${state.workloadExitedOpen}" aria-controls="workload-exited-rows">
                <span class="workload-exited-chevron" aria-hidden="true"></span>
                <span>Exited</span>
                <span id="workload-exited-count" class="workload-exited-count">${state.workloadExitedItems.length.toLocaleString()}</span>
                <span id="workload-exited-selection" class="workload-exited-selection"></span>
              </button>
            </td></tr>
          </tbody>
          <tbody id="workload-exited-rows" ${state.workloadExitedOpen && state.workloadExitedItems.length ? "" : "hidden"}>${workloadWindowRows(0, initialEnd, state.workloadMainRowCount, state.workloadRows.length)}</tbody>
        </table>
      </div>
      <div class="workload-results-bar">
        <strong id="workload-result-total">${html(workloadResultTotal(items.length))}</strong>
        <span class="workload-results-meta"><span id="workload-selection-bar">${workloadSelectionBar()}</span><span id="workload-result-actions">${workloadResultActions()}</span><span id="workload-result-range">${html(workloadResultRange(0, workloadItemOffset(initialEnd), state.workloadViewItems.length))}</span></span>
      </div>
    </div>`;
  }

  function workloadDisplayMode(items) {
    if (!items.length) return "empty";
    if (state.workloadBrowseMode === "list" || state.workloadUpdatesScope) return "list";
    if (state.filters.search || filterValues(state.filters.namespace).length) return "list";
    if (state.workloadRefreshing) return "overview";
    return items.length > WORKLOAD_OVERVIEW_THRESHOLD ? "overview" : "list";
  }

  function workloadOverviewContent(items) {
    const model = workloadOverviewModel(items);
    return `<section class="workload-overview" aria-label="Browse workloads by ${html(model.singular)}">
      <div class="workload-overview-bar">
        <span><strong>${model.groups.length.toLocaleString()} ${html(model.groups.length === 1 ? model.singular : model.plural)}</strong><small>${items.length.toLocaleString()} workloads</small></span>
        <span class="workload-overview-actions"><span id="workload-selection-bar">${workloadSelectionBar()}</span><button type="button" class="table-text-action" data-action="show-workload-list">Show workloads</button></span>
      </div>
      <div id="workload-overview-scroll" class="workload-overview-scroll" tabindex="0" role="region" aria-label="Workload groups">
        <div class="workload-overview-columns" aria-hidden="true"><span>${html(model.heading)}</span><span>Workloads</span><span>State</span><span></span></div>
        <ul class="workload-group-list">
          ${model.groups.map(workloadOverviewRow).join("")}
        </ul>
      </div>
    </section>`;
  }

  function workloadOverviewModel(items) {
    const connectionIDs = [...new Set(items.map(item => item.connection_id))];
    const byConnection = !filterValues(state.filters.connection).length && connectionIDs.length > 1;
    const groups = new Map();
    for (const item of items) {
      const docker = item.platform === "docker";
      const project = docker ? composeProjectName(item) : "";
      const scope = docker ? (project || "Standalone containers") : (item.namespace || "Cluster wide");
      const key = byConnection ? item.connection_id : `${item.connection_id}|${scope}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          label: byConnection ? item.connection : scope,
          detail: byConnection ? (docker ? "Docker" : "Kubernetes") : item.connection,
          connectionID: item.connection_id,
          namespace: byConnection || docker ? "" : item.namespace || "",
          search: byConnection || !docker || !project ? "" : project,
          level: byConnection ? "connection" : "scope",
          count: 0,
          running: 0,
          good: 0,
          warn: 0,
          bad: 0,
          other: 0,
          stopped: 0,
          paused: 0,
        };
        groups.set(key, group);
      }
      group.count += 1;
      group[statusBucket(item)] += 1;
      if (docker && dockerRuntimeState(item) === "running") group.running += 1;
      const dormant = dockerDormantState(item);
      if (dormant) group[dormant] += 1;
    }
    const onlyDocker = items.every(item => item.platform === "docker");
    const activeFirst = onlyDocker && !byConnection;
    const values = [...groups.values()].sort((a, b) =>
      (activeFirst ? Number(b.running > 0) - Number(a.running > 0) : 0) || a.label.localeCompare(b.label));
    if (byConnection) return { groups: values, singular: "connection", plural: "connections", heading: "Connection" };
    const onlyKubernetes = items.every(item => item.platform !== "docker");
    if (onlyDocker) return { groups: values, singular: "project", plural: "projects", heading: "Project" };
    if (onlyKubernetes) return { groups: values, singular: "namespace", plural: "namespaces", heading: "Namespace" };
    return { groups: values, singular: "group", plural: "groups", heading: "Group" };
  }

  function workloadOverviewRow(group) {
    const stateClass = group.bad ? "bad" : group.warn ? "warn" : group.good ? "good" : "other";
    const attention = group.bad
      ? `${group.bad.toLocaleString()} failed${group.warn ? ` · ${group.warn.toLocaleString()} attention` : ""}`
      : group.warn ? `${group.warn.toLocaleString()} ${group.warn === 1 ? "needs" : "need"} attention` : "";
    const dormant = workloadDormantCounts(group);
    const ready = group.good || !dormant.length ? `${group.good.toLocaleString()} ready` : "";
    const stateText = [attention || ready, ...dormant].filter(Boolean).join(" · ");
    const label = `Open ${group.label}, ${group.detail}, ${group.count} workloads, ${stateText}`;
    return `<li>
      <button type="button" class="workload-group-row" data-action="open-workload-group" data-level="${html(group.level)}" data-connection="${html(group.connectionID)}" data-namespace="${html(group.namespace)}" data-search="${html(group.search)}" aria-label="${html(label)}">
        <span class="workload-group-name"><strong>${html(group.label)}</strong><small>${html(group.detail)}</small></span>
        <span class="workload-group-count">${group.count.toLocaleString()}</span>
        <span class="workload-group-state ${stateClass}"><i aria-hidden="true"></i>${html(stateText)}</span>
        <span class="workload-group-arrow" aria-hidden="true">→</span>
      </button>
    </li>`;
  }

  function dockerConnection(connectionID) {
    return state.connections.find(item => item.id === connectionID && item.kind === "docker");
  }

  function canManageDockerConnection(connectionID) {
    const connection = dockerConnection(connectionID);
    return Boolean(connection && connection.mode === "direct" && connection.access_mode === "manage");
  }

  function dockerContainerLifecycleAction(item) {
    if (!/^[a-f0-9]{64}$/i.test(item.uid || "")) return "";
    const runtimeState = item.docker?.state || String(item.state || "").split(" · ")[0];
    if (runtimeState === "created" || runtimeState === "exited") return "start";
    if (runtimeState === "running" || runtimeState === "restarting") return "stop";
    return "";
  }

  function dockerWorkloadStateDetail(item) {
    const runtime = item.docker;
    if (!runtime) return "";
    const stopped = ["exited", "dead", "restarting"].includes(runtime.state);
    const detail = [];
    if (runtime.wake_manager === "routebell") detail.push("Wake managed by Routebell");
    if (runtime.state_error) detail.push("Docker reported an error");
    if (runtime.oom_killed) detail.push("OOM killed");
    if (stopped && Number.isInteger(runtime.exit_code)) detail.push(`Exit code ${runtime.exit_code}`);
    if (stopped && runtime.finished_at) detail.push(`Finished ${relativeTime(runtime.finished_at)}`);
    if (["running", "paused"].includes(runtime.state) && runtime.started_at) detail.push(`Started ${relativeTime(runtime.started_at)}`);
    return detail.join(" · ");
  }

  function managedDeploymentID(item) {
    return item.platform === "docker" && item.labels?.["io.runwake.placement"] ? item.labels["io.runwake.deployment"] || "" : "";
  }

  function workloadActionCell(item, request) {
    const logs = `<a class="workload-logs-link" href="#/activity?${html(activityQuery(request))}" aria-label="Open logs for ${html(item.name)}" title="Open logs for ${html(item.name)}">${workloadIcon("logs")}<span>Logs</span></a>`;
    const previewLabel = html(`Preview ${item.name}`);
    const preview = `<button type="button" class="workload-preview-trigger" data-action="open-workload-preview" aria-haspopup="dialog" aria-label="${previewLabel}" title="${previewLabel}">${workloadIcon("preview")}</button>`;
    const deploymentID = managedDeploymentID(item);
    if (deploymentID) {
      const query = new URLSearchParams({view:"deployments", app:deploymentID});
      return `<td class="workload-action-cell"><div class="workload-row-actions">${logs}${preview}<a class="workload-logs-link" href="#/workloads?${html(query.toString())}" title="Open deployment" aria-label="Open deployment for ${html(item.name)}">${workloadIcon("deployment")}</a></div></td>`;
    }
    const manageable = item.platform === "docker" && canManageDockerConnection(item.connection_id) && item.uid;
    const autoUpdateAction = workloadAutoUpdateRowAction(item);
    if (!manageable && !autoUpdateAction) {
      return `<td class="workload-action-cell"><div class="workload-row-actions">${logs}${preview}</div></td>`;
    }
    const menuID = `workload-actions-${item.connection_id}-${item.uid}`;
    const lifecycleAction = dockerContainerLifecycleAction(item);
    return `<td class="workload-action-cell"><div class="workload-row-actions">${logs}${preview}
      <div class="connection-action-menu workload-action-menu">
        <button type="button" class="connection-menu-trigger" data-action="toggle-connection-menu" title="Runtime actions" aria-label="Runtime actions for ${html(item.name)}" aria-haspopup="menu" aria-controls="${html(menuID)}" aria-expanded="false">
          <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="4" cy="10" r="1.4"></circle><circle cx="10" cy="10" r="1.4"></circle><circle cx="16" cy="10" r="1.4"></circle></svg>
        </button>
        <div id="${html(menuID)}" class="connection-menu" role="menu" aria-label="${html(item.name)} runtime actions" hidden>
          ${autoUpdateAction}
          ${manageable ? `${lifecycleAction ? `<button type="button" role="menuitem" data-action="${lifecycleAction}-docker-container" data-connection="${html(item.connection_id)}" data-container="${html(item.uid)}" data-name="${html(item.name)}">${lifecycleAction === "start" ? "Start" : "Stop"} container</button>` : ""}
          <button type="button" role="menuitem" data-action="restart-docker-container" data-connection="${html(item.connection_id)}" data-container="${html(item.uid)}" data-name="${html(item.name)}">Restart container</button>
          <div class="connection-menu-separator" role="separator"></div>
          <button type="button" class="danger" role="menuitem" data-action="delete-docker-container" data-connection="${html(item.connection_id)}" data-container="${html(item.uid)}" data-name="${html(item.name)}">Delete container</button>` : ""}
        </div>
      </div>
    </div></td>`;
  }

  function workloadDisplayName(item, project) {
    const appName = managedDeploymentID(item) && item.labels["io.runwake.deployment.name"];
    if (appName) return appName;
    if (!project) return item.name;
    const service = composeServiceName(item);
    // Keep custom names intact. Standard Compose names repeat the project in the scope line.
    for (const separator of ["-", "_"]) {
      const prefix = project + separator;
      if (!item.name.startsWith(prefix)) continue;
      const localName = item.name.slice(prefix.length);
      if (localName === service || (localName.startsWith(service + separator)
          && /^\d+$/.test(localName.slice(service.length + 1)))) return localName;
    }
    return item.name;
  }

  function workloadNameMarkup(name) {
    // Preserve the distinguishing suffix when a long identifier exceeds the column.
    if (name.length <= 44) return html(name);
    const tail = name.slice(-21);
    const boundary = tail.search(/[-_.]/);
    const split = boundary >= 0 ? name.length - tail.length + boundary : name.length - 12;
    return `<span class="workload-long-name"><span>${html(name.slice(0, split))}</span><span><bdi dir="ltr">${html(name.slice(split))}</bdi></span></span>`;
  }

  function workloadImageUpdate(item) {
    const evidence = item.docker?.image_update;
    return evidence?.source === "local_tag" ? evidence : null;
  }

  function workloadRouteLinks(item) {
    return item.platform === "docker" && String(item.kind).toLowerCase() === "container" && item.labels
      ? getContainerRouteLinks(item.labels) : [];
  }

  function workloadRouteLink(url, compact = false) {
    const { host, pathname } = new URL(url);
    const label = compact ? host + (pathname === "/" ? "" : pathname) : url;
    return `<a class="workload-route-link" href="${html(url)}" title="${html(url)}" target="_blank" rel="noopener noreferrer"><span>${html(label)}</span><span aria-hidden="true">↗</span></a>`;
  }

  function workloadRowRoutes(item, routes, overviewHref) {
    if (!routes.length) return "";
    const additional = routes.length - 1;
    const more = additional ? `<a class="workload-more-routes" href="${overviewHref}" aria-label="+${additional} more ${additional === 1 ? "route" : "routes"} for ${html(item.name)} in the overview" title="Show all routes in the overview">+${additional}</a>` : "";
    return `<div class="workload-row-routes">${workloadRouteLink(routes[0].url, true)}${more}</div>`;
  }

  function workloadUpdateContent(item, tag) {
    const registry = workloadRegistryImageResult(item);
    const status = workloadRegistryStatus(item, registry);
    const release = registry?.newer_tag;
    const local = workloadImageUpdate(item);
    const auto = workloadAutoUpdateMarker(item);
    const update = dockerImageUpdateButton(item, registry);
    const detail = [
      release ? `${tag} → ${release}` : "",
      status, registry?.detail,
      local ? "At discovery, this tag pointed to a different image on this Docker host" : "",
    ].filter(Boolean).join(" · ");
    // Show one finding alongside enrollment. The manual action opens the full comparison.
    const summary = release ? `↑ ${release}`
      : registry?.status === "update_available" ? "New build"
      : local ? (auto ? "Local change" : "Local tag differs")
      : registry?.status === "current" ? "Current"
      : registry ? "Unavailable" : status;
    const changed = release || local || registry?.status === "update_available";
    const finding = update || (summary ? `<span class="${changed ? "workload-image-update" : "workload-image-status"}" aria-hidden="true">${html(summary)}</span>` : "");
    if (!auto && !finding) return "—";
    return `<div class="workload-update-content" title="${html(detail)}">${auto}${auto && finding ? '<span aria-hidden="true">·</span>' : ""}${finding}<span class="sr-only">${html(detail)}</span></div>`;
  }

  function workloadRow(item, rowIndex = -1) {
    const docker = item.platform === "docker";
    const project = docker ? composeProjectName(item) : "";
    const request = { connection_id: item.connection_id, kind: item.kind, namespace: item.namespace || "", name: item.name, topology_project: project };
    const encoded = encodeURIComponent(JSON.stringify(request));
    const selectionKey = metricKey(item);
    const lifecycle = workloadLifecycleBucket(item);
    const inactiveMetric = docker && (lifecycle === "dormant" || lifecycle === "terminal");
    const metric = workloadInventoryMetric(selectionKey, inactiveMetric);
    const overviewHref = `#/activity?${html(activityQuery(request, { view: "overview" }))}`;
    const scope = [];
    const grouped = docker && (lifecycle === "running" || lifecycle === "dormant");
    if (project && !grouped) {
      const target = encodeURIComponent(JSON.stringify({ connection_id: item.connection_id, project }));
      scope.push(`<button type="button" class="workload-project-link" title="Open ${html(project)} topology" aria-label="Open ${html(project)} topology" data-topology="${target}">${html(project)}</button>`);
    } else if (!docker) {
      scope.push(html(item.kind || "Kubernetes"), html(item.namespace || "Cluster wide"));
    }
    if (item.connection) scope.push(html(item.connection));
    const image = workloadImageReference(item);
    const reference = (managedDeploymentID(item) && item.labels["io.runwake.deployment.image"]) || image.reference;
    const imageReference = grouped && reference ? `<div class="workload-image-reference" title="${html(reference)}"><bdi>${html(reference)}</bdi></div>` : "";
    const secondary = imageReference || `<div class="workload-scope">${scope.join(' <span aria-hidden="true">/</span> ')}</div>`;
    const routes = workloadRowRoutes(item, workloadRouteLinks(item), overviewHref);
    const runtime = item.docker;
    const evidence = [];
    if (runtime?.oom_killed) evidence.push("OOM killed");
    if (["exited", "dead", "restarting"].includes(runtime?.state) && Number.isInteger(runtime.exit_code)) evidence.push(`Exit code ${runtime.exit_code}`);
    const readiness = item.desired ? `${Number(item.ready || 0)}/${item.desired} ready` : "";
    if (!docker && readiness && !(item.state || "").includes(readiness)) evidence.push(readiness);
    if (item.restarts) evidence.push(`${item.restarts} restart${item.restarts === 1 ? "" : "s"}`);
    const stateText = workloadStateText(item);
    const health = docker && lifecycle === "running"
      ? String(runtime?.health || /^running · (healthy|unhealthy|starting)$/i.exec(stateText)?.[1] || "").toLowerCase() : "";
    const visibleState = health === "starting" ? "Health starting" : ["healthy", "unhealthy"].includes(health) ? health : stateText;
    const detail = evidence.join(" · ");
    const detailMarkup = detail ? `<span class="${docker ? "sr-only" : "workload-state-detail"}" title="${html(detail)}">${html(detail)}</span>` : "";
    const location = imageReference ? reference : [project && !grouped ? project : "", !docker ? item.kind : "", !docker ? item.namespace || "Cluster wide" : "", item.connection].filter(Boolean).join(" / ");
    const branch = grouped ? '<span class="workload-tree" aria-hidden="true"></span>' : !docker ? workloadIcon("cluster") : "";
    return `<tr class="clickable" ${grouped ? 'data-grouped=""' : ""} ${rowIndex >= 0 ? `aria-rowindex="${rowIndex + 2}"` : ""} data-workload="${encoded}" data-metric-key="${html(selectionKey)}"${inactiveMetric ? ' data-workload-metric-inactive="true"' : ""}>
      <td class="workload-select-cell">${branch}<label class="workload-select-control" title="Select ${html(item.name)}"><input type="checkbox" data-select-workload="${html(selectionKey)}" data-request="${encoded}" aria-label="Select ${html(item.name)}" ${state.selectedWorkloads.has(selectionKey) ? "checked" : ""}></label></td>
      <td class="workload-identity"><a class="workload-name" href="${overviewHref}" aria-label="Open overview for ${html(item.name)}" title="${html(item.name)}">${workloadNameMarkup(workloadDisplayName(item, project))}</a></td>
      <td class="workload-state"><span class="workload-state-label ${statusBucket(item)}" title="${html([stateText, dockerWorkloadStateDetail(item)].filter(Boolean).join(" · "))}">${html(visibleState.charAt(0).toUpperCase() + visibleState.slice(1))}</span>${docker ? detailMarkup : ""}</td>
      ${docker ? `<td class="workload-location" title="${html(location)}">${secondary}</td>
      <td class="workload-routes">${routes || "—"}</td>
      <td class="workload-updates">${workloadUpdateContent(item, image.tag)}</td>`
      : `<td class="workload-location" colspan="3" headers="inventory-location inventory-state" title="${html(location)}"><div class="workload-cluster-scope">${secondary}${detailMarkup}</div></td>`}
      <td data-metric-cell="cpu">${metricCPUCell(metric)}</td>
      <td data-metric-cell="memory">${metricMemoryCell(metric)}</td>
      ${workloadActionCell(item, request)}
    </tr>`;
  }

  function workloadRowHeight() {
    return WORKLOAD_ROW_HEIGHT;
  }

  function workloadItemOffset(row) {
    return state.workloadRows[row]?.itemIndex ?? state.workloadViewItems.length;
  }

  function workloadPixelOffset(row, rowHeight) {
    // Each preceding row is either a workload or a shorter disclosure header.
    const items = workloadItemOffset(row);
    const groupHeight = WORKLOAD_GROUP_HEIGHT;
    return items * rowHeight + (row - items) * groupHeight;
  }

  function workloadRowAtOffset(offset, rowHeight) {
    let low = 0;
    let high = state.workloadRows.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (workloadPixelOffset(middle, rowHeight) <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  function workloadHiddenSelection(items) {
    if (!state.selectedWorkloads.size) return "";
    const count = items.reduce((total, item) => total + Number(state.selectedWorkloads.has(metricKey(item))), 0);
    return count ? `${count.toLocaleString()} selected` : "";
  }

  function workloadRunningGroupKey(connectionID, project) {
    return JSON.stringify([connectionID, project]);
  }

  function workloadRoutebellPath(connectionID) {
    return `/api/v1/connections/${encodeURIComponent(connectionID)}/docker/routebell`;
  }

  function refreshWorkloadRoutebell(connectionIDs) {
    if (workloadArea() !== "inventory") return;
    loadWorkloadRoutebell(state.connections.filter(connection => filterIncludes(connectionIDs, connection.id)));
  }

  function loadWorkloadRoutebell(connections) {
    for (const connection of connections.filter(directDockerConnection)) {
      void loadWorkloadRoutebellConnection(connection.id);
    }
  }

  async function loadWorkloadRoutebellConnection(connectionID) {
    const request = Symbol();
    state.workloadRoutebellRequests.set(connectionID, request);
    let groups = [];
    try {
      const status = await api(workloadRoutebellPath(connectionID));
      groups = status?.groups || [];
    } catch (error) {
      if (error instanceof AuthenticationRequired) return;
    }
    if (state.workloadRoutebellRequests.get(connectionID) !== request) return;
    state.workloadRoutebellRequests.delete(connectionID);
    const prior = state.workloadRoutebell.get(connectionID);
    const projects = new Map();
    const seen = new Set();
    for (const status of groups) {
      if (seen.has(status.project)) projects.delete(status.project);
      else projects.set(status.project, status);
      seen.add(status.project);
    }
    for (const [project, status] of prior || []) {
      if (state.workloadWakeRequests.has(workloadRunningGroupKey(connectionID, project))) projects.set(project, status);
    }
    if (projects.size) state.workloadRoutebell.set(connectionID, projects);
    else state.workloadRoutebell.delete(connectionID);
    if (prior?.size || projects.size) updateWorkloadView();
  }

  function workloadRoutebellSleep(group) {
    const status = group.project && state.workloadRoutebell.get(group.connectionID)?.get(group.project);
    return status?.state === "asleep" ? status : null;
  }

  async function wakeWorkloadProject(key) {
    const group = state.workloadRunningGroups.get(key);
    const status = group && workloadRoutebellSleep(group);
    if (!status?.can_wake || !canManageDockerConnection(group.connectionID) || state.workloadWakeRequests.has(key)) return;
    const request = Symbol();
    state.workloadWakeRequests.set(key, request);
    state.workloadRoutebellRequests.delete(group.connectionID);
    updateWorkloadView();
    try {
      const next = await api(`${workloadRoutebellPath(group.connectionID)}/wake`, {
        method: "POST",
        body: JSON.stringify({ project: group.project, group: status.group }),
      });
      if (state.workloadWakeRequests.get(key) !== request) return;
      state.workloadRoutebellRequests.delete(group.connectionID);
      const current = state.workloadRoutebell.get(group.connectionID) || new Map();
      if (next?.state) current.set(group.project, next);
      else current.delete(group.project);
      if (current.size) state.workloadRoutebell.set(group.connectionID, current);
      else state.workloadRoutebell.delete(group.connectionID);
      toast(next?.state === "awake" ? `${group.project} is awake.` : `Wake requested for ${group.project}.`);
      if (state.route?.path === "/workloads" && workloadArea() === "inventory") {
        refreshWorkloads([group.connectionID], { afterMutation: true });
      } else {
        state.workloadPendingConnections.add(group.connectionID);
      }
    } catch (error) {
      if (error instanceof AuthenticationRequired || state.workloadWakeRequests.get(key) !== request) return;
      toast(`Could not wake ${group.project}. ${error.message}`, "error");
      void loadWorkloadRoutebellConnection(group.connectionID);
    } finally {
      if (state.workloadWakeRequests.get(key) === request) {
        state.workloadWakeRequests.delete(key);
        updateWorkloadView();
      }
    }
  }

  function workloadAsleepEvidence(status) {
    const sleptAt = status.slept_at;
    const hasTime = sleptAt && Number.isFinite(Date.parse(sleptAt));
    const evidence = hasTime ? `Last confirmed Routebell sleep at ${formatTime(sleptAt, true)}` : "Routebell reports this project is asleep";
    return `<span class="workload-asleep" title="${html(evidence)}">
      <span>Asleep</span>${hasTime ? `<span aria-hidden="true">·</span><time datetime="${html(sleptAt)}" aria-label="${html(evidence)}">last sleep ${html(relativeTime(sleptAt))}</time>` : ""}</span>`;
  }

  function workloadDormantCounts({ stopped, paused }) {
    return [[stopped, "stopped"], [paused, "paused"]]
      .filter(([count]) => count > 0)
      .map(([count, label]) => `${count.toLocaleString()} ${label}`);
  }

  function workloadGroupHealth({ issues }) {
    return ["bad", "warn"].map(bucket => {
      const { count, names } = issues[bucket];
      if (!count) return "";
      const label = `${count.toLocaleString()} ${bucket === "bad" ? "failed" : count === 1 ? "warning" : "warnings"}`;
      const remaining = count - names.length;
      const evidence = html(`${label} · ${names.join(", ")}${remaining ? ` and ${remaining.toLocaleString()} more` : ""}`);
      return `<span class="workload-group-health ${bucket}" title="${evidence}"><span aria-hidden="true">${label}</span><span class="sr-only">${evidence}</span></span>`;
    }).join(" ");
  }

  function workloadRunningHeader(group, index) {
    const open = !state.workloadCollapsedGroups.has(group.key);
    const title = group.project || "Standalone containers";
    const running = group.running;
    const totalRunning = group.metricKeys.length;
    const count = running < totalRunning ? `${running.toLocaleString()} of ${totalRunning.toLocaleString()}` : running.toLocaleString();
    const dormantCounts = workloadDormantCounts(group);
    const counts = [running ? `${count} running` : "", ...dormantCounts].filter(Boolean).join(" · ");
    const routebell = workloadRoutebellSleep(group);
    const waking = routebell && state.workloadWakeRequests.has(group.key);
    const canWake = routebell?.can_wake && canManageDockerConnection(group.connectionID);
    const health = open ? "" : workloadGroupHealth(group);
    const failures = open ? 0 : group.issues.bad.count;
    const warnings = open ? 0 : group.issues.warn.count;
    const updates = group.updates ? `${group.updates.toLocaleString()} ${group.updates === 1 ? "update" : "updates"}` : "";
    const status = running ? `${running.toLocaleString()} running`
      : dormantCounts.length > 1 ? `${(group.stopped + group.paused).toLocaleString()} inactive` : dormantCounts[0];
    const compactLabel = failures && warnings ? `${(failures + warnings).toLocaleString()} issues`
      : failures ? `${failures.toLocaleString()} failed`
      : warnings ? `${warnings.toLocaleString()} ${warnings === 1 ? "warning" : "warnings"}`
      : routebell ? "" : updates || status;
    const compact = compactLabel ? `<span class="workload-group-compact ${failures ? "bad" : warnings ? "warn" : ""}" aria-hidden="true">${compactLabel}</span>` : "";
    const connection = `<span class="workload-running-connection" title="${html(group.connection)}">${workloadIcon("node")}<span>${html(group.connection)}</span></span>`;
    const details = `<span class="workload-exited-count" title="${counts}">${counts}</span>
      ${updates ? `<span class="workload-image-update" title="Running containers with a new build or a newer published tag">${updates}</span>` : ""}
      <span class="workload-exited-selection">${open ? "" : workloadHiddenSelection(group.items)}</span>`;
    const disclosure = `<button type="button" class="workload-exited-toggle workload-running-toggle" data-action="toggle-running-workloads" data-group="${html(group.key)}" aria-expanded="${open}">
      <span class="workload-exited-chevron" aria-hidden="true"></span>
      ${workloadIcon("layers")}
      <span class="workload-running-identity"><span class="workload-running-name" title="${html(title)}">${html(title)}</span>
        ${compact} ${routebell ? workloadAsleepEvidence(routebell) : `<span class="workload-running-detail">${health} ${details} ${connection}</span>`}</span>
    </button>`;
    return `<tr class="workload-running-header" data-running-group="${html(group.key)}" aria-rowindex="${index + 2}">
    <td colspan="6" class="workload-running-summary">
      ${routebell ? `<div class="workload-sleep-summary">
        ${disclosure}
        ${canWake ? `<button type="button" class="workload-wake-project" data-action="wake-workload-project" data-group="${html(group.key)}" aria-label="${html(waking ? `Waking ${title}` : `Wake project ${title}`)}" aria-disabled="${Boolean(waking)}">${waking ? "Waking…" : '<span class="workload-wake-label">Wake project</span><span class="workload-wake-compact">Wake</span>'}</button>` : ""}
        <span class="workload-sleep-details">${health} ${connection} ${details}</span>
      </div>` : disclosure}
    </td>
    <td class="workload-group-cpu">${workloadGroupMetricCell(group, "cpu")}</td>
    <td class="workload-group-memory">${workloadGroupMetricCell(group, "memory")}</td>
    <td class="workload-running-actions">${group.project ? `<a class="workload-group-topology" href="#/topology?${html(new URLSearchParams({connection_id: group.connectionID, project: group.project}).toString())}" title="Open ${html(group.project)} topology" aria-label="Open ${html(group.project)} topology">${workloadIcon("topology")}</a>` : ""}</td></tr>`;
  }

  function workloadWindowRows(start, end, groupStart, groupEnd) {
    const rowHeight = workloadRowHeight();
    start = Math.max(groupStart, Math.min(start, groupEnd));
    end = Math.max(start, Math.min(end, groupEnd));
    const height = row => workloadPixelOffset(row, rowHeight);
    const rows = [];
    if (start > groupStart) rows.push(workloadSpacerRow(height(start) - height(groupStart)));
    for (let index = start; index < end; index += 1) {
      const { group, itemIndex } = state.workloadRows[index];
      const rowIndex = index + Number(index >= state.workloadMainRowCount);
      rows.push(group ? workloadRunningHeader(group, rowIndex) : workloadRow(state.workloadViewItems[itemIndex], rowIndex));
    }
    if (end < groupEnd) rows.push(workloadSpacerRow(height(groupEnd) - height(end)));
    return rows.join("");
  }

  function workloadTableRowCount() {
    return 1 + state.workloadRows.length + Number(state.workloadExitedItems.length > 0);
  }

  function updateWorkloadGroupSelection() {
    const target = document.getElementById("workload-exited-selection");
    if (!target) return;
    target.textContent = state.workloadExitedOpen ? "" : workloadHiddenSelection(state.workloadExitedItems);
    const main = document.getElementById("workload-main-rows");
    for (const toggle of main.querySelectorAll('.workload-running-toggle[aria-expanded="false"]')) {
      const group = state.workloadRunningGroups.get(toggle.dataset.group);
      if (group) toggle.closest("td").querySelector(".workload-exited-selection").textContent = workloadHiddenSelection(group.items);
    }
  }

  function toggleRunningWorkloads(button) {
    const key = button.dataset.group;
    if (!state.workloadRunningGroups.has(key)) return;
    if (!state.workloadCollapsedGroups.delete(key)) state.workloadCollapsedGroups.add(key);
    button.focus({ preventScroll: true });
    setWorkloadViewItems(workloadImageUpdateView(filteredWorkloads()));
    updateWorkloadWindow(true);
    if (state.selectedWorkloads.size) updateWorkloadSelectionBar();
  }

  function toggleExitedWorkloads(button) {
    state.workloadExitedOpen = !state.workloadExitedOpen;
    button.focus({ preventScroll: true });
    setWorkloadViewItems(workloadImageUpdateView(filteredWorkloads()));
    updateWorkloadWindow(true);
    if (state.selectedWorkloads.size) updateWorkloadSelectionBar();
    if (!state.workloadExitedOpen || !state.workloadExitedItems.length) return;
    const viewport = document.getElementById("workload-table-scroll");
    const table = viewport.querySelector(".workload-table");
    const rowHeight = workloadRowHeight();
    const mainHeight = workloadPixelOffset(state.workloadMainRowCount, rowHeight);
    const firstExitedBottom = table.tHead.offsetHeight + mainHeight + button.offsetHeight + rowHeight;
    if (firstExitedBottom > viewport.scrollTop + viewport.clientHeight) {
      viewport.scrollTop = mainHeight;
      state.workloadWindowScrollTop = viewport.scrollTop;
      updateWorkloadWindow();
    }
  }

  function workloadSpacerRow(height) {
    return `<tr class="workload-virtual-spacer" aria-hidden="true"><td colspan="9" style="height:${height}px"></td></tr>`;
  }

  function workloadResultTotal(count) {
    if (state.workloadUpdatesScope) return `${count.toLocaleString()} ${count === 1 ? "workload" : "workloads"} with updates`;
    const filters = state.filters;
    const filtered = Boolean(filters.search || filterValues(filters.connection).length || filterValues(filters.namespace).length || filters.status);
    return `${count.toLocaleString()} ${filtered ? (count === 1 ? "match" : "matches") : (count === 1 ? "workload" : "workloads")}`;
  }

  function workloadResultState() {
    const selected = state.filters.status;
    const counts = state.workloadStateCounts;
    const known = counts.stopped + counts.paused + counts.exited === counts.other;
    const inactive = known ? ["stopped", "paused", "exited"].filter(state => counts[state]) : [];
    const inactiveLabel = inactive.length > 1 ? "inactive" : inactive[0];
    const labels = { good: "ready", warn: counts.warn === 1 ? "needs attention" : "need attention", bad: "failed", other: inactiveLabel || "other" };
    return Object.entries(labels).filter(([bucket]) => selected ? selected === bucket : counts[bucket])
      .map(([bucket, label]) => {
        const breakdown = bucket === "other" && inactive.length > 1
          ? inactive.map(state => `${counts[state].toLocaleString()} ${state}`).join(" · ") : "";
        const action = selected ? "Clear state filter" : "Show matching workloads";
        const title = breakdown ? `${action} · ${breakdown}` : action;
        return `<button type="button" class="workload-state-filter ${bucket}" data-action="filter-workload-state" data-state="${selected ? "" : bucket}" title="${title}"><strong>${counts[bucket].toLocaleString()}</strong> ${label}${breakdown ? `<span class="sr-only">${breakdown}</span>` : ""}${selected ? '<span aria-hidden="true">×</span><span class="sr-only">Clear state filter</span>' : ""}</button>`;
      }).join("");
  }

  function workloadResultRange(start, end, total) {
    if (start === end || (start === 0 && end === total)) return "";
    return `Showing ${(start + 1).toLocaleString()}–${end.toLocaleString()}`;
  }

  function workloadMetricsAction() {
    if (state.workloadMetricsLoading) return `<button type="button" class="table-text-action" disabled>Loading metrics…</button>`;
    if (!state.workloadMetricsDeferred) return "";
    const label = state.workloadMetricsLoaded ? "Refresh metrics" : "Load metrics";
    return `<button type="button" class="table-text-action" data-action="load-workload-metrics" title="Load CPU and memory for the current inventory">${label}</button>`;
  }

  function workloadResultActions() {
    return `${workloadOverviewReturnAction()}${workloadMetricsAction()}`;
  }

  function workloadOverviewReturnAction() {
    const filters = state.filters;
    const baseItems = state.workloads.filter(item => {
      return filterIncludes(filters.connection, item.connection_id)
        && (!filters.status || statusBucket(item) === filters.status);
    });
    if (baseItems.length <= WORKLOAD_OVERVIEW_THRESHOLD) return "";
    const model = workloadOverviewModel(baseItems);
    const label = `Browse ${model.plural}`;
    return `<button type="button" class="table-text-action" data-action="show-workload-overview">${label}</button>`;
  }

  function bindWorkloadViewport() {
    const viewport = document.getElementById("workload-table-scroll");
    if (!viewport || viewport.dataset.bound === "true") return;
    viewport.dataset.bound = "true";
    viewport.scrollTop = state.workloadWindowScrollTop;
    viewport.addEventListener("scroll", () => {
      const menu = viewport.querySelector(".workload-action-menu .connection-menu:not([hidden])");
      if (menu) {
        const trigger = menu.parentElement.getBoundingClientRect();
        const bounds = viewport.getBoundingClientRect();
        const headerBottom = viewport.querySelector("thead").getBoundingClientRect().bottom;
        if (trigger.bottom <= headerBottom || trigger.top >= bounds.bottom || trigger.right <= bounds.left || trigger.left >= bounds.right) {
          closeConnectionMenus();
        } else {
          positionConnectionActionMenu(menu);
        }
      }
      state.workloadWindowScrollTop = viewport.scrollTop;
      state.workloadScrollActive = true;
      if (state.workloadScrollIdleTimer) clearTimeout(state.workloadScrollIdleTimer);
      state.workloadScrollIdleTimer = setTimeout(() => {
        state.workloadScrollIdleTimer = 0;
        state.workloadScrollActive = false;
        flushPendingWorkloadView();
      }, 140);
      if (state.workloadWindowFrame) return;
      state.workloadWindowFrame = requestAnimationFrame(() => {
        state.workloadWindowFrame = 0;
        updateWorkloadWindow();
      });
    }, { passive: true });
    updateWorkloadWindow(true);
  }

  function updateWorkloadWindow(force = false) {
    if (workloadActionMenuOpen()) {
      state.workloadViewPending = true;
      return;
    }
    const viewport = document.getElementById("workload-table-scroll");
    const table = viewport?.querySelector(".workload-table");
    if (!table) return;
    const body = document.getElementById("workload-main-rows");
    const exitedBody = document.getElementById("workload-exited-rows");
    const exitedHeader = document.getElementById("workload-exited-header");
    const exitedToggle = document.getElementById("workload-exited-toggle");
    const exitedCount = state.workloadExitedItems.length;
    const modelChanged = body.dataset.windowVersion !== String(state.workloadViewVersion);
    if (modelChanged) {
      if (!exitedCount && document.activeElement === exitedToggle) viewport.focus({ preventScroll: true });
      exitedHeader.hidden = !exitedCount;
      exitedBody.hidden = !exitedCount || !state.workloadExitedOpen;
      exitedHeader.rows[0].setAttribute("aria-rowindex", String(state.workloadMainRowCount + 2));
      exitedToggle.setAttribute("aria-expanded", String(state.workloadExitedOpen));
      const exitedCountLabel = document.getElementById("workload-exited-count");
      const countLabel = exitedCount.toLocaleString();
      if (exitedCountLabel.textContent !== countLabel) exitedCountLabel.textContent = countLabel;
      document.getElementById("workload-exited-selection").textContent = state.workloadExitedOpen ? "" : workloadHiddenSelection(state.workloadExitedItems);
    }
    const rowHeight = workloadRowHeight();
    const rowCount = state.workloadRows.length;
    const mainHeight = workloadPixelOffset(state.workloadMainRowCount, rowHeight);
    const dividerHeight = exitedHeader.offsetHeight;
    const rowOffset = position => position - Math.min(dividerHeight, Math.max(0, position - mainHeight));
    const viewportHeight = Math.max(rowHeight, viewport.clientHeight - table.tHead.offsetHeight);
    const firstVisible = workloadRowAtOffset(rowOffset(viewport.scrollTop), rowHeight);
    const visibleEnd = Math.min(rowCount, workloadRowAtOffset(rowOffset(viewport.scrollTop + viewportHeight - 1), rowHeight) + 1);
    const range = document.getElementById("workload-result-range");
    if (range) range.textContent = workloadResultRange(workloadItemOffset(firstVisible), workloadItemOffset(visibleEnd), state.workloadViewItems.length);
    const currentStart = Number(body.dataset.windowStart);
    const currentEnd = Number(body.dataset.windowEnd);
    if (!force && !modelChanged && body.dataset.rowHeight === String(rowHeight)
        && firstVisible >= currentStart && visibleEnd <= currentEnd) return;
    const start = Math.max(0, firstVisible - WORKLOAD_OVERSCAN);
    const end = Math.min(rowCount, visibleEnd + WORKLOAD_OVERSCAN);
    const signature = `${state.workloadViewVersion}:${start}:${end}:${rowHeight}`;
    if (!force && body.dataset.window === signature) return;
    body.dataset.window = signature;
    body.dataset.windowStart = String(start);
    body.dataset.windowEnd = String(end);
    body.dataset.windowVersion = String(state.workloadViewVersion);
    body.dataset.rowHeight = String(rowHeight);
    const focused = document.activeElement;
    const focusedRow = table.contains(focused) && focused.closest("[data-metric-key]");
    const controls = "input, a, button";
    const controlIndex = focusedRow ? [...focusedRow.querySelectorAll(controls)].indexOf(focused) : -1;
    body.innerHTML = workloadWindowRows(start, end, 0, state.workloadMainRowCount);
    exitedBody.innerHTML = workloadWindowRows(start, end, state.workloadMainRowCount, rowCount);
    if (focused?.matches(".workload-running-toggle, .workload-group-topology, .workload-wake-project")) {
      const previous = focused.closest("[data-running-group]");
      const groupRow = [...body.querySelectorAll("[data-running-group]")].find(row => row.dataset.runningGroup === previous.dataset.runningGroup);
      const selector = focused.matches("a") ? ".workload-group-topology" : `[data-action="${focused.dataset.action}"]`;
      const groupControl = groupRow?.querySelector(selector);
      (groupControl || groupRow?.querySelector(".workload-running-toggle") || viewport).focus({ preventScroll: true });
    } else if (controlIndex >= 0) {
      const replacement = [...table.querySelectorAll("[data-metric-key]")].find(row => row.dataset.metricKey === focusedRow.dataset.metricKey);
      const actionControl = focused.closest(".workload-row-actions, .workload-updates") && (focused.dataset.action || focused.href);
      let next;
      if (actionControl) {
        next = [...(replacement?.querySelectorAll(".workload-row-actions :is(button, a), .workload-update-button") || [])].find(control => !control.disabled && (control.dataset.action || control.href) === actionControl);
      } else if (focused.closest(".workload-identity")) {
        next = [...(replacement?.querySelectorAll(".workload-identity :is(a, button)") || [])].find(control =>
          control.className === focused.className && (!control.matches("a") || control.href === focused.href));
      } else {
        next = replacement?.querySelectorAll(controls)[controlIndex];
      }
      (next || replacement?.querySelector(".workload-name") || viewport).focus({ preventScroll: true });
    }
    table.setAttribute("aria-rowcount", String(workloadTableRowCount()));
    const total = document.getElementById("workload-result-total");
    const actions = document.getElementById("workload-result-actions");
    if (total) total.textContent = workloadResultTotal(state.workloadMainCount + exitedCount);
    if (actions) actions.innerHTML = workloadResultActions();
  }
