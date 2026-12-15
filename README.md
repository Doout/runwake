# Runwake

Runwake is a lightweight operations viewer for Docker and Kubernetes workloads.

It puts live logs, runtime events, and current CPU and memory usage in one interface. Connections are read-only by default. A direct Docker connection can explicitly enable container and Compose operations. Runwake does not store logs or metric history.

## What it does

- Discovers Docker containers and Kubernetes workloads.
- Streams logs on demand, with search, filters, context lines, and reversible match navigation.
- Recognizes JSON and common key/value logs, with workload and per-record formatting controls for malformed output and stack traces.
- Shows runtime events alongside logs when **Events** is enabled. **Nearby logs** opens the buffered context for an event.
- Reads current metrics from Docker or `metrics.k8s.io`.
- Shows Docker images, volumes, networks, and their observed container references in **Resources**.
- Starts, stops, restarts, or deletes Docker containers on connections with **Manage containers** enabled. Compose projects and services support previewed start, stop, and restart of existing containers.
- Creates and moves managed single-container applications between writable direct Docker or Podman nodes, with optional stable HTTPS URLs through Routebell. [Managed deployments](docs/managed-deployments.md)
- Provisions [NFS storage and Vaultwarden backups](docs/storage.md) from the operator CLI over SSH.
- Opens merged logs for a Compose scope from **Project logs** or **Service logs** in topology.
- Runs as a desktop app, single hosted binary, or container.

## Using the workload list

Open a workload name for its **Overview**, which shows runtime details and the latest available resource sample. Choose **Logs** or **Metrics** for live evidence. The **Logs** link on each row goes straight to the log workbench.

Choose **Preview** beside a row’s **Logs** link for a read-only summary and an on-demand snapshot of up to 50 recent log lines. The preview links to **Full logs** and **Overview**.

Docker containers appear in collapsible Compose project groups or in **Standalone containers** on each connection. Groups with running containers appear first. Paused containers stay in their usual group as **Paused**. Containers stay in their group as **Stopped** when Runwake records a stop or when a service with an `always` or `unless-stopped` restart policy or Routebell lifecycle management exits cleanly. Other exits, including crashes and completed one-off jobs, appear under **Exited**. Group headers count running, stopped, and paused containers separately.

Collapsed groups show warning and failure counts. Select a state count in the results header to filter the list by that state.

In **Workloads → Inventory**, a Compose project header shows **Asleep** when Routebell confirms its group is asleep. **Last sleep** shows how long ago Routebell recorded a sleep. Hover over it for the exact time, which can predate a later stop performed outside Routebell. If Routebell has no recorded sleep, the header shows **Asleep** by itself. Choose **Wake project** to wake an eligible group through Routebell. The button requires **Manage containers**. [Connect Routebell](#routebell)

On a single Direct Docker connection, choose **Check images** from **More options** to compare each matching running container with its configured image tag and look for newer published numeric version tags. Open **Workloads → Automation** to schedule hourly image checks for a connection. [Check Docker images](docs/container-updates.md#check-images-in-workloads)

On a Direct Docker connection that allows container changes, choose **Update** on an eligible running container to review the target image and confirm its replacement. [Update a container](docs/container-updates.md#update-a-container-in-workloads)

In **Workloads**, use the row checkboxes to select individual workloads. Shift-click a checkbox to select or deselect the range from the last row you toggled individually. The range follows the current list order and includes both endpoints. With a checkbox focused, Shift+Space does the same.

Open the selection menu from the count in the results header. Choose **View logs** for one workload, **Open merged logs** for multiple workloads, or **Clear selection**. Restart and delete are available when every selected workload is a managed Docker container. Bulk actions support up to 12 workloads at a time.

Open **Workloads → Automation → Eligible** to enroll a container, or choose **Manage auto-updates…** from the inventory selection menu to enroll a batch. With **Hourly image checks** on, Runwake can apply new builds of each enrolled container’s current tag. [Set up Runwake auto-updates](docs/container-updates.md#enable-runwake-auto-updates)

## Quick start

Run locally in your browser:

```sh
runwake desktop
```

On a new desktop profile, Runwake detects a reachable local Docker Engine and adds it automatically.
Create a local administrator account when the setup screen opens.

Run as a hosted service using a mounted administrator password:

```sh
RUNWAKE_ADMIN_USERNAME=operator \
RUNWAKE_ADMIN_PASSWORD_FILE=/run/secrets/runwake/admin-password \
runwake serve \
  --listen 0.0.0.0:8080 \
  --data-dir ./runwake-data
```

Use a password from your deployment secret store and serve Runwake over HTTPS.
If either the initial username or password is missing or blank, open Runwake
to choose both in the setup screen. Keep the service private until you
create the account.
[Administrator setup, CI/CD, and token migration](docs/authentication.md)

Or start the latest container image:

```sh
docker run --detach \
  --name runwake \
  --user 0 \
  --publish 127.0.0.1:8080:8080 \
  --volume runwake-data:/data \
  --volume "${RUNWAKE_DOCKER_SOCKET:-/var/run/docker.sock}:/var/run/docker.sock:ro" \
  ghcr.io/doout/runwake:latest
```

Then open [http://localhost:8080](http://localhost:8080), create your
administrator account, and add a Docker connection using the default
`unix:///var/run/docker.sock` endpoint.

For the newest image built from the `main` branch, use
`ghcr.io/doout/runwake:main-latest`. This rolling tag may contain changes that
have not reached a versioned release yet.

Rootless Docker uses a per-user socket. Set its path before running either
command:

```sh
export RUNWAKE_DOCKER_SOCKET="/run/user/$(id -u)/docker.sock"
```

Docker Compose publishes the configured port on the Docker host. Set
`RUNWAKE_ADMIN_USERNAME` and `RUNWAKE_ADMIN_PASSWORD` in the invoking
environment before running Compose on a remotely reachable host.

```sh
docker compose up --build --detach
```

Both container commands persist configuration in a named Docker volume. Put
shared deployments behind HTTPS. These commands run the container as root so
it can access the selected Docker socket without a host-specific group ID.
The socket is a privileged host capability even with a read-only bind mount.
Only expose it to images you trust.

### Opening the macOS app

Runwake's macOS app is not currently signed or notarized with Apple. Until
signed releases are introduced, macOS may prevent the downloaded app from
opening.

If you downloaded `Runwake.app` from the official GitHub release, either
Control-click the app, select **Open**, and confirm **Open**, or use **Open
Anyway** in **System Settings → Privacy & Security**.

You can also remove the quarantine attribute in Terminal:

```sh
xattr -dr com.apple.quarantine Runwake.app
```

Only bypass this protection for a copy you trust and downloaded from the
official Runwake GitHub repository. Apple signing and notarization are planned
for a future release.

## Connections

Runwake supports:

- Docker Engine over a local socket, SSH, HTTP, or TLS.
- Per-connection Docker permissions default to **View only**. Select **Manage containers** to enable runtime actions.
- Kubernetes directly through its API using a local kubeconfig or encrypted upload, without requiring `kubectl`.
- Selected Kubernetes namespaces or all permitted namespaces.
- Static bearer-token, client-certificate, and basic kubeconfig authentication.

Kubernetes metrics require Metrics Server or another `metrics.k8s.io` provider. Logs, events, and inventory continue working when metrics are unavailable.

Remote agents are planned for a later release and are disabled in `0.1.x`.

### Routebell

1. Run a Routebell build that supports `workload_socket`. Set that field to a private Unix socket path such as `/run/routebell-workloads/workload.sock`. This socket serves group status and wake. Keep the separate admin socket private to Routebell.
2. On Linux, put the workload socket in a directory owned by the Routebell user and a shared group, with setgid permissions `2750`. Routebell creates the socket with mode `0660`. Give the Runwake process the shared group. For a container deployment, add the shared numeric GID to the Runwake container and bind-mount the directory read-only so socket replacements remain visible.
3. Save a **Direct Docker** connection in Runwake for the same Docker Engine. Find its `id` in the signed-in response from [`/api/v1/connections`](docs/api.md#get-apiv1connections).
4. Set both variables in the Runwake service environment and restart Runwake. For Compose deployments, pass both variables in the Runwake service's `environment` section.

   ```sh
   RUNWAKE_ROUTEBELL_SOCKET=/run/routebell-workloads/workload.sock
   RUNWAKE_ROUTEBELL_CONNECTION_ID=saved-connection-id
   ```

   Replace `saved-connection-id` with the saved connection ID and use the absolute socket path as seen by the Runwake process. Unset both variables to disable the integration.

**View only** connections can display verified sleep status. Enable **Manage containers** on the configured connection to allow wake. Runwake displays the status when a single Routebell group covers the entire Compose project and its members match Docker inventory. Groups already asleep when Routebell begins tracking sleep times may have no timestamp.

Routebell can also publish stable HTTPS URLs for new managed deployments
through a dedicated control socket. [Managed routing setup](docs/managed-deployments.md#publish-a-stable-url-with-routebell)

## Security

Runwake encrypts stored connection credentials with AES-256-GCM.

A Docker socket remains a privileged host capability. Runwake's per-connection read-only setting gates its own API and controls; it does not reduce the Docker endpoint's underlying privileges.

## Documentation

- [Getting started for developers](docs/development.md)
- [MVP scope](docs/MVP_STATUS.md)
- [Architecture](docs/architecture.md)
- [Authentication](docs/authentication.md)
- [Roadmap: remote agents](docs/agents.md)
- [Security](docs/security.md)
- [HTTP API](docs/api.md)
- [Verification report](docs/verification.md)
- [Changelog](CHANGELOG.md)

## License

See [LICENSE](LICENSE).
