  function openInspectionLogPreview(request, onUpdate) {
    const limit = 50;
    const lines = [];
    const query = new URLSearchParams({ events: "false", previous: "false", tail_lines: String(limit) });
    for (const field of ["connection_id", "kind", "namespace", "name", "pod", "container"]) {
      const value = request?.[field];
      if (typeof value === "string" && value.trim()) query.set(field, value.trim());
    }

    let source;
    let deadline;
    let idle;
    let closed = false;
    let opened = false;
    let count = 0;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(deadline);
      clearTimeout(idle);
      source?.close();
    };
    const finish = status => {
      if (closed) return;
      close();
      onUpdate({ status, lines: lines.map(({ time, ...line }) => line) });
    };
    const docker = query.get("kind")?.toLowerCase() === "container";
    if (!["connection_id", "kind", "name"].every(field => query.has(field)) || (!docker && !query.has("namespace"))) {
      deadline = setTimeout(() => finish("unavailable"), 0);
      return close;
    }

    const levels = { trace: "trace", debug: "debug", info: "info", warn: "warning", warning: "warning", error: "error", fatal: "error", critical: "error", stderr: "stderr" };
    try {
      source = new EventSource(`/api/v1/activity/stream?${query}`);
    } catch {
      deadline = setTimeout(() => finish("unavailable"), 0);
      return close;
    }

    deadline = setTimeout(() => finish(opened ? "ready" : "unavailable"), 8000);
    source.addEventListener("open", () => { opened = true; });
    source.addEventListener("activity-end", () => finish("ready"));
    source.addEventListener("error", () => finish("unavailable"));
    source.addEventListener("activity", event => {
      if (closed) return;
      if (++count > 512) {
        finish(lines.length ? "ready" : "unavailable");
        return;
      }
      if (typeof event.data !== "string" || event.data.length > 64 * 1024) return;
      let record;
      try { record = JSON.parse(event.data); } catch { return; }
      if (record?.type === "error") {
        finish("unavailable");
        return;
      }
      if (record?.type !== "log" || typeof record.message !== "string") return;
      const time = typeof record.timestamp === "string" && record.timestamp.length <= 40 ? Date.parse(record.timestamp) : NaN;
      const timestamp = Number.isFinite(time) ? record.timestamp : "";
      const origin = docker ? "" : [record.pod, record.container]
        .map(value => typeof value === "string" ? value.slice(0, 128).replace(/[\x00-\x1f\x7f-\x9f]/g, "") : "")
        .filter(Boolean).join("/");
      const rawLevel = typeof record.level === "string" ? record.level.slice(0, 16).trim().toLowerCase() : "";
      const level = Object.hasOwn(levels, rawLevel) ? levels[rawLevel] : "";
      const message = record.message.slice(0, 8192);
      // Cursor positioning can allocate a large screen from a short escape sequence.
      const bounded = message.replace(/\x1b\[[?>!]?[0-9;:]*[ -/]*[BCeEaGHf`]/g, "");
      const rendered = terminalLogText(bounded).replace(/[\x80-\x9f]/g, "");
      const parts = (rendered + (record.message.length > message.length ? "…" : "")).split("\n");
      const sortTime = Number.isFinite(time) ? time : Date.now();
      for (let index = Math.max(0, parts.length - limit); index < parts.length; index += 1) {
        const line = parts[index];
        const text = line.length > 2048 ? `${line.slice(0, 2047)}…` : line;
        lines.push({ time: sortTime, timestamp: index === 0 ? timestamp : "", text, ...(origin ? { source: origin } : {}), ...(level ? { level } : {}) });
      }
      lines.sort((a, b) => a.time - b.time);
      if (lines.length > limit) lines.splice(0, lines.length - limit);
      clearTimeout(idle);
      idle = setTimeout(() => finish("ready"), 800);
    });
    return close;
  }
