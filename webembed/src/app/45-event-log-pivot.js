  const eventLogWindowMinutes = 2;
  const eventLogRecordsPerSide = 100;

  function updateHistoryLogsLink(attempt, returnPath = "/workloads?update_history=1") {
    const id = attempt?.outcome === "updated" ? attempt.replacement_container_id : attempt?.container_id;
    const timestamp = attempt?.finished_at || attempt?.started_at;
    if (!attempt?.id || !attempt.connection_current || !attempt.connection_id || !/^[a-f0-9]{64}$/.test(id || "") || !Number.isFinite(eventLogTimestamp(timestamp))) return "";
    const back = resourceRelatedRoute(returnPath, ["/workloads"]) || "/workloads?update_history=1";
    return `#/activity?${activityQuery({ connection_id: attempt.connection_id, kind: "Container", name: attempt.workload_name || id.slice(0, 12), update_attempt: attempt.id, history_uid: id, history_time: timestamp, history_source: attempt.outcome === "updated" ? "Replacement container" : "Original container", history_return: back })}`;
  }

  function openUpdateHistoryLogWindow(request) {
    if (!request.update_attempt || !/^[a-f0-9]{64}$/.test(request.history_uid || "") || !Number.isFinite(eventLogTimestamp(request.history_time))) return;
    const event = { timestamp: request.history_time, runtime_uid: request.history_uid, source: "docker-event", workload: request.name, fields: { reason: `${request.history_source === "Replacement container" ? "Replacement" : "Original"} container · ${request.history_uid.slice(0, 12)}` }, _sourceKey: activityTargetKey(state.stream.targets[0], 0) };
    showEventLogWindow(event, "", false);
  }

  function canPivotToEventLogs(record) {
    if (record?.source === "kubernetes-event" && !record.pod) return false;
    return isRuntimeEventRecord(record) || (record?.source === "kubernetes-pod" && record.type === "state"
      && ["Pod phase changed", "Container restart count changed", "Container state changed"].includes(record.message));
  }

  function eventLogWindow(records, event) {
    const timestamp = eventLogTimestamp(event.timestamp);
    if (!Number.isFinite(timestamp)) {
      return { indexes: [], nearest: -1, status: "timestamp-unavailable" };
    }
    const radius = eventLogWindowMinutes * 60 * 1000;
    const hasDockerIdentity = event.source === "docker-event" && event.runtime_uid;
    const before = [];
    const after = [];
    let earliest = Infinity;
    let latest = -Infinity;
    if (event._sourceKey) records.forEach((record, index) => {
      if (record.type !== "log" || record._sourceKey !== event._sourceKey) return;
      if (event.runtime_uid && record.runtime_uid !== event.runtime_uid) return;
      if (event.pod && record.pod !== event.pod) return;
      if (!hasDockerIdentity && event.container && record.container !== event.container) return;
      const time = eventLogTimestamp(record.timestamp);
      if (!Number.isFinite(time)) return;
      earliest = Math.min(earliest, time);
      latest = Math.max(latest, time);
      if (Math.abs(time - timestamp) <= radius) (time <= timestamp ? before : after).push({ index, time });
    });
    const inOrder = (a, b) => a.time - b.time || a.index - b.index;
    before.sort(inOrder);
    after.sort(inOrder);
    const previous = before.at(-1);
    const next = after[0];
    const indexes = [...before.slice(-eventLogRecordsPerSide), ...after.slice(0, eventLogRecordsPerSide)].map(item => item.index);
    if (indexes.length) {
      const nearest = previous && (!next || timestamp - previous.time <= next.time - timestamp) ? previous : next;
      return { indexes, nearest: nearest.index, status: "available" };
    }
    const status = earliest === Infinity ? "no-source-logs"
      : timestamp + radius < earliest || timestamp - radius > latest ? "window-unavailable" : "no-window-logs";
    return { indexes, nearest: -1, status };
  }

  function eventLogTimestamp(timestamp) {
    return String(timestamp || "").startsWith("0001-01-01") ? NaN : Date.parse(timestamp);
  }

  function eventLogPivotButton(record, key) {
    return canPivotToEventLogs(record)
      ? `<button type="button" class="log-focus-choice" data-action="show-event-log-window" data-key="${html(key)}">Nearby logs</button>`
      : "";
  }

  function openEventLogWindow(key, invoker) {
    const stream = state.stream;
    if (stream?.eventLogPivot) return;
    const event = stream?.records.find((record, index) => activityRecordKey(record, index) === key);
    if (!canPivotToEventLogs(event)) return;
    showEventLogWindow(event, key, Boolean(invoker?.closest("#log-inspector")));
  }

  function showEventLogWindow(event, key, inspectorInvoker) {
    const stream = state.stream;
    const container = document.getElementById("stream");
    const follow = document.getElementById("stream-follow");
    if (!stream || stream.eventLogPivot || !container || !follow) return;
    stream.eventLogPivot = {
      event,
      key,
      inspectorInvoker,
      selectedKey: stream.selectedKey,
      follow: follow.checked,
      lastRecord: stream.records.at(-1),
      scrollTop: container.scrollTop,
      anchor: eventLogViewportAnchor(container),
      positioned: false,
    };
    follow.checked = false;
    document.getElementById("stream-search").disabled = true;
    document.querySelector('[data-action="toggle-log-filters"]').disabled = true;
    setLogToolPanel("filters", false);
    const header = document.getElementById("event-log-window");
    const timestamp = header.querySelector("time");
    const hasTimestamp = Number.isFinite(eventLogTimestamp(event.timestamp));
    timestamp.textContent = hasTimestamp ? formatTime(event.timestamp, true) : "Timestamp unavailable";
    timestamp.dateTime = hasTimestamp ? event.timestamp : "";
    timestamp.title = event.timestamp || "";
    const origin = [event.workload, event.pod, event.container, event.fields?.reason || event.fields?.action].filter(Boolean);
    header.querySelector(".event-log-origin").textContent = [...new Set(origin)].join(" · ");
    document.getElementById("log-inspector").classList.add("event-log-focused");
    container.setAttribute("aria-describedby", "event-log-window-summary");
    header.hidden = false;
    if (!stream.request.update_attempt) header.querySelector("button").focus();
    scheduleActivityRender(true);
  }

  function closeEventLogWindow({ resume = false, restoreFocus = true } = {}) {
    const stream = state.stream;
    const pivot = stream?.eventLogPivot;
    if (!pivot) return;
    if (stream.request.update_attempt && restoreFocus) return;
    stream.eventLogPivot = null;
    stream.selectedKey = pivot.selectedKey;
    stream.eventLogReturn = { ...pivot, restoreFocus, resume };
    document.getElementById("event-log-window").hidden = true;
    document.getElementById("log-inspector").classList.remove("event-log-focused");
    document.getElementById("stream").removeAttribute("aria-describedby");
    document.getElementById("stream-search").disabled = false;
    document.querySelector('[data-action="toggle-log-filters"]').disabled = false;
    document.getElementById("stream-follow").checked = resume || (pivot.follow && pivot.lastRecord === stream.records.at(-1));
    scheduleActivityRender(true);
  }

  function eventLogViewportAnchor(container) {
    const top = container.getBoundingClientRect().top;
    for (const row of container.querySelectorAll(".stream-row")) {
      const bounds = row.getBoundingClientRect();
      if (bounds.bottom > top) return { key: row.dataset.key, offset: bounds.top - top };
    }
    return null;
  }

  function restoreEventLogViewport(container, anchor) {
    if (!anchor) return false;
    const row = container.querySelector(`.stream-row[data-key="${CSS.escape(anchor.key)}"]`);
    if (!row) return false;
    container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.offset;
    return true;
  }

  function restoreLogViewAfterEvent(stream, container) {
    const returning = stream.eventLogReturn;
    if (!returning) return;
    stream.eventLogReturn = null;
    if (!document.getElementById("stream-follow").checked && !restoreEventLogViewport(container, returning.anchor)) {
      container.scrollTop = returning.scrollTop;
      if (returning.anchor) toast("The prior position has left the live buffer.");
    }
    if (returning.restoreFocus) {
      const inspector = document.getElementById("log-inspector");
      const returnRoot = returning.inspectorInvoker && !inspector?.hidden ? document.getElementById("log-record-detail") : container;
      const invoker = !returning.resume && returnRoot?.querySelector(`[data-action="show-event-log-window"][data-key="${CSS.escape(returning.key)}"]`);
      (invoker || container).focus({ preventScroll: true });
    }
  }

  function renderEventLogWindow(stream, container, recalculate) {
    const pivot = stream.eventLogPivot;
    if (!recalculate && !stream.fullRender) return;
    const { indexes, nearest, status } = eventLogWindow(stream.records, pivot.event);
    const message = stream.historyLoading && !indexes.length ? "Loading logs for this recorded container and time…" : {
      "timestamp-unavailable": "This event has no runtime timestamp.",
      "no-source-logs": pivot.key ? "No timestamped logs from this source are buffered." : "No logs are available for this recorded container and time. It may have been removed or its logs may have expired.",
      "window-unavailable": "This event window is outside the buffered logs for this source.",
      "no-window-logs": `No matching logs are buffered within ${eventLogWindowMinutes} minutes of this event.`,
      "available": `Showing nearest ${logBufferSummary(stream.records, indexes)} within ±${eventLogWindowMinutes} min`,
    }[status];
    const summary = document.getElementById("event-log-window-summary");
    if (summary.textContent !== message) summary.textContent = message;
    const count = document.getElementById("log-buffer-count");
    if (count) count.textContent = `${logBufferSummary(stream.records, indexes)} shown`;
    const anchor = eventLogViewportAnchor(container);
    const focused = document.activeElement?.closest(".stream-row[data-key]");
    if (indexes.length) {
      const fragment = document.createDocumentFragment();
      for (const index of indexes) fragment.append(activityRow(stream.records[index], index, false));
      container.replaceChildren(fragment);
      if (!pivot.positioned || !restoreEventLogViewport(container, anchor)) {
        const row = container.querySelector(`.stream-row[data-index="${nearest}"]`);
        if (row) container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - (container.clientHeight - row.offsetHeight) / 2;
        pivot.positioned = true;
      }
      if (focused) container.querySelector(`.stream-row[data-key="${CSS.escape(focused.dataset.key)}"]`)?.focus({ preventScroll: true });
    } else {
      container.replaceChildren();
      pivot.positioned = false;
    }
    stream.matchIndexes = [];
    stream.visibleIndexes = indexes;
    stream.renderedCount = stream.records.length;
    stream.fullRender = false;
    renderLogMatchMarkers();
    updateLogNavigationButtons();
    refreshSelectedLogInspector();
    scheduleLogPositionUpdate();
  }
