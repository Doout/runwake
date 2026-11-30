  registerActionHandler("runtime operations", [
    "start-docker-container",
    "stop-docker-container",
    "restart-docker-container",
    "delete-docker-container",
    "update-docker-container",
    "confirm-start-docker-container",
    "confirm-stop-docker-container",
    "confirm-restart-docker-container",
    "confirm-delete-docker-container"
  ], async (action, { target, event }) => {
    switch (action) {
        case "start-docker-container":
        case "stop-docker-container":
        case "restart-docker-container":
          showDockerContainerLifecycleConfirmation(action.split("-")[0], target.dataset.connection || "", target.dataset.container || "", target.dataset.name || "Container");
          break;
        case "delete-docker-container":
          showDeleteDockerContainerConfirmation(target.dataset.connection || "", target.dataset.container || "", target.dataset.name || "Container");
          break;
        case "update-docker-container":
          showDockerImageUpdateConfirmation(target);
          break;
        case "confirm-start-docker-container":
        case "confirm-stop-docker-container":
        case "confirm-restart-docker-container": {
          const operation = action.split("-")[1];
          const pendingLabels = { start: "Starting…", stop: "Stopping…", restart: "Restarting…" };
          const completed = { start: "started", stop: "stopped", restart: "restarted" };
          await performDockerRuntimeAction(target, {
            connectionID: target.dataset.connection || "",
            path: `/api/v1/connections/${encodeURIComponent(target.dataset.connection || "")}/docker/containers/${encodeURIComponent(target.dataset.container || "")}/${operation}`,
            request: { method: "POST" },
            pendingLabel: pendingLabels[operation],
            successMessage: () => `${target.dataset.name || "Container"} ${completed[operation]}`,
          });
          break;
        }
        case "confirm-delete-docker-container":
          await performDockerRuntimeAction(target, {
            connectionID: target.dataset.connection || "",
            path: `/api/v1/connections/${encodeURIComponent(target.dataset.connection || "")}/docker/containers/${encodeURIComponent(target.dataset.container || "")}?force=true`,
            request: { method: "DELETE" },
            pendingLabel: "Deleting…",
            removeContainerID: target.dataset.container || "",
            successMessage: () => `${target.dataset.name || "Container"} deleted`,
          });
          break;
      default:
        return;
    }
  });
