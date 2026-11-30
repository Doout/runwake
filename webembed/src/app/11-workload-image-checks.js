  const WORKLOAD_IMAGE_CHECK_CONCURRENCY = 2;
  const WORKLOAD_IMAGE_CHECK_COVERAGE = "Anonymous checks for public tags on Docker Hub and GitHub Container Registry (GHCR).";

  function workloadImageCheckIdentity(item) {
    if (item.platform !== "docker" || workloadLifecycleBucket(item) !== "running") return null;
    const reference = item.images?.[0] || "";
    const imageID = item.docker?.image_id || "";
    const manifestID = item.docker?.image_manifest_id || "";
    return {
      reference, imageID, manifestID,
      key: JSON.stringify([item.connection_id, reference, imageID, manifestID, reference && imageID ? "" : item.uid]),
      uid: item.uid,
    };
  }

  function workloadRegistryImageResult(item) {
    const identity = workloadImageCheckIdentity(item);
    const entry = identity && state.workloadImageCheckResults?.get(identity.key);
    return entry?.uids.has(identity.uid) ? entry.result : null;
  }

  function hasRegistryImageUpdate(result) {
    return Boolean(result?.newer_tag || result?.status === "update_available");
  }

  function workloadImageReference(item) {
    const reference = item.images?.[0] || "";
    if (!reference || /[@<>]/.test(reference) || /^(?:sha256:|[a-f0-9]{1,64}$)/i.test(reference)) return { reference, tag: "" };
    const name = reference.slice(reference.lastIndexOf("/") + 1);
    const delimiter = name.lastIndexOf(":");
    return delimiter < 0 ? { reference: reference + ":latest", tag: "latest" }
      : { reference, tag: name.slice(delimiter + 1) };
  }

  function workloadRegistryStatus(item, result) {
    if (result?.status === "current") return "Tag current";
    if (result?.status === "update_available") return "New build";
    if (result) return "Check unavailable";
    if (item.platform === "docker" && workloadLifecycleBucket(item) === "running"
      && /^[a-f0-9]{64}$/i.test(item.uid || "")
      && state.connections.some(connection => connection.id === item.connection_id && connection.kind === "docker" && connection.mode === "direct")) return "Not checked";
    return "";
  }

  function pruneWorkloadImageCheckResults() {
    const results = state.workloadImageCheckResults;
    if (!results?.size) return;
    const direct = new Set(state.connections
      .filter(connection => connection.kind === "docker" && connection.mode === "direct")
      .map(connection => connection.id));
    const observed = new Map();
    for (const item of state.workloads) {
      if (!direct.has(item.connection_id)) continue;
      const identity = workloadImageCheckIdentity(item);
      const entry = identity && results.get(identity.key);
      if (!entry?.uids.has(identity.uid)) continue;
      if (!observed.has(identity.key)) observed.set(identity.key, new Set());
      observed.get(identity.key).add(identity.uid);
    }
    for (const [key, entry] of results) {
      const uids = observed.get(key);
      if (uids) entry.uids = uids;
      else results.delete(key);
    }
  }

  function workloadImageCheckFilterKey() {
    const { search, connection, namespace, status } = state.filters;
    return JSON.stringify([search, connection, namespace, status, state.watchtowerConnectionID]);
  }

  function workloadImageCheckScope(items) {
    const docker = state.connections.filter(connection => connection.kind === "docker"
      && filterIncludes(state.filters.connection, connection.id)
      && (!state.watchtowerConnectionID || connection.id === state.watchtowerConnectionID));
    const direct = new Map(docker.filter(connection => connection.mode === "direct").map(connection => [connection.id, connection]));
    const groups = new Map();
    let connection;
    for (const item of items) {
      const candidate = direct.get(item.connection_id);
      if (!candidate || !/^[a-f0-9]{64}$/i.test(item.uid || "")) continue;
      const identity = workloadImageCheckIdentity(item);
      if (!identity) continue;
      if (connection && candidate !== connection) {
        return { visible: true, reason: "Filter to one Direct Docker connection to check images." };
      }
      connection = candidate;
      if (!groups.has(identity.key)) groups.set(identity.key, { ...identity, uids: new Set() });
      groups.get(identity.key).uids.add(identity.uid);
    }
    if (!connection) {
      return { visible: docker.length > 0, reason: direct.size
        ? "No running Docker containers match these filters."
        : "Image checks require a Direct Docker connection." };
    }
    return {
      visible: true, connection, groups: [...groups.values()],
      filters: workloadImageCheckFilterKey(),
    };
  }

  function workloadImageCheckSummary(check) {
    const imageLabel = check.groups.length === 1 ? "image" : "images";
    if (check === state.workloadImageCheck) {
      if (check.retryAt > Date.now()) return "Image checks are busy. Waiting to retry…";
      return `Checking ${check.groups.length} ${imageLabel} on ${check.connection.name} · ${check.checked} checked…`;
    }
    return [
      `Checked ${check.checked} of ${check.groups.length} ${imageLabel} on ${check.connection.name}`,
      check.available ? `${check.available} with updates` : "",
      check.unavailable ? `${check.unavailable} unavailable` : "",
      check.endReason,
    ].filter(Boolean).join(" · ");
  }

  function sameWorkloadImageCheckScope(previous, current) {
    return Boolean(previous && current.connection && previous.filters === current.filters
      && previous.connection.id === current.connection.id && previous.groups.length === current.groups.length
      && previous.groups.every((group, index) => {
        const candidate = current.groups[index];
        return group.key === candidate.key && group.uids.size === candidate.uids.size
          && [...group.uids].every(uid => candidate.uids.has(uid));
      }));
  }

  function idleWorkloadImageCheckStatus(scope, summary) {
    if (scope.reason) return scope.reason;
    const count = scope.groups.length;
    const compare = `Compare ${count} ${count === 1 ? "image" : "images"} on ${scope.connection.name}`;
    const status = sameWorkloadImageCheckScope(summary, scope) ? workloadImageCheckSummary(summary) : compare;
    return `${status}. ${WORKLOAD_IMAGE_CHECK_COVERAGE}`;
  }

  function workloadImageUpdateView(items) {
    if (!state.workloadUpdatesScope) return items;
    if (state.workloadUpdatesScope !== workloadImageCheckFilterKey()) {
      state.workloadUpdatesScope = "";
      return items;
    }
    return items.filter(item => hasRegistryImageUpdate(workloadRegistryImageResult(item)));
  }

  function updateWorkloadImageCheckControls(items) {
    const panel = document.getElementById("workload-image-check");
    if (!panel) return;
    cancelWorkloadImageCheckOnFilterChange();
    const active = state.workloadImageCheck;
    const matches = active ? [] : items || filteredWorkloads();
    const scope = active ? null : workloadImageCheckScope(matches);
    const status = active ? workloadImageCheckSummary(active)
      : idleWorkloadImageCheckStatus(scope, state.workloadImageCheckSummary);
    panel.hidden = !active && !scope.visible;
    const button = document.getElementById("check-workload-images");
    button.disabled = !active && !scope.connection;
    const buttonText = active ? "Cancel check" : "Check images";
    if (button.textContent !== buttonText) button.textContent = buttonText;
    const updateFilter = document.getElementById("workload-image-update-filter");
    const showingUpdates = state.workloadUpdatesScope === workloadImageCheckFilterKey();
    const canShowUpdates = !active && state.workloadImageCheckResults?.size
      && matches.some(item => hasRegistryImageUpdate(workloadRegistryImageResult(item)));
    updateFilter.hidden = !showingUpdates && !canShowUpdates;
    const filterText = showingUpdates ? "Show all workloads" : "Show updates";
    if (updateFilter.textContent !== filterText) updateFilter.textContent = filterText;
    const message = document.getElementById("workload-image-check-status");
    if (message.textContent !== status) message.textContent = status;
  }

  function stopWorkloadImageCheck(reason = "Check canceled") {
    const check = state.workloadImageCheck;
    if (!check) return;
    state.workloadImageCheck = null;
    check.controller.abort();
    state.workloadImageCheckSummary = { ...check, endReason: reason };
  }

  function cancelWorkloadImageCheckOnFilterChange() {
    const check = state.workloadImageCheck;
    if (!check || check.filters === workloadImageCheckFilterKey()) return;
    stopWorkloadImageCheck("Check canceled after filters changed");
    toast("Image check canceled after the workload filters changed.");
  }

  function clearWorkloadImageChecks() {
    stopWorkloadImageCheck();
    state.workloadImageCheckResults.clear();
    state.workloadUpdatesScope = "";
    state.workloadImageCheckSummary = null;
  }

  function workloadImageRetryAt(value) {
    if (/^\d+$/.test(value || "")) return Date.now() + Number(value) * 1000;
    const date = Date.parse(value);
    return Number.isFinite(date) ? date : Date.now() + 2000;
  }

  function waitForWorkloadImageRetry(check) {
    return new Promise(resolve => {
      const signal = check.controller.signal;
      if (signal.aborted || check.retryAt <= Date.now()) {
        resolve();
        return;
      }
      const timer = setTimeout(finish, check.retryAt - Date.now());
      signal.addEventListener("abort", finish, { once: true });
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      }
    });
  }

  async function runWorkloadImageRequest(check, group) {
    const path = `/api/v1/connections/${encodeURIComponent(check.connection.id)}/docker/containers/${group.uid}/check-image`;
    for (let attempt = 0; attempt < 2; attempt++) {
      while (check === state.workloadImageCheck && check.retryAt > Date.now()) {
        await waitForWorkloadImageRetry(check);
      }
      if (check !== state.workloadImageCheck) return null;
      try {
        const result = await api(path, { method: "POST", signal: check.controller.signal });
        if (result?.source === "registry" && result.status === "unknown") {
          if (!result.newer_tag || (result.reference === group.reference && result.observed_image_id === group.imageID)) return result;
          break;
        }
        if (result?.source === "registry" && result.reference === group.reference
          && (!group.imageID || result.observed_image_id === group.imageID)
          && result.running_id && result.registry_id
          && ((result.status === "current" && result.running_id === result.registry_id)
            || (result.status === "update_available" && result.running_id !== result.registry_id))) return result;
        break;
      } catch (error) {
        if (check !== state.workloadImageCheck) return null;
        if (error instanceof AuthenticationRequired) {
          stopWorkloadImageCheck("Sign in to check images");
          return null;
        }
        if (error.status !== 429) break;
        check.retryAt = Math.max(check.retryAt, workloadImageRetryAt(error.retryAfter));
        if (attempt || check.retryAt - Date.now() > 30000) {
          stopWorkloadImageCheck("Image check rate limit reached. Try again later");
          return null;
        }
        updateWorkloadImageCheckControls();
      }
    }
    return { status: "unknown", detail: "Could not verify this image. Try again." };
  }

  async function checkWorkloadImages() {
    if (state.route?.path !== "/workloads") return;
    if (state.workloadImageCheck) {
      stopWorkloadImageCheck();
      updateWorkloadImageCheckControls();
      updateWorkloadView();
      return;
    }
    const scope = workloadImageCheckScope(filteredWorkloads());
    if (!scope.connection) return;
    const check = { ...scope, controller: new AbortController(), next: 0, checked: 0, available: 0, unavailable: 0, retryAt: 0 };
    state.workloadImageCheck = check;
    updateWorkloadImageCheckControls();
    const run = async () => {
      while (check === state.workloadImageCheck && check.next < check.groups.length) {
        const group = check.groups[check.next++];
        const result = await runWorkloadImageRequest(check, group);
        if (!result || check !== state.workloadImageCheck) return;
        state.workloadImageCheckResults.set(group.key, { uids: group.uids, result });
        check.checked++;
        if (hasRegistryImageUpdate(result)) check.available++;
        if (result.status === "unknown") check.unavailable++;
        updateWorkloadImageCheckControls();
        scheduleWorkloadView();
      }
    };
    await Promise.all(Array.from({ length: Math.min(check.groups.length, WORKLOAD_IMAGE_CHECK_CONCURRENCY) }, run));
    if (check === state.workloadImageCheck) {
      state.workloadImageCheck = null;
      state.workloadImageCheckSummary = check;
    }
    pruneWorkloadImageCheckResults();
    if (state.route?.path === "/workloads") {
      updateWorkloadImageCheckControls();
      updateWorkloadView();
    }
  }
