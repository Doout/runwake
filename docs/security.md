# Security model

Runwake crosses infrastructure trust boundaries. This document states what the MVP does and does not protect.

## Server access

Create the administrator before publishing a shared or remotely reachable
server. Runwake stores the administrator's bcrypt password hash in the data
directory. Browser sign-in issues an HttpOnly, SameSite=Strict cookie. Runwake
stores session token hashes in the data directory. Sessions expire 30 days after
sign-in and survive restarts when the data directory is preserved. Sign-out
revokes the current session, and replacing the administrator credentials
invalidates all existing browser sessions. An optional `RUNWAKE_AUTH_TOKEN`
grants bearer access to protected APIs after setup. [Administrator setup and token migration](authentication.md)

Terminate HTTPS at a trusted reverse proxy for remote access. Preserve the
public `Host` and have the proxy set `X-Forwarded-Proto` to `https` for
HTTPS requests so Runwake can set a Secure session cookie and validate the
request origin.

## Credential encryption

Kubeconfigs, Kubernetes environment overrides, Docker TLS material, SSH private keys, HTTP proxy credentials, and managed deployment environment values are encrypted with AES-256-GCM.

The master key is either:

- a base64-encoded 32-byte value in `RUNWAKE_SECRET_KEY`; or
- a generated key file in the Runwake data directory.

File permissions are restricted when the operating system supports them. Host filesystem and volume security still matter.

## Kubeconfig execution

Kubeconfig exec plugins execute local programs. Runwake inspects the selected user and applies a deny/allowlist/allow policy before Kubernetes operations. Shared installations should use an allowlist and narrowly controlled helper binaries.

## Docker permissions

A Docker socket is a privileged host capability, including when the socket is mounted read-only. Runwake defaults Docker connections to `read_only`. Both access modes can read image, volume, and network inventory. The `manage` mode enables container start, stop, restart, force-delete, single-container image updates, and supported Compose operations through the UI and API. The access mode controls Runwake's own actions. The socket retains the Engine API's privileges.

The administrator and any configured API bearer token can use actions on
`manage` connections. Keep shared deployments behind HTTPS, protect those
credentials, and use TLS, SSH, or a narrowly scoped socket proxy for remote
Docker access.

Managed deployment environment values are also visible to principals with
access to the container runtime. Published TCP ports can be reachable on the
host's network interfaces; restrict them with host and network firewalls. See
[managed deployments](managed-deployments.md) for move and recovery limits.

## Managed Routebell routes

Runwake administrators and API bearer tokens can opt new managed deployments
into Routebell routing on allowed **Manage containers** connections. Routebell
limits managed routes to the configured hostname namespace, node IPv4
addresses, and host port range. Keep both configuration files writable only
by trusted operators. Limit access to the dedicated Unix control socket to
Routebell and Runwake. Socket access can change routes in that namespace.

The public URL uses TLS at Routebell. The connection from Routebell to each
node's published port uses HTTP. Use a trusted backend network and restrict
the managed host port range to Routebell's backend source address on every
eligible host. The application's URL is reachable by clients with access to
Routebell's ingress. Configure application authentication where required.
[Managed routing setup](managed-deployments.md#publish-a-stable-url-with-routebell)

## Browser content

The server applies a Content Security Policy that allows scripts and fonts from Runwake's own origin, denies framing, and disables referrer leakage.

## Automatic image updates

Runwake can replace individually enrolled containers after an hourly check
verifies a new build of their configured tag. Replacement requires **Manage
containers** access. Changing the connection to **View only** pauses Runwake
auto-updates. [Runwake auto-update settings](container-updates.md#enable-runwake-auto-updates)

The optional Watchtower worker runs on the Docker host with access to the
Docker socket. Its scope and enrollment labels control which containers it
selects. The worker acts independently of the Runwake server and its
connection access mode. Changing a Runwake connection to **View only** disables
worker start and stop from Runwake. Stop the worker itself to suspend scheduled
updates. [Worker setup and operations](container-updates.md#configure-a-host)

## Log data

Logs may contain secrets, personal information, or customer data. Runwake sends them through memory and to connected viewers. It does not persist them by default, but transport security and viewer authorization remain required.

## Not implemented in the MVP

- multi-user accounts or per-user RBAC;
- external identity providers;
- audit history;
- secret-manager integrations;
- remote agents;
- signed updates;
- tamper-evident log storage.

Do not represent the MVP as a multi-tenant security boundary.
