# Changelog

## Unreleased

- Added first-run administrator setup, username and password sign-in, and one-time provisioning for automated deployments. Existing access tokens can authorize migration and remain optional for bearer clients. [Administrator setup and migration](docs/authentication.md)
- Added start and graceful stop for managed Docker containers, with state-aware actions and richer runtime details.
- Added previews and per-container results for start, stop, and restart of existing Compose project or service containers.
- Added merged live activity for Compose project and service scopes.
- Added **Nearby logs** navigation from runtime events into the current log buffer.
- Added read-only Docker image, volume, and network inventory with observed container references.
- Added opt-in automatic image updates through a scoped Watchtower worker per Docker host, with enrollment and worker state visible in Runwake.
- Simplified the workload list and added a dedicated workload overview with links to live logs and metrics. Each row also has a direct **Logs** link.
- Added inclusive Shift-click and Shift+Space workload selection with a bulk actions menu in the results header. Bulk actions support up to 12 workloads at a time.
- Shortened commit build IDs in the sidebar. The full build ID is available on hover and in Settings.

## 0.1.0 — Initial release

### Added

- Embedded web interface and native macOS desktop shell.
- Direct Docker Engine connections through local sockets, SSH, HTTP, and TLS.
- Direct Kubernetes connections through kubeconfig files, uploaded configuration, SSH, OpenShift, EKS, GKE, and AKS setup.
- Streaming workload logs with search, filters, context lines, match navigation, follow mode, and bounded browser buffers.
- Automatic JSON, key/value, HTTP access-log, and stack-trace formatting with raw and custom formatting controls.
- Current Docker and Kubernetes CPU and memory metrics.
- Docker Compose topology for services, containers, networks, ports, volumes, and host paths.
- Per-connection Docker read-only/manage access with container restart, force-delete, and Compose-project restart.
- Reusable SSH profiles and HTTP proxy configuration.
- Encrypted connection credentials and optional server access token.
- Cross-platform server archives and checksums.
- Per-connection in-memory workload snapshots with filtered incremental refresh.

### Boundaries

- Remote agents are disabled and planned for a later release.
- Logs and metric history are not stored.
- Kubernetes connections remain read-only; Docker mutations are limited to explicitly enabled restart and delete actions.
- Native desktop signing, notarization, and installers are not included.
