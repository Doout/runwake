# Legacy operator setup for NFS and Vaultwarden

These instructions describe the standalone operator CLI and legacy backup status
workflow. For controller-managed storage in the Runwake UI, see
[Storage and backups](storage.md).

Run `runwake storage` on an operator machine with OpenSSH. It uses local SSH
configuration to reach a Docker server. The server login account uses its own
SSH configuration to reach the Podman node. The CLI runs bundled scripts over
SSH using `sudo -n`. The standalone CLI uses host SSH credentials. The optional UI controller uses
its own host-side setup.

## Before provisioning

- Verify host keys and noninteractive logins on both hops. Use non-root
  administrator accounts with passwordless sudo. The server account also
  needs unattended SSH access to the node after reboot and permission to
  create a reverse loopback TCP forward.
- Use Linux hosts with systemd. The server needs Docker, a mounted `/data`
  disk and a filesystem that supports the append-only attribute. The node
  needs NFSv4 support. The client installer uses APT if `mount.nfs` is missing.
- Reserve the same free TCP port on both hosts for each export. The default
  is 22049. Use trusted hosts because local processes can reach loopback
  ports. The NFS export maps clients to a single UID and GID.
- Determine the numeric UID and GID of the node's `runwake` account. They must
  match for this profile. Replace the example UID, SSH targets and volume
  name below with your own. `controller` and names ending in `-tunnel` are
reserved. Names start with a lowercase letter, contain up
  to 32 lowercase letters, digits or hyphens and end in a letter or digit.

Check access from the operator machine before changing either host. These
examples assume the server SSH account already has its own noninteractive
login on the node. Verify both host fingerprints through a trusted channel
before adding them to the respective accounts' known hosts.

```sh
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes server \
  'sudo -n true && sudo -n docker info >/dev/null && mountpoint -q /data'
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes server \
  'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes odroid@node1 "sudo -n true && id runwake"'
```

On a fresh host, prepare Docker and the storage disk first. The server
builds the NFS-Ganesha image from Debian packages and needs registry and
package mirror access. The installer sets the append-only attribute on
`/data/runwake-storage`. It does not partition or format disks. The client
mount uses `hard,nodev,nosuid,noexec`. An unreachable server can block
filesystem operations until connectivity returns.

## Prepare the dedicated tunnel

Prepare these credentials once before the first `apply`. The installer
uses the server login account's SSH key at `~/.ssh/runwake-storage/NAME`
for a persistent tunnel to `runwake-nfs@HOST`. It takes `HOST` from
`--node`. The ordinary SSH account on the node still handles installation
and backups.

As the server login account, create a separate key for this volume if one
does not exist. Keep its private half on the server.

```sh
install -d -m 700 ~/.ssh/runwake-storage
key=~/.ssh/runwake-storage/vaultwarden
test -e "$key" || ssh-keygen -q -t ed25519 -N '' -f "$key"
cat "$key.pub"
```

On a fresh node, create a dedicated account as root.

```sh
useradd --system --user-group --create-home --home-dir /var/lib/runwake-nfs \
  --shell /usr/sbin/nologin runwake-nfs
passwd -l runwake-nfs
install -d -m 700 -o runwake-nfs -g runwake-nfs /var/lib/runwake-nfs/.ssh
```

Add one line to `/var/lib/runwake-nfs/.ssh/authorized_keys`. Replace
`SERVER_IP` with the server's source address as seen by the node and use
the full public key generated above. Set the file owner and group to
`runwake-nfs` and its mode to `0600`.

```text
from="SERVER_IP",restrict,port-forwarding,permitlisten="127.0.0.1:22049" ssh-ed25519 PUBLIC_KEY
```

Integrate the following block with the node's SSH daemon configuration,
substituting that same address. If an `AllowUsers` list is already in use,
include `runwake-nfs@SERVER_IP` alongside existing entries. Keep the
management connection open while checking the effective configuration.

```text
Match User runwake-nfs Address SERVER_IP
    DisableForwarding no
    AllowTcpForwarding remote
    AllowAgentForwarding no
    AllowStreamLocalForwarding no
    X11Forwarding no
    PermitTunnel no
    PermitOpen none
    GatewayPorts no
    PermitListen 127.0.0.1:22049
    MaxSessions 0
    PermitTTY no
    ForceCommand /usr/sbin/nologin
Match all
```

For additional exports, reserve a different port for each, add each
public key with its own `permitlisten` restriction and list the allowed
listeners on the daemon's `PermitListen` line. Check `sshd -t` and
`sshd -T -C user=runwake-nfs,addr=SERVER_IP,host=SERVER_HOST` as root.
Check the management account separately to ensure its access remains
intact. Reload the SSH service after those checks pass, then confirm a
second management login works before closing the first session.

## Provision storage

In Bash or Zsh, keep the same arguments for each command.

```sh
volume=(--server server --node odroid@node1 --name vaultwarden --port 22049)
runwake storage plan "${volume[@]}" --uid 1001
runwake storage apply "${volume[@]}" --uid 1001
runwake storage status "${volume[@]}"
```

`plan` validates inputs and prints paths without connecting. `apply` creates
the server export at `/data/runwake-storage/vaultwarden/live`, runs an NFS
container and enables a systemd SSH tunnel. It then configures the node mount
at `/mnt/runwake/vaultwarden` and a timer to retry mounting it. A failed
client step can leave server resources in place. Use `status` to check the
server, tunnel, mount source, options and volume marker.

Follow the [Vaultwarden deployment guide](../deploy/vaultwarden/README.md)
to deploy the application separately. The [Vaultwarden service template](../deploy/vaultwarden/runwake-vaultwarden.service.in)
requires the mount and checks its identity and writable directories before
starting Podman. Keep the SQLite database and keys local at
`/home/runwake/vaultwarden/data` and mount only the NFS `attachments` and
`sends` directories beneath the container's `/data`. Runwake's managed
deployment move operation does not cover this host-managed service.

## Enable and test hourly backups

Install restic, OpenSSL and Python 3 on the server and Python 3 with SQLite
on the node. The server's `/var/backups` must be on a different filesystem
from `/data`. Allow space for a temporary restore. Start Vaultwarden first
so its database and RSA key exist.

```sh
runwake storage enable-backups "${volume[@]}"
runwake storage backup "${volume[@]}"
runwake storage verify "${volume[@]}"
runwake storage backup-status "${volume[@]}"
```

The server's systemd timer runs hourly. Each backup checks the volume,
takes a SQLite online backup, copies the RSA key files and optional
`config.json`, and saves those files with the live attachments and sends.
The database and files can change at different times during the backup.
Retention keeps 24 hourly, seven daily and four weekly snapshots.
`verify` restores the latest snapshot into a temporary directory and
checks the files, database integrity and RSA keys without changing live data.

The encrypted restic repository is at
`/var/backups/runwake/vaultwarden/repository`. Protect a separate copy of
`/etc/runwake-storage/vaultwarden/backup-password` for recovery. Both
filesystems are on the same server. Keep an independent off-host copy for
recovery from server loss. See [Vaultwarden restore instructions](storage-restore.md)
for a selected snapshot and the locations of restored files.

## Show backup status in Runwake

To display backup results in **Workloads → Deployments**, merge these
settings into the Runwake service on the storage server after the first
backup. Preserve existing environment variables and mounts.

```yaml
environment:
  RUNWAKE_BACKUP_STATUS_DIR: /run/runwake-backups
volumes:
  - /var/lib/runwake-storage/status:/run/runwake-backups:ro
```

Mount only the status directory. The dashboard reads the status files
without access to the backup password, repository or live volume.
