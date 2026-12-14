  const resourceKinds = {
    images: { label: "Images", item: "image", metadata: "Size" },
    volumes: { label: "Volumes", item: "volume", metadata: "Driver" },
    networks: { label: "Networks", item: "network", metadata: "Driver" },
  };
  const resourceUsage = { referenced: "Referenced", unused: "Unused", unknown: "Unknown" };
  const resourcePageSize = 60;
  const resourceRefreshAge = 30_000;
  const dockerResources = { connection: "", inventory: null, fetchedAt: 0, controller: null, focus: null };

  function resourcesRoute(params = {}) {
    const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value)).toString();
    return query ? `/resources?${query}` : "/resources";
  }

  function resourceRouteState(params) {
    const kind = params.get("kind");
    const usage = params.get("usage");
    const page = Number(params.get("page"));
    return {
      connection_id: (params.get("connection_id") || "").slice(0, 128),
      kind: Object.hasOwn(resourceKinds, kind) ? kind : "images",
      q: (params.get("q") || "").slice(0, 200),
      usage: Object.hasOwn(resourceUsage, usage) ? usage : "",
      project: (params.get("project") || "").slice(0, 512),
      workload: (params.get("workload") || "").slice(0, 512),
      resource: (params.get("resource") || "").slice(0, 512),
      page: Number.isSafeInteger(page) && page > 1 ? Math.min(page, 100) : "",
      from: resourceRelatedRoute(params.get("from"), ["/activity", "/topology"]),
    };
  }

  function resourceRelatedRoute(value, allowed) {
    if (!value || value.length > 6000) return "";
    return allowed.includes(value.split("?", 1)[0]) ? value : "";
  }

  function resourceReturnParams() {
    const returnTo = resourceRelatedRoute(routeInfo().params.get("resources_return"), ["/resources"]);
    return returnTo ? { resources_return: returnTo } : {};
  }

  function resourceBackLink() {
    const { resources_return: returnTo } = resourceReturnParams();
    return returnTo ? `<a class="btn ghost small activity-back" href="#${html(returnTo)}">← Resources</a>` : "";
  }

  function openResourceScope(connectionID, context) {
    if (!connectionID) return "";
    return resourcesRoute({ connection_id: connectionID, ...context, from: location.hash.slice(1) });
  }

  function resourceConnections() {
    return state.connections.filter(item => item.kind === "docker" && item.mode === "direct");
  }

  function stopResourceInventory() {
    dockerResources.controller?.abort();
    dockerResources.controller = null;
  }

  function clearResourceInventory() {
    stopResourceInventory();
    dockerResources.connection = "";
    dockerResources.inventory = null;
    dockerResources.fetchedAt = 0;
    dockerResources.focus = null;
  }

  function renderResourcePage(selection, content, connection, actions = "", tabs = "") {
    const origin = selection.from ? navigation.parseRoute(selection.from) : null;
    const back = origin ? `<a class="btn ghost small activity-back" href="#${html(selection.from)}">← ${origin.path === "/topology" ? "Compose topology" : "Workload"}</a>` : "";
    if (selection.workload && selection.connection_id) {
      const project = origin?.params.get("connection_id") === selection.connection_id
        ? origin.params.get(origin.path === "/topology" ? "project" : "topology_project") : "";
      const request = { connection_id: selection.connection_id, kind: "Container", name: selection.workload, topology_project: selection.project || project || "", targets: [] };
      const workload = state.workloads.find(item => matchesWorkloadRequest(item, request));
      shell(`<section class="page activity-page resources-page">
        ${workloadViewHeader(request, "resources", workload, connection, request.name, back, actions)}
        ${tabs}
        ${content}
      </section>`, "workloads");
      if (connection && !workload && !state.workloadCachedConnections.has(connection.id)) {
        hydrateActivityContext(request, ++state.activityRenderID, "resources");
      }
      return;
    }
    shell(`<section class="page resources-page">
      ${back}
      <header class="page-header resources-header">
        <h1 class="page-title">Resources</h1>
        ${tabs}
        ${actions ? `<div class="header-actions">${actions}</div>` : ""}
      </header>
      ${content}
    </section>`, "resources");
  }

  async function renderDockerResources(params) {
    const route = state.route;
    const selection = resourceRouteState(params);
    if (!state.connections.length) {
      renderResourcePage(selection, '<div class="loading" role="status">Loading…</div>');
      try {
        await loadConnections();
      } catch (error) {
        if (route !== state.route || error instanceof AuthenticationRequired) return;
        renderResourcePage(selection, `<div class="notice error" role="alert">${html(error.message)}</div><button type="button" class="btn" data-nav="${html(resourcesRoute(selection))}">Retry</button>`);
        return;
      }
      if (route !== state.route) return;
    }
    const connections = resourceConnections();
    if (!selection.connection_id && connections.length) {
      selection.connection_id = connections[0].id;
      history.replaceState(history.state, "", `#${resourcesRoute(selection)}`);
    }
    const connection = connections.find(item => item.id === selection.connection_id);
    const contextual = Boolean(selection.workload && selection.connection_id);
    const connectionPicker = !contextual && connections.length ? resourceConnectionControl(connections, selection.connection_id) : "";
    const tabs = connection ? `<nav class="view-tabs resource-kind-tabs" aria-label="Resource type">${Object.entries(resourceKinds).map(([kind, item]) => `<a class="view-tab ${kind === selection.kind ? "active" : ""}" ${kind === selection.kind ? 'aria-current="page"' : ""} href="#${html(resourcesRoute({ ...selection, kind, resource: "", page: "" }))}">${item.label}</a>`).join("")}</nav>` : "";
    renderResourcePage(selection, connection ? `
        <div class="resource-filter-bar">
          <label class="resource-search"><span class="sr-only">Search ${resourceKinds[selection.kind].label.toLowerCase()}</span><input id="resource-search" class="field" type="search" placeholder="Search ${resourceKinds[selection.kind].label.toLowerCase()}…" autocomplete="off" maxlength="200" value="${html(selection.q)}"></label>
          ${connectionPicker}
          ${resourceUsageControl(selection.usage)}
          ${!contextual && (selection.project || selection.workload) ? `<a class="resource-scope" title="Clear resource scope" href="#${html(resourcesRoute({ ...selection, workload: "", project: "", resource: "", page: "" }))}"><span>${html(selection.workload || selection.project)}</span><span aria-hidden="true">×</span><span class="sr-only">Clear resource scope</span></a>` : ""}
        </div>
        <div id="resource-results"></div>` : `
        ${connectionPicker ? `<div class="resource-filter-bar">${connectionPicker}</div>` : ""}
        <div class="resource-empty"><h2>${connections.length ? "Docker connection unavailable" : "No direct Docker connections"}</h2><p>${contextual ? "Resources require an available direct Docker connection." : connections.length ? "Choose a Docker connection to view its resources." : "Add a Docker connection from Connections to view its images, volumes, and networks."}</p>${connections.length ? "" : '<a class="btn" href="#/connections">Open connections</a>'}</div>`,
      connection, connection ? '<button type="button" class="btn" data-action="refresh-docker-resources">Refresh</button>' : "", tabs);
    bindResourceFilters(selection);
    if (!connection) return;
    if (dockerResources.connection === selection.connection_id && dockerResources.inventory) {
      drawResourceResults(selection);
      if (Date.now() - dockerResources.fetchedAt < resourceRefreshAge) return;
    }
    await fetchResourceInventory(selection);
  }

  function resourceConnectionControl(connections, selected) {
    return resourcePicker("resource-connection", "Docker connection", "Choose a Docker connection", connections.map(item => [item.id, item.name]), selected);
  }

  function resourceUsageControl(selected) {
    return resourcePicker("resource-usage", "Container reference usage", "Any usage", [["all", "Any usage"], ...Object.entries(resourceUsage)], selected || "all");
  }

  function resourcePicker(id, label, placeholder, options, selected, showLabel = false) {
    const selectedLabel = options.find(([value]) => value === selected)?.[1] || "";
    return `<ui-combobox id="${id}" class="resource-picker" auto-highlight="always" default-value="${html(selectedLabel ? selected : "")}">
      ${showLabel ? `<span class="resource-picker-label">${label}</span>` : ""}
      <div class="resource-picker-field">
        <ui-combobox-input><input class="field" aria-label="${label}" placeholder="${placeholder}" value="${html(selectedLabel)}" autocomplete="off"></ui-combobox-input>
        <ui-combobox-trigger><button type="button" aria-label="Show ${label.toLowerCase()} options"><span aria-hidden="true"></span></button></ui-combobox-trigger>
      </div>
      <ui-combobox-content class="resource-picker-popup" align="start" side-offset="5" hidden>
        <ui-combobox-empty>No options found</ui-combobox-empty>
        <ui-combobox-list>${options.map(([value, name]) => `<ui-combobox-item value="${html(value)}" label="${html(name)}"><span>${html(name)}</span><ui-combobox-item-indicator aria-hidden="true">✓</ui-combobox-item-indicator></ui-combobox-item>`).join("")}</ui-combobox-list>
      </ui-combobox-content>
    </ui-combobox>`;
  }

  function bindResourceFilters(selection) {
    document.getElementById("resource-connection")?.addEventListener("valuechange", ({ detail }) => {
      if (!detail.value || detail.value === selection.connection_id) return;
      const current = resourceRouteState(routeInfo().params);
      navigate(resourcesRoute({ ...current, connection_id: detail.value, workload: "", project: "", resource: "", page: "", from: "" }));
    });
    document.getElementById("resource-search")?.addEventListener("input", ({ target }) => {
      replaceResourceFilters({ q: target.value, resource: "" });
    });
    document.getElementById("resource-usage")?.addEventListener("valuechange", ({ detail }) => {
      if (!detail.value) return;
      replaceResourceFilters({ usage: detail.value === "all" ? "" : detail.value, resource: "" });
    });
    document.getElementById("resource-results")?.addEventListener("click", event => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const link = event.target.closest("[data-resource-focus]");
      if (!link) return;
      const { resourceFocus: id } = link.dataset;
      dockerResources.focus = id;
      if (link.hash === location.hash) focusResourceResult();
    });
  }

  function focusResourceResult() {
    const id = dockerResources.focus;
    if (!id) return;
    dockerResources.focus = null;
    (document.getElementById(id) || document.getElementById("resource-search"))?.focus();
  }

  function resourceSize(bytes) {
    return bytes === 0 ? "0 B" : formatBytes(bytes);
  }

  function replaceResourceFilters(changes) {
    const selection = { ...resourceRouteState(routeInfo().params), page: "", ...changes };
    const hash = `#${resourcesRoute(selection)}`;
    history.replaceState(history.state, "", hash);
    const currentTab = document.querySelector('#workload-view-tabs a[aria-current="page"]');
    if (currentTab) currentTab.href = hash;
    if (dockerResources.inventory && dockerResources.connection === selection.connection_id) drawResourceResults(selection);
  }

  async function fetchResourceInventory(selection) {
    const results = document.getElementById("resource-results");
    const button = document.querySelector('[data-action="refresh-docker-resources"]');
    stopResourceInventory();
    const controller = new AbortController();
    dockerResources.controller = controller;
    const retained = dockerResources.connection === selection.connection_id && dockerResources.inventory;
    results?.setAttribute("aria-busy", "true");
    if (!retained && results) results.innerHTML = '<div class="loading" role="status">Reading Docker resources…</div>';
    if (button) button.disabled = true;
    try {
      const response = await api(`/api/v1/connections/${encodeURIComponent(selection.connection_id)}/docker/resources`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      dockerResources.connection = selection.connection_id;
      dockerResources.inventory = response;
      dockerResources.fetchedAt = Date.now();
      drawResourceResults(resourceRouteState(routeInfo().params));
    } catch (error) {
      if (controller.signal.aborted || error instanceof AuthenticationRequired || !results) return;
      const message = retained ? `Refresh failed. Showing the last inventory. ${error.message}` : error.message;
      if (retained) drawResourceResults(resourceRouteState(routeInfo().params), message);
      else results.innerHTML = `<div class="notice error" role="alert">${html(message)}</div>`;
    } finally {
      if (dockerResources.controller === controller) dockerResources.controller = null;
      if (button?.isConnected) button.disabled = false;
      results?.removeAttribute("aria-busy");
    }
  }

  function resourceInScope(item, selection) {
    const references = item.references || [];
    if (selection.workload) return references.some(ref => ref.name === selection.workload);
    if (!selection.project) return true;
    return item.compose_project === selection.project || references.some(ref => ref.compose_project === selection.project);
  }

  function resourceMatches(item, selection) {
    if (selection.usage && selection.usage !== item.usage) return false;
    if (!resourceInScope(item, selection)) return false;
    const query = selection.q.trim().toLowerCase();
    if (!query) return true;
    return [item.id, item.name, item.driver, item.scope, item.compose_project, item.compose_name, ...(item.tags || [])]
      .some(value => value?.toLowerCase().includes(query));
  }

  function drawResourceResults(selection, error = "") {
    const target = document.getElementById("resource-results");
    if (!target) return;
    const inventory = dockerResources.inventory;
    const collection = inventory[selection.kind];
    const items = collection.items || [];
    const matched = items.filter(item => resourceMatches(item, selection));
    const pages = Math.max(1, Math.ceil(matched.length / resourcePageSize));
    const page = Math.min(selection.page || 1, pages);
    const start = (page - 1) * resourcePageSize;
    const pageItems = matched.slice(start, start + resourcePageSize);
    const selected = items.find(item => item.id === selection.resource && resourceInScope(item, selection));
    const limitedScope = (selection.workload || selection.project) && items.some(item => item.reference_count > (item.references || []).length);
    const warning = collection.status === "partial"
      ? "Inventory is incomplete. Usage and reference counts may be incomplete."
      : limitedScope ? "Some container references are omitted, so this scope may miss matches." : "";
    const available = collection.status !== "unavailable";
    const type = resourceKinds[selection.kind];
    target.innerHTML = `
      ${error ? `<div class="notice error" role="alert">${html(error)}</div>` : ""}
      ${warning ? `<div class="notice warning" role="status">${html(warning)}</div>` : ""}
      <div class="resource-result-summary">
        <span role="status">${available ? `${matched.length.toLocaleString()}${matched.length === items.length ? "" : ` of ${items.length.toLocaleString()}`} ${items.length === 1 && matched.length === 1 ? type.item : type.label.toLowerCase()}` : `${type.label} unavailable`}</span>
        <time datetime="${html(inventory.observed_at)}">Read ${html(formatTime(inventory.observed_at))}</time>
      </div>
      <div class="resource-content ${selected ? "resource-content-selected" : ""}">
        ${available ? resourceTable(pageItems, selection, type, collection.status === "partial") : `<div class="resource-empty"><h2>${type.label} unavailable</h2><p>Docker did not return the ${type.item} list. Refresh to try again.</p></div>`}
        ${selected ? resourceDetail(selected, selection, type, collection.status === "partial", pageItems.indexOf(selected)) : selection.resource && available ? '<p class="notice info">This resource is no longer in the current inventory.</p>' : ""}
      </div>
      ${pages > 1 ? resourcePagination(selection, page, pages) : ""}`;
    focusResourceResult();
  }

  function resourceTable(items, selection, type, partial) {
    if (!items.length) {
      const filtered = selection.q || selection.usage || selection.project || selection.workload;
      const clearable = selection.q || selection.usage || (!selection.workload && selection.project);
      const cleared = { ...selection, q: "", usage: "", resource: "", page: "", project: selection.workload ? selection.project : "" };
      return `<div class="resource-empty"><h2>${filtered ? `No matching ${type.label.toLowerCase()}` : `No ${type.label.toLowerCase()} returned`}</h2>${clearable ? `<a class="btn" href="#${html(resourcesRoute(cleared))}">Clear filters</a>` : ""}</div>`;
    }
    return `<div class="table-scroll" role="region" aria-label="${type.label} inventory" tabindex="0"><table class="data-table resource-table">
      <thead><tr><th scope="col" aria-label="${type.item} name">Name</th><th scope="col">Usage</th><th scope="col">${type.metadata}</th></tr></thead>
      <tbody>${items.map((item, index) => {
        const active = item.id === selection.resource;
        const id = item.id.startsWith("sha256:") ? item.id.slice(7, 19) : item.id.slice(0, 12);
        const subtitle = selection.kind === "images" || selection.kind === "networks" ? id : item.compose_project;
        const value = selection.kind === "images" ? (item.size_bytes == null ? "—" : resourceSize(item.size_bytes)) : item.driver || "—";
        return `<tr class="${active ? "resource-row-selected" : ""}">
          <th scope="row" title="${html(item.name)}${subtitle ? ` · ${html(subtitle)}` : ""}"><a id="resource-row-${index}" class="resource-name" data-resource-focus="resource-detail-title" href="#${html(resourcesRoute({ ...selection, resource: item.id }))}" ${active ? 'aria-current="true"' : ""}>${html(item.name)}</a>${subtitle ? ` <small>· ${html(subtitle)}</small>` : ""}</th>
          <td><span class="resource-usage-state ${html(item.usage)}">${html(resourceUsage[item.usage] || "Unknown")}</span>${item.reference_count ? ` <small>· ${partial ? "≥ " : ""}${item.reference_count.toLocaleString()} ${item.reference_count === 1 ? "container" : "containers"}</small>` : ""}</td>
          <td>${html(value)}</td>
        </tr>`;
      }).join("")}</tbody></table></div>`;
  }

  function resourceDetail(item, selection, type, partial, rowIndex) {
    const resourcePath = resourcesRoute(selection);
    const references = item.references || [];
    const projectLink = project => `/topology?${new URLSearchParams({ connection_id: selection.connection_id, project, resources_return: resourcePath })}`;
    const facts = [
      ["ID", item.id === item.name ? "" : item.id, "mono"],
      ["Driver", item.driver, ""],
      ["Scope", item.scope, ""],
      ["Size", item.size_bytes == null ? "" : resourceSize(item.size_bytes), ""],
      ["Created", item.created_at ? formatTime(item.created_at, true) : "", ""],
      ["Compose name", item.compose_name, ""],
    ];
    return `<aside class="resource-detail" aria-labelledby="resource-detail-title">
      <header>
        <div><div class="resource-detail-kind">${type.item}</div><h2 id="resource-detail-title" tabindex="-1">${html(item.name)}</h2></div>
        <a class="btn ghost small" data-resource-focus="${rowIndex >= 0 ? `resource-row-${rowIndex}` : "resource-search"}" href="#${html(resourcesRoute({ ...selection, resource: "" }))}" aria-label="Close resource details">Close</a>
      </header>
      ${facts.some(([, value]) => value) ? `<dl>${facts.filter(([, value]) => value).map(([label, value, format]) => `<div><dt>${label}</dt><dd class="${format}">${html(value)}</dd></div>`).join("")}</dl>` : ""}
      ${item.tags?.length > 1 ? `<section><h3>Tags</h3><ul class="resource-tags">${item.tags.map(tag => `<li><code>${html(tag)}</code></li>`).join("")}</ul></section>` : ""}
      ${item.compose_project ? `<section><h3>Compose project</h3><a href="#${html(projectLink(item.compose_project))}">${html(item.compose_project)}</a></section>` : ""}
      <section>
        <h3>Container references${item.reference_count ? ` <span>${partial ? "≥ " : ""}${item.reference_count.toLocaleString()}</span>` : ""}</h3>
        ${references.length ? `<div class="table-scroll resource-references" role="region" aria-label="Container references" tabindex="0"><table class="data-table">
          <thead><tr><th scope="col">Container</th><th scope="col">State</th><th scope="col">Compose project / service</th></tr></thead><tbody>${references.map(ref => {
          const activityPath = `/activity?${new URLSearchParams({ connection_id: selection.connection_id, kind: "Container", name: ref.name, topology_project: ref.compose_project || "", resources_return: resourcePath })}`;
          return `<tr><th scope="row"><a href="#${html(activityPath)}">${html(ref.name)}</a></th><td>${html(ref.state || "—")}</td>
            <td>${ref.compose_project ? `<a href="#${html(projectLink(ref.compose_project))}">${html([ref.compose_project, ref.compose_service].filter(Boolean).join(" / "))}</a>` : "—"}</td></tr>`;
        }).join("")}</tbody></table></div>` : `<p>${item.usage === "unused" ? "No containers on this connection reference this resource." : "Container references could not be verified."}</p>`}
        ${item.reference_count > references.length ? `<p>Showing ${references.length} of ${item.reference_count.toLocaleString()} observed references.</p>` : ""}
      </section>
    </aside>`;
  }

  function resourcePagination(selection, page, pages) {
    const link = (number, title) => `<a class="btn small" href="#${html(resourcesRoute({ ...selection, page: number === 1 ? "" : number, resource: "" }))}">${title}</a>`;
    return `<nav class="resource-pagination" aria-label="Resource pages"><span>Page ${page} of ${pages}</span><div>${page > 1 ? link(page - 1, "Previous") : ""}${page < pages ? link(page + 1, "Next") : ""}</div></nav>`;
  }

  registerActionHandler("docker resources", ["refresh-docker-resources"], async action => {
    switch (action) {
      case "refresh-docker-resources":
        await fetchResourceInventory(resourceRouteState(routeInfo().params));
        break;
    }
  });
