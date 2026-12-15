  const storageSchedules = {off:"Off", hourly:"Hourly", daily:"Daily at 02:00 UTC"};
  const storageActions = {create:"Creation", check:"Mount check", mount:"Mount", "check-mount":"Mount check", repair:"Repair", schedule:"Schedule update", backup:"Backup", verify:"Restore verification"};

  function storageJob(volume) {
    const job = volume.job;
    if (!job) return volume.state === "ready" ? "Ready" : "Needs attention";
    return `${storageActions[job.action]} ${job.status}`;
  }

  function storageHealth(volume, backup, now = Date.now()) {
    if (backup?.status === "unavailable") return backupStatus(backup);
    if (!backup) return "No backup recorded";
    const age = now - Date.parse(backup.last_backup);
    const overdue = volume.schedule !== "off" && age >= (volume.schedule === "daily" ? 26 : 2) * 3600000;
    if (backup.status === "failed" || overdue) return backupStatus({...backup, overdue}, "Last attempt failed");
    if (!backup.last_backup) return "No backup yet";
    if (Date.parse(backup.last_verified) >= Date.parse(backup.last_backup)) {
      return '<span class="deployment-status" data-status="ok">Verified</span>';
    }
    return "Unverified";
  }

  function storageTable(snapshot) {
    const volumes = snapshot.volumes || [];
    const backups = new Map((snapshot.backups || []).filter(item => item.name).map(item => [item.name, item]));
    const unavailable = snapshot.backups?.find(item => !item.name && item.status === "unavailable");
    const rows = volumes.map(volume => {
      const backup = backups.get(volume.name) || unavailable;
      backups.delete(volume.name);
      const status = storageHealth(volume, backup);
      const needsRepair = volume.state === "failed" && volume.job?.action === "verify";
      const action = needsRepair ? "Mount needs attention" : storageJob(volume);
      const state = needsRepair ? "failed" : volume.job?.status || volume.state;
      return `<tr>
        <th scope="row"><button type="button" class="table-text-action" data-volume="${html(volume.name)}" aria-label="Manage ${html(volume.name)}">${html(volume.name)}</button></th>
        <td>${html(volume.node)}</td>
        <td><span class="deployment-status" data-status="${html(state)}">${html(action)}</span></td>
        <td>${html(storageSchedules[volume.schedule])}</td>
        <td>${backupTime(backup?.last_backup)}</td><td>${backupTime(backup?.last_verified)}</td>
        <td><div class="deployment-backup-status">${status}</div></td>
      </tr>`;
    });
    for (const item of backups.values()) {
      rows.push(`<tr><th scope="row">${html(item.name)}</th><td>${html(item.node || "—")}</td><td>Read only</td><td>—</td>
        <td>${backupTime(item.last_backup)}</td><td>${backupTime(item.last_verified)}</td><td><div class="deployment-backup-status">${backupStatus(item)}</div></td></tr>`);
    }
    if (!rows.length) return '<p class="fleet-empty">No NFS volumes yet. Create a volume to mount a shared data directory on a node.</p>';
    return `<div class="fleet-table-scroll" role="region" aria-label="Storage and backups" tabindex="0">
      <table class="data-table fleet-table deployment-backup-table storage-table">
        <thead><tr>${["Volume", "Node", "Last action", "Schedule", "Last backup", "Last verified restore", "Backup status"].map(label => `<th scope="col">${label}</th>`).join("")}</tr></thead>
        <tbody>${rows.join("")}</tbody>
      </table></div>`;
  }

  function loadStorage(panel) {
    panel.innerHTML = `<section class="fleet-surface deployment-backups" aria-labelledby="storage-heading">
      <header class="fleet-heading"><div><h2 id="storage-heading">Storage &amp; backups</h2><p role="status">Loading storage…</p></div>
        <button type="button" class="btn primary" disabled>Create NFS volume</button></header>
      <div class="storage-results"></div></section>`;
    const section = panel.firstElementChild;
    const create = section.querySelector("button");
    const feedback = section.querySelector('[role="status"]');
    const results = section.querySelector(".storage-results");
    let snapshot, pending = false;

    function render(next) {
      if (!section.isConnected) return;
      snapshot = next;
      const available = next.nodes.some(node => node.available > 0);
      const running = next.volumes?.find(item => item.job?.status === "running");
      create.disabled = next.busy || !available;
      feedback.textContent = next.busy ? (running ? `${running.name} · ${storageJob(running)}…` : "Storage operation in progress…")
        : !available ? "No free volume slots on the configured nodes." : next.volumes?.length ? "Select a volume to manage its mount and backups." : "";
      const focused = document.activeElement?.dataset.volume;
      const scroll = results.firstElementChild?.scrollLeft || 0;
      results.innerHTML = storageTable(next);
      results.firstElementChild.scrollLeft = scroll;
      if (focused) volumeButton(focused)?.focus({preventScroll:true});
      if (modalReturnFocus?.dataset.volume) modalReturnFocus = volumeButton(modalReturnFocus.dataset.volume);
      if (next.busy) setTimeout(refresh, 3000);
    }

    async function refresh() {
      if (!section.isConnected) return;
      try {
        const next = await api("/api/v1/storage");
        if (!section.isConnected) return;
        const active = snapshot?.volumes.find(item => item.job?.status === "running");
        if (!snapshot || JSON.stringify(snapshot) !== JSON.stringify(next)) render(next);
        else if (next.busy) setTimeout(refresh, 3000);
        if (active && !next.busy) {
          const done = next.volumes.find(item => item.name === active.name);
          if (done) {
            const message = done.job?.status === "succeeded" ? "" : done.job?.message || "";
            feedback.textContent = `${done.name} · ${storageJob(done)}. ${message}`;
          }
          const running = modalRoot.querySelector("[data-storage-busy]");
          if (running) {
            const item = next.volumes.find(volume => volume.name === running.dataset.storageBusy);
            if (item) showStorageVolume(item, false, submit);
          }
        }
      } catch (error) {
        if (!section.isConnected) return;
        feedback.textContent = `Could not refresh storage. ${error.message} Use Refresh to try again.`;
        feedback.classList.add("deployment-feedback");
        const waiting = modalRoot.querySelector("[data-storage-busy]");
        if (waiting) waiting.textContent = feedback.textContent;
      }
    }

    function volumeButton(name) {
      return results.querySelector(`[data-volume="${CSS.escape(name)}"]`);
    }

    async function submit(form, payload) {
      if (pending || !section.isConnected) throw new Error("Refresh storage before trying again.");
      pending = true;
      section.inert = true;
      try {
        const next = await api("/api/v1/storage", {method:"POST", body:JSON.stringify(payload)});
        render(next);
        if (form.isConnected) {
          modalReturnFocus = volumeButton(payload.name) || create;
          closeModal();
        }
        toast(`${payload.name} · ${storageActions[payload.action]} requested.`);
      } finally {
        pending = false;
        section.inert = false;
      }
    }

    create.onclick = () => showStorageCreate(snapshot, submit);
    results.onclick = event => {
      const button = event.target.closest("[data-volume]");
      const item = button && snapshot.volumes.find(volume => volume.name === button.dataset.volume);
      if (item) showStorageVolume(item, snapshot.busy, submit);
    };
    void refresh();
  }

  function storageSchedule(selected) {
    return `<fieldset class="storage-schedule"><legend>Backup schedule</legend>
      ${Object.entries(storageSchedules).map(([value, label]) => `<label><input type="radio" name="schedule" value="${value}" ${selected === value ? "checked" : ""}>${label}</label>`).join("")}
    </fieldset>`;
  }

  function storageNameAttributes() {
    return `required maxlength="32" pattern="[a-z]([a-z0-9\\-]*[a-z0-9])?" placeholder="e.g. photos" spellcheck="false" title="Use lowercase letters, digits or hyphens. Start with a letter and end with a letter or digit."`;
  }

  function validateStorageName(name, snapshot, attached) {
    const reserved = ["controller", "vaultwarden"].includes(name.value) || name.value.endsWith("-tunnel") ||
      attached?.has(name.value) || snapshot.volumes?.some(item => item.name === name.value) || snapshot.backups?.some(item => item.name === name.value);
    name.setCustomValidity(reserved ? "This volume name is already in use or reserved." : "");
  }

  function showStorageCreate(snapshot, submit) {
    const nodes = snapshot.nodes.filter(node => node.available > 0);
    const choices = nodes.map(node => [node.id, `${node.label || node.id} · ${node.available} free ${node.available === 1 ? "slot" : "slots"}`]);
    const form = deploymentForm("Create NFS volume", `
      <label>Volume name<input class="field" name="name" autofocus ${storageNameAttributes()} aria-describedby="volume-name-hint"></label>
      <p id="volume-name-hint" class="hint">Use up to 32 lowercase letters, digits or hyphens. Start with a letter and end with a letter or digit.</p>
      ${resourcePicker("storage-node", "Mount on node", "Choose a node", choices, nodes[0].id, true)}
      <div>Data directory<output class="deployment-url-preview"></output></div>
      ${storageSchedule("hourly")}
      <p class="hint">Runwake mounts the directory on the node. Choose Existing NFS when deploying an application on that node. For databases, use an application-aware backup.</p>`, "Create NFS volume");
    const name = form.elements.name;
    const preview = () => {
      validateStorageName(name, snapshot);
      form.querySelector("output").textContent = `/mnt/runwake/${name.validity.valid ? name.value : "<name>"}/data`;
    };
    name.addEventListener("input", preview);
    preview();
    deploymentSubmit(form, "Requesting volume…", () => {
      const node = form.querySelector("#storage-node").value;
      if (!nodes.some(item => item.id === node)) throw new Error("Choose a node with a free slot.");
      return submit(form, {action:"create", name:name.value, node, schedule:form.elements.schedule.value});
    });
  }

  function showStorageVolume(item, busy, submit) {
    const {name, node, port, schedule, job} = item;
    const base = `/mnt/runwake/${name}`;
    const ready = item.state === "ready";
    const paths = item.profile === "vaultwarden" ? `${base}/attachments · ${base}/sends` : `${base}/data`;
    const form = deploymentForm(name, `
      <dl class="deployment-facts">
        ${deploymentFact("Node", node)}${deploymentFact("Tunnel port", port)}${deploymentFact("NFS data", paths)}
        ${deploymentFact("Volume state", item.state)}${deploymentFact("Last action", storageJob(item))}
        ${job ? deploymentFact("Updated", formatTime(job.at, true)) + deploymentFact("Result", job.message) : ""}
      </dl>
      ${busy ? `<p role="status" data-storage-busy="${html(name)}">Waiting for the current storage operation to finish…</p>` : `
        <div class="storage-actions"><button type="button" class="btn" data-storage="check">Check mount</button><button type="button" class="btn" data-storage="repair">Repair mount</button></div>
        <div class="storage-actions">
          ${ready ? '<button type="button" class="btn" data-storage="backup">Back up now</button>' : ""}
          <button type="button" class="btn" data-storage="verify">Verify restore</button>
        </div>
        <p class="hint">Verification restores the latest backup in isolation. Live files stay untouched.</p>
        ${ready ? storageSchedule(schedule) : '<p class="hint">Check or repair the mount before running or scheduling backups.</p>'}
      `}`, "Save schedule");
    const save = form.querySelector('[type="submit"]');
    form.querySelector('[data-action="close-modal"]').textContent = "Close";
    save.hidden = busy || !ready;
    save.disabled = true;
    if (busy) return;
    form.onchange = () => { save.disabled = form.elements.schedule.value === schedule; };
    form.onclick = event => {
      const action = event.target.dataset.storage;
      if (!action) return;
      if (action === "repair") {
        const confirm = deploymentForm(`Repair ${name}?`, `<p>Reapply the NFS export, tunnel, mount on ${html(node)} and backup schedule. Applications using this volume may briefly lose access.</p>`, "Repair mount", true);
        deploymentSubmit(confirm, "Requesting repair…", () => submit(confirm, {action, name}));
        return;
      }
      void run({action, name});
    };
    form.onsubmit = event => {
      event.preventDefault();
      if (!save.disabled) void run({action:"schedule", name, schedule:form.elements.schedule.value});
    };
    async function run(payload) {
      const feedback = form.querySelector('[role="status"]');
      const controls = form.querySelectorAll(".modal-body button, .modal-body input, [type=submit]");
      controls.forEach(control => { control.disabled = true; });
      feedback.textContent = "Submitting…";
      try {
        await submit(form, payload);
      } catch (error) {
        if (form.isConnected) feedback.textContent = error.message;
        else if (!(error instanceof AuthenticationRequired)) toast(error.message, "error");
      } finally {
        controls.forEach(control => { control.disabled = false; });
        save.disabled = !ready || form.elements.schedule.value === schedule;
      }
    }
  }
