# Security model

Runwake crosses infrastructure trust boundaries. This document states what the MVP does and does not protect.

## Server access

Set `RUNWAKE_AUTH_TOKEN` for any shared or remotely reachable server. The browser exchanges it for an HttpOnly, SameSite=Strict cookie. API clients may use a bearer token.

Runwake does not terminate TLS. Use a trusted reverse proxy or private network.

## Credential encryption

Kubeconfigs, Kubernetes environment overrides, Docker TLS material, SSH private keys, and HTTP proxy credentials are encrypted with AES-256-GCM.

The master key is either:

- a base64-encoded 32-byte value in `RUNWAKE_SECRET_KEY`; or
- a generated key file in the Runwake data directory.

File permissions are restricted when the operating system supports them. Host filesystem and volume security still matter.

## Kubeconfig execution

Kubeconfig exec plugins execute local programs. Runwake inspects the selected user and applies a deny/allowlist/allow policy before Kubernetes operations. Shared installations should use an allowlist and narrowly controlled helper binaries.

## Docker permissions

A Docker socket is a privileged host capability, including when the socket is mounted read-only. Runwake defaults Docker connections to `read_only`. Both access modes can read image, volume, and network inventory. The `manage` mode enables container start, stop, restart, force-delete, and supported Compose operations through the UI and API. The access mode controls Runwake's own actions. The socket retains the Engine API's privileges.

Anyone who can authenticate to a Runwake server can use actions on its `manage` connections because the current release has one administrative access token and no per-user RBAC. Keep shared deployments behind HTTPS, protect the token, do not expose an unauthenticated Docker TCP endpoint, and prefer TLS, SSH, or a narrowly scoped socket proxy.

## Browser content

The server applies a Content Security Policy that allows scripts and fonts from Runwake's own origin, denies framing, and disables referrer leakage.

## Automatic image updates

The optional Watchtower worker runs on the Docker host with access to the
Docker socket. Its scope and enrollment labels control which containers it
selects. The worker acts independently of the Runwake server and its
connection access mode. Changing a Runwake connection to **View only** disables
worker start and stop from Runwake. Stop the worker itself to suspend scheduled
updates. [Worker setup and operations](container-updates.md)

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
