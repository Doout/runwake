# HTTP API

All browser APIs use the `/api/v1` prefix and JSON unless noted.

Protected endpoints become available after the administrator is configured.
Send a valid browser session cookie or use the configured API bearer token
in the Authorization header.

```http
Authorization: Bearer <server-token>
```

## Public endpoints

### `GET /api/v1/health`

Returns process health, version, and server time.

### `GET /api/v1/auth/status`

Returns the `setup_required`, `setup_token_required`, and `authenticated`
flags for the current browser session.

### `POST /api/v1/auth/setup`

```json
{"username":"operator","password":"your password"}
```

Creates the first administrator and returns 204 with a session cookie. If a
legacy access token is configured, provide an existing signed-in browser
cookie or include the legacy token in the JSON `token` field. Once the
administrator exists, setup returns 409.

### `POST /api/v1/auth/login`

```json
{"username":"operator","password":"your password"}
```

Returns 204 with a browser session cookie on successful sign-in.

### `POST /api/v1/auth/logout`

Revokes the current browser session and expires its cookie.

## Settings

### `GET /api/v1/meta`
### `GET /api/v1/settings`
### `PUT /api/v1/settings`

Settings include the initial log tail, metric sampling intervals, and legacy
SSH Kubernetes command policy.

## Connections

### `GET /api/v1/connections`
### `GET /api/v1/connections/{id}`
### `POST /api/v1/connections`
### `PATCH /api/v1/connections/{id}`
### `POST /api/v1/connections/test`
### `POST /api/v1/ssh/test`
### `GET /api/v1/ssh-profiles`
### `POST /api/v1/ssh-profiles`
### `POST /api/v1/ssh-profiles/{id}/test`
### `DELETE /api/v1/ssh-profiles/{id}`
### `POST /api/v1/connections/{id}/test`
### `DELETE /api/v1/connections/{id}`

Direct Docker connection requests accept an access mode:

```json
{
  "name": "Local Docker",
  "kind": "docker",
  "access_mode": "read_only",
  "docker": {"endpoint": "unix:///var/run/docker.sock"}
}
```

`read_only` is the default when the field is omitted. `manage` enables the
runtime-action endpoints below. `PATCH /api/v1/connections/{id}` can update
`name` and `access_mode` for a direct Docker connection.

Connection requests may select a reusable `ssh_profile_id` or include an `ssh` object with host, port, user, host-key policy, optional jump host, optional known-hosts path, and an optional private key. Private keys are encrypted at rest and their secret identifiers are redacted from responses. SSH uses non-interactive OpenSSH authentication through the supplied key, SSH agent, SSH config, or default keys.

Direct Kubernetes and Docker requests may also include an `http_proxy` object:

```json
{
  "http_proxy": {
    "url": "http://user:password@proxy.example.com:8080",
    "no_proxy": ["localhost", ".svc", "10.0.0.0/8"]
  }
}
```

Proxy URLs are encrypted and responses expose only a credential-free display URL. SSH and HTTP proxy settings are independent: when both are selected, the proxy must be reachable from the SSH host.

## Docker resources

### `GET /api/v1/connections/{id}/docker/resources`

Reads inventory from a direct Docker connection in either access mode. The
response includes `connection_id`, `observed_at`, and `images`, `volumes`, and
`networks` collections. Each collection contains a `status` (`complete`,
`partial`, or `unavailable`) and an `items` array. A resource includes its `id`,
`name`, `usage`, and `reference_count`, plus available metadata and a bounded
`references` list with container IDs, names, observed states, and Compose
labels. An image can also include tags and size. Volumes and networks can
include driver, scope, and Compose labels.

`referenced` includes all observed containers, including stopped containers.
`unused` means the local snapshot found no container references. `unknown`
means the available data or resource scope prevents that conclusion. Treat
these values as observations about containers. The endpoint returns `502`
if the connection cannot be opened or all three collections are unavailable.

## Docker runtime actions

These routes require a direct Docker connection whose saved `access_mode` is
`manage`. A read-only connection returns `403`.

### `POST /api/v1/connections/{id}/docker/containers/{container_id}/start`

Starts one container by its full 64-character hexadecimal ID and returns
`{"status":"started"}`. Starting an already running container succeeds.

### `POST /api/v1/connections/{id}/docker/containers/{container_id}/stop`

Stops one container by its full 64-character hexadecimal ID and returns
`{"status":"stopped"}`. Stopping an already stopped container succeeds. The
optional `timeout_seconds` query parameter accepts `0` through `300` and
defaults to `10`.

### `POST /api/v1/connections/{id}/docker/containers/{container_id}/restart`

Restarts one container. The optional `timeout_seconds` query parameter accepts
`0` through `300` and defaults to `10`.

### `DELETE /api/v1/connections/{id}/docker/containers/{container_id}`

Deletes one container and requests removal of its anonymous volumes. Use
`force=true` to force-remove a running container. Runwake's UI sends
`force=true` after confirmation.

### `POST /api/v1/connections/{id}/docker/compose/restart`

```json
{"project":"payments","timeout_seconds":10}
```

Restarts every container whose `com.docker.compose.project` label exactly
matches `project`. The response reports the number of restarted containers.

### `POST /api/v1/connections/{id}/docker/compose/preview`

Previews `start`, `stop`, or `restart` for existing containers with matching
Compose project and service labels. Omit `service` to target the project.

```json
{"project":"payments","service":"checkout-api","action":"stop"}
```

The response includes `revision` and ordered `targets` with each container's
ID, name, service, observed state, and `ready`, `skipped`, or `blocked`
status. It excludes one-off containers and orders dependencies within the
requested scope when Compose labels provide that information. Stop reverses
dependency order. Preview and apply return `422` for scopes with more than
128 matching containers. Select a smaller service scope in that case.

### `POST /api/v1/connections/{id}/docker/compose/apply`

Send the same project, service, and action from the preview, along with the
returned `revision`.

```json
{"project":"payments","service":"checkout-api","action":"stop","revision":"<revision from preview>"}
```

Returns `409` when the plan changed or another operation is running for the
project. Preview returns `404` when no existing containers match. A `200`
apply response includes an overall `completed`, `partial`, or `blocked`
status. Check each target's `completed`, `skipped`, `blocked`, or `failed`
status and its `detail` where present. Apply allows up to three minutes for
execution. Operations use Docker state and Compose labels to act on existing
containers. Service readiness and container creation are handled by the owning
Compose deployment.

Successful runtime actions invalidate that connection's in-memory workload and
metric snapshots.

## Managed deployments

These endpoints require authentication. Creating and moving applications also
requires **Manage containers** access on the applicable direct Docker or Podman
connections. See [managed deployments](managed-deployments.md) for the pilot,
storage, downtime and recovery guidance.
Podman deployments require authenticated SSH to the node's local socket.

### `GET /api/v1/deployments`

Lists managed deployment records, including their current, pending and retained
placements where present. Environment values are omitted from responses. A
deployment with NFS storage includes `nfs_volume` with the registered volume
name. A deployment with a managed Routebell URL includes `route.hostname` and
`route.status` (`active`, `maintenance`, `pending`, or `unavailable`).
An `unavailable` status means Runwake could not verify the route.
When managed routing is configured, the list also includes
`routing` with `connection_ids`, `prefix`, `suffix`, `port_min`, and `port_max`.
When the storage controller socket is configured, `storage_enabled` is `true`.
Use `GET /api/v1/storage` to check controller availability and eligible volumes.

When `RUNWAKE_BACKUP_STATUS_DIR` points to a dedicated operator-owned status
directory mounted read-only in Runwake, the response also contains a `backups`
array. Its entries describe volumes with an hourly backup schedule maintained
outside managed deployments. The operator publishes each `NAME.json` by atomic
rename. The file contains `name` (matching `NAME`), `node`, `status` (`ok` or
`failed`), and optional UTC RFC 3339 timestamps `last_backup`, `last_verified`
(last verified restore), and `last_attempt`.

Runwake adds `overdue` when the last successful backup is missing or at least
two hours old. Files are limited to 4 KiB and the directory to 128 entries.
Unreadable or invalid records report `status: "unavailable"`, with only the
volume name when known and `overdue: false`. A missing or unreadable directory
reports one unavailable entry without a name. The response omits `backups`
when the directory is unconfigured.

### `GET /api/v1/storage` and `POST /api/v1/storage`

These authenticated administrator endpoints require the optional host controller.
`GET` returns `nodes` (including available capacity and `connection_id` for
paired nodes), `volumes`, `busy`, and `backups`. Each volume includes its node,
port, profile, schedule, state and most recent job when present. Backup status
uses the status directory described above. A disabled controller returns `404`,
and an unreachable controller returns `503`.

`POST` accepts JSON with `action` and `name`. Actions are `create`, `schedule`,
`backup`, `verify`, `repair`, and `check`. Creation also takes a configured
`node` and optional `schedule`; schedule changes require `schedule` (`off`,
`hourly`, or `daily`). The node can only be selected at creation. Mutations
require `application/json` and a same-origin `Origin` header. A `202` response
means the operation was accepted, not that it finished. Poll `GET` for its job
status. A conflicting operation returns `409`. See [storage and backups](storage.md)
for setup and backup limitations.

### `POST /api/v1/deployments`

Creates a new single-container deployment. Ports and the data mount are
optional. Provide both TCP ports when publishing a port.

```json
{
  "name": "pilot-web",
  "image": "docker.io/library/nginx:alpine",
  "connection_id": "connection-id",
  "host_port": 8080,
  "container_port": 80,
  "publish_route": true,
  "volume_path": "/data",
  "env": {"EXAMPLE": "value"}
}
```

Set the optional `publish_route` flag to reserve a stable HTTPS hostname and
publish it through Routebell once the app is ready. It requires an allowed
connection, a valid hostname derived from the name, and both TCP ports. The
host port must be in the configured range and the application must serve HTTP.
The default is `false`. See [managed routing setup](managed-deployments.md#publish-a-stable-url-with-routebell).

Supplying only `volume_path` creates a local named volume. To use managed NFS,
set `volume_path` to the absolute container path and `nfs_volume` to the
registered volume name. The volume must be ready and unclaimed, and the
selected connection and runtime must match the storage controller's pairing.
To provision a new volume, include `nfs_create: true` with an unused volume
name and optionally set `nfs_schedule` to `hourly`, `daily`, or `off` (the API
default). Existing volumes keep their schedules. NFS requests require
`application/json` and a same-origin `Origin` header. Runwake derives the host
mount source as `/mnt/runwake/<name>/data`. A pairing or volume claim conflict
returns `409`.

Returns the deployment on success. A failed or interrupted operation can leave
a record and runtime resources for inspection. A `route_pending` deployment
status means the application needs route publication or confirmation. A failed
NFS operation can return `502` and leave a registered volume or an application
record holding its claim.

### `POST /api/v1/deployments/{id}/move/preview`

Accepts `{"connection_id":"destination-connection-id"}` and returns a move
preview with a one-use token, image digest, placements, mount path and expiry.
The token expires after five minutes. A move for a routed deployment requires an
allowed destination connection and includes the stable hostname in `route`.
Preview and apply return `409` for NFS deployments.

### `POST /api/v1/deployments/{id}/move`

Accepts `{"token":"preview-token"}` to approve the preview. A stale preview
must be created again. A move stops the source, copies its managed volume if
present, and starts the destination. For a managed route, Routebell serves
maintenance and drains the old backend before Runwake stops the source. Runwake
publishes the destination under the same hostname after readiness checks. An
application without a managed route requires the operator to update any external
traffic routing. Failures can require manual recovery.

### `POST /api/v1/deployments/{id}/start`

Starts a stopped NFS-backed container after verifying the mount. The deployment
must be recorded as `running` with no pending placement. Requires administrator
authentication, **Manage containers** and a same-origin `Origin` header with
`application/json`. Send the current `generation` and `container_id`.
The response contains `started: true` when the container starts and becomes
ready, or `started: false` if it was already running and ready. A stale or
changed placement returns `409`, and a mount or start failure returns `502`.

### `POST /api/v1/deployments/{id}/route/retry`

Accepts the current deployment generation, for example `{"generation":1}`.
Requires `route_pending` status and **Manage containers** on the current
connection. Runwake verifies the current placement and Routebell claim before
retrying publication. Returns the deployment on success.

### `POST /api/v1/deployments/{id}/retire`

Accepts the exact deployment name and current generation, for example
`{"name":"pilot-web","generation":1}`. It verifies and removes managed
containers across current and retained placements, preserves named volumes,
and retains an archived deployment record. The response identifies preserved
local named volumes for manual cleanup. For NFS, it releases the claim and
keeps the registered volume, data and backup schedule. Uncertain placements or
an interrupted move block removal. Retrying with the same generation resumes a
retirement in progress. An already retired deployment is acknowledged
idempotently.
For a managed route, Runwake confirms suspension and drain before removing
containers and releases the claim after confirming their removal.

## Routebell groups

Runwake uses Routebell's private `workload_socket` for group status and wake.
See [Routebell setup](../README.md#routebell) for socket sharing and permissions.

### `GET /api/v1/connections/{id}/docker/routebell`

Returns `configured` and a `groups` array. A verified group contains `project`,
`group`, `state`, and `can_wake`. For an asleep group, `slept_at` gives the time of
the last confirmed Routebell sleep if one was recorded. This time can predate a
later stop performed outside Routebell. A group must cover one complete Compose
project.
`state` can be `asleep`, `starting`, `awake`, `stopping`, or `maintenance`.
Status is available in either connection access mode. `can_wake` requires
`manage` access and an asleep group that Routebell can wake. Runwake returns
`502` if it cannot read the configured controller or Docker inventory.

### `POST /api/v1/connections/{id}/docker/routebell/wake`

```json
{"project":"gallery","group":"gallery"}
```

Requires `manage` access on the configured direct Docker connection. Runwake
checks the project and group membership before asking Routebell to wake it.
Returns the verified group with `state: "awake"` on success, including when
the group is already awake. Returns `403` when access is denied, `409` when the
group cannot be verified or woken in its current state, and `502` when
Routebell cannot confirm wake.

## Workloads

### `GET /api/v1/workloads`

Optional query:

```text
connection_id=<id>
```

Returns the current inventory. A provider error is reported per connection rather than inventing workload data.

### `GET /api/v1/workloads/cache`

Returns the last successful in-memory inventory without contacting a runtime.
The optional `connection_id` filter may be repeated. The response contains
`workloads` and an `observed_at` timestamp keyed by connection ID.

### `GET /api/v1/workloads/stream`

Refreshes inventory incrementally with Server-Sent Events. The optional
`connection_id` filter may be repeated. Successful connection results replace
that connection's cache entry after its stream completes.

### `GET /api/v1/namespaces`

Optional connection filter as above.

## Activity

### `GET /api/v1/activity/stream`

Server-Sent Events stream.

Required query:

```text
connection_id
kind
name
```

Optional query:

```text
namespace
pod
container
tail_lines
previous=true|false
events=true|false
```

Events are emitted as:

```text
id: 42
event: activity
data: {"sequence":42,"timestamp":"...","type":"log",...}
```

The browser's **Nearby logs** action uses the timestamps and source metadata
from these records and filters its existing activity buffer. Compose **Project
logs** and **Service logs** open the same API for up to 12 scoped containers
and merge their records in the browser.

## Metrics

### `GET /api/v1/metrics`

Returns the latest in-memory snapshot for every permitted workload. Optional query:

```text
connection_id=<id>
```

The response contains `metrics`, per-connection `errors`, and `observed_at`. Docker samples come from the Engine stats endpoint. Kubernetes samples require `metrics.k8s.io`.

### `GET /api/v1/metrics/stream`

Server-Sent Events stream for one selected workload. Required query:

```text
connection_id
kind
name
```

Optional query:

```text
namespace
interval_seconds
```

Docker accepts one-second or longer intervals. Kubernetes is clamped to fifteen seconds because its Metrics API is a sampled current-value API rather than a live stream. Events are emitted as:

```text
id: 42
event: metric
data: {"sequence":42,"timestamp":"...","cpu_cores":0.12,...}
```

Metric samples are not persisted by the server.

Remote-agent routes are disabled in `0.1.x` and return `404`.
