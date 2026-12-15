# Runwake storage controller on server

Runwake sends storage requests to the host controller over a Unix socket. The
controller runs as the operator who invokes the installer through `sudo`. It
uses that account's unattended SSH and sudo access to provision exports, mount
them on the configured node and manage backups. Keep the SSH keys, backup
credentials and controller state on the host.

## Prepare and verify

1. Confirm the node's management login, UID and prepared tunnel ports. See
   [the storage guide](../../docs/storage.md) for host requirements.
2. Build the Linux binary for the server architecture. Record its SHA256 and
   exercise that binary using a separate controller socket, state file and
   configuration with a reserved test port. Test create, check, backup and
   verify on a disposable volume. Confirm the test's resources and port are
   released before enabling the production configuration.
3. Check [controller.node1.json](controller.node1.json) against the host. It
   enrolls the existing Vaultwarden volume on node1 with its hourly schedule.
   Starting the controller records that enrollment. It only runs host storage
   commands in response to requested operations.

## Pair a node for application deployments

Add `connection_id` and `runtime_id` together to the matching entry in `nodes`
in a private copy of the controller configuration. Each value must be unique
within the configuration. Omit both fields on nodes that provide standalone
storage only. Pair the controller's SSH target with a direct Runwake connection
to the runtime on that same node and enable **Manage containers** on it.

- `connection_id` comes from the signed-in
  [`GET /api/v1/connections`](../../docs/api.md#get-apiv1connections) response.
- `runtime_id` is the Docker daemon ID from `docker info --format '{{.ID}}'`
  for the same Docker endpoint. With Podman, query `/info` on the local socket
  used by the Runwake connection and record `Name` and `DockerRootDir`. From
  an SSH session using the same pinned host keys as Runwake, take the verified
  `SHA256:` host key fingerprint from `ssh -v` and remove the `SHA256:` prefix.
  With these three values in `ssh_key`, `podman_name` and `podman_root`, compute
  the ID on Linux as shown below. Use the exact values from the connected
  runtime and the SSH host key negotiated for that connection.

  ```sh
  printf '%s\0%s\0%s' "$ssh_key" "$podman_name" "$podman_root" | sha256sum
  ```

  Set `runtime_id` to `podman:` followed by the lowercase hexadecimal digest.

Use the private configuration when installing or updating the controller and
restart it after changes. Recheck the pairing if you replace a runtime or
change the Podman SSH host key, hostname or storage root. Verify on a
disposable deployment by writing data to the NFS path, removing the app and
deploying again with the same volume. Check that the data is still available.

## Install the controller

Copy the bundle and verified binary to a private directory on the server.
Run the installer from the non-root operator account with the binary and its
expected SHA256. It uses the validated `SUDO_USER` account for the service and
runtime directory. It installs the configuration with mode `0440` and owner
`root:runwake-storage`.

```sh
sudo ./install-controller.sh ./runwake-linux-amd64 "$RUNWAKE_SHA256" ./controller.node1.json
sudo systemd-analyze verify /etc/systemd/system/runwake-storage-controller.service
sudo systemctl enable --now runwake-storage-controller.service
sudo systemctl is-active runwake-storage-controller.service
sudo stat -c '%a %U %G %n' /run/runwake-storage /run/runwake-storage/controller.sock /var/lib/runwake-storage-controller
```

The expected directory and socket modes are `0750` and `0660`, both owned by
the operator and the `runwake-storage` group. GID 10001 is reserved for socket
access. The state directory is `0700`. Back up its `allocations.json`
independently of the container and preserve it on upgrades. Keep the runtime
parent directory stable across controller restarts so Runwake can connect to
the replacement socket through its existing bind mount.

## Connect Runwake

Merge [compose.controller.yaml](compose.controller.yaml) into the service's
active Compose override. Append the supplemental group and directory bind
alongside existing entries. Preserve the existing data volume, Docker socket
and backup-status bind, authentication settings, and routing labels.

Save the active Compose files, existing image reference and Runwake data in a
private rollback directory before recreating the service. Render the merged
configuration with `docker compose config --quiet`, then recreate only the
Runwake service with the matching new image. Confirm the health endpoint
reports the deployed version, unauthenticated requests receive HTTP 401,
and the signed-in Storage view reports node1 and Vaultwarden. Check the
existing Vaultwarden service and backup timer independently of that view.

To roll back Runwake, restore its previous Compose override and image, then
recreate only Runwake. Keep the controller state and host storage resources
for any allocations created after deployment.
