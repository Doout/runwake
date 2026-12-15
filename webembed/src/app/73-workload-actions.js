  registerActionHandler("workloads", [
    "clear-workload-selection",
    "restart-selected-containers",
    "delete-selected-containers",
    "confirm-restart-selected-containers",
    "confirm-delete-selected-containers",
    "open-selected-logs",
    "open-workload-preview",
    "refresh-workloads",
    "check-workload-images",
    "toggle-workload-image-schedule",
    "toggle-workload-image-updates",
    "manage-selected-auto-updates",
    "manage-container-auto-updates",
    "manage-enrolled-auto-update",
    "show-auto-update-hourly-checks",
    "load-workload-metrics",
    "show-workload-list",
    "toggle-running-workloads",
    "wake-workload-project",
    "toggle-exited-workloads",
    "filter-workload-state",
    "show-workload-overview",
    "open-workload-group",
    "clear-filters",
    "open-connections",
    "back-workloads",
    "filter-workloads-from-activity",
    "filter-workloads-from-topology",
    "refresh-topology"
  ], async (action, { target, event }) => {
    switch (action) {
        case "clear-workload-selection":
          state.selectedWorkloads.clear();
          state.workloadSelectionAnchor = "";
          updateWorkloadSelectionBar();
          document.getElementById("workload-search")?.focus({ preventScroll: true });
          break;
        case "restart-selected-containers":
          showSelectedDockerContainersConfirmation("restart");
          break;
        case "delete-selected-containers":
          showSelectedDockerContainersConfirmation("delete");
          break;
        case "confirm-restart-selected-containers":
          await performSelectedDockerRuntimeAction(target, "restart");
          break;
        case "confirm-delete-selected-containers":
          await performSelectedDockerRuntimeAction(target, "delete");
          break;
        case "open-selected-logs": openSelectedLogs(); break;
        case "open-workload-preview": {
          const row = target.closest("[data-workload]");
          if (row) await openWorkloadPreview(JSON.parse(decodeURIComponent(row.dataset.workload)), target);
          break;
        }
        case "refresh-workloads":
          refreshWorkloads(state.filters.connection);
          break;
        case "check-workload-images":
          await checkWorkloadImages();
          break;
        case "toggle-workload-image-schedule":
          await toggleWorkloadImageSchedule(target.dataset.connection);
          break;
        case "toggle-workload-image-updates":
          state.workloadUpdatesScope = state.workloadUpdatesScope ? "" : workloadImageCheckFilterKey();
          updateWorkloadView(true);
          break;
        case "manage-selected-auto-updates":
        case "manage-container-auto-updates":
        case "manage-enrolled-auto-update":
          showWorkloadAutoUpdateConfirmation(action, target);
          break;
        case "show-auto-update-hourly-checks":
          showAutoUpdateHourlyChecks(target.dataset.connection);
          break;
        case "load-workload-metrics":
          loadWorkloadMetrics(state.workloadRenderID, state.filters.connection, true);
          break;
        case "filter-workload-state": {
          const previousState = state.filters.status;
          state.filters.status = target.dataset.state;
          state.workloadBrowseMode = "list";
          syncWorkloadFilterControls();
          updateWorkloadView(true);
          const button = document.querySelector(`.workload-state-filter[data-state="${CSS.escape(previousState)}"]`);
          (button || document.getElementById("workload-filter-toggle"))?.focus({ preventScroll: true });
          break;
        }
        case "show-workload-list":
          state.workloadBrowseMode = "list";
          updateWorkloadView(true);
          break;
        case "toggle-running-workloads":
          toggleRunningWorkloads(target);
          break;
        case "wake-workload-project":
          await wakeWorkloadProject(target.dataset.group);
          break;
        case "toggle-exited-workloads":
          toggleExitedWorkloads(target);
          break;
        case "show-workload-overview":
          state.workloadUpdatesScope = "";
          state.filters.search = "";
          state.filters.namespace = [];
          state.workloadBrowseMode = "auto";
          syncWorkloadFilterControls();
          updateWorkloadView(true);
          break;
        case "open-workload-group":
          state.filters.connection = target.dataset.connection ? [target.dataset.connection] : [];
          state.filters.namespace = target.dataset.namespace ? [target.dataset.namespace] : [];
          state.filters.search = target.dataset.search || "";
          state.workloadBrowseMode = target.dataset.level === "connection" ? "auto" : "list";
          syncWorkloadFilterControls();
          updateWorkloadView(true);
          break;
        case "clear-filters":
          state.workloadUpdatesScope = "";
          state.filters = { search: "", connection: [], namespace: [], status: "" };
          state.workloadBrowseMode = "auto";
          if (state.watchtowerConnectionID) {
            state.watchtowerConnectionID = "";
            await renderWorkloads();
            break;
          }
          syncWorkloadFilterControls();
          updateWorkloadView(true);
          break;
        case "open-connections": navigate("/connections"); break;
        case "back-workloads": navigate("/workloads"); break;
        case "filter-workloads-from-activity":
          state.filters = {
            search: target.dataset.search || "",
            connection: target.dataset.connection ? [target.dataset.connection] : [],
            namespace: target.dataset.namespace ? [target.dataset.namespace] : [],
            status: "",
          };
          navigate("/workloads");
          break;
        case "filter-workloads-from-topology":
          state.filters = { search: "", connection: target.dataset.connection ? [target.dataset.connection] : [], namespace: [], status: "" };
          navigate("/workloads");
          break;
        case "refresh-topology":
          await refreshTopology({ connection_id: target.dataset.connection || "", project: target.dataset.project || "", focus: target.dataset.focus || "" });
          break;
      default:
        return;
    }
  });
