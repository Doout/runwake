# Storage and backups

Runwake can manage storage through an optional host controller. An operator sets
up the controller, its SSH access and dedicated capacity for each node before
users can use **Workloads → Deployments → Storage & backups**. See the
[controller setup](../deploy/storage/) for configuration and prerequisites.
The supplied node1 preparation script provisions dedicated restricted SSH keys
and ports 22050–22057, preserving the existing Vaultwarden port 22049. It
requires SSH and passwordless sudo on the node. Configure capacity explicitly
for each additional node. Without the controller, this feature is unavailable.

The server and node must run Linux with systemd. The server needs Docker, a
mounted `/data` filesystem supporting the append-only attribute, and a separate
`/var/backups` filesystem with restic, Python 3 and OpenSSL. The node needs
NFSv4 support. Verify host keys, unattended SSH and passwordless sudo, and
reserve a separate loopback tunnel port and restricted key for each volume.
The configured UID and GID must match the node's service account. The server
builds the NFS image from Debian packages and needs registry and package mirror
access. An unreachable server can block operations on the hard NFS mount.

In Storage & backups, choose a node and create a named volume, then select an
off, hourly or daily backup schedule. Names `controller`, `vaultwarden`, and
names ending in `-tunnel` are reserved. You can check or repair a volume and run
or verify a backup from the same screen. Operations run on the host and may take
time. Check their status before starting another operation. Daily backups run
at 02:00 UTC. The operator CLI is not needed for routine management. The [legacy operator
setup](storage-setup.md) remains available for standalone provisioning and status.

Generic volumes expose the server’s NFS `live/data` directory at
`/mnt/runwake/<name>/data` on the selected node. The NFS export maps all client
requests to the configured UID and its matching GID. Runwake can bind this
directory into one [managed deployment](managed-deployments.md#use-nfs-data-storage)
on a paired connection. Select an existing volume or create one during
deployment. Protect access on the node and verify application writes and file
permissions using the intended image.

Generic backups copy the data directory while applications can still write to
it. They reject symlinks, special files, nested filesystems and unreadable
entries. Use an application-aware backup for databases and other workloads
that require consistent snapshots. The operator-configured Vaultwarden volume
uses a SQLite online backup and copies its keys, attachments and sends
separately. Database and files can change at different times.

Backups use a separate filesystem on the storage host, but are not a substitute
for an off-host copy. Generic repositories are stored at
`/var/backups/runwake/<name>/repository` and their passwords at
`/etc/runwake-storage/<name>/nfs-backup-password`. Protect an off-host copy of
both and test recovery. Verification restores the latest snapshot in an isolated
temporary directory. Retention keeps 24 hourly, 7 daily and 4 weekly snapshots.
See the [Vaultwarden restore guide](storage-restore.md).
The controller persists each registration before provisioning and keeps it
when an operation fails. Use **Repair** to retry. Preserve the controller
state file when upgrading or recovering the host. Removing a deployment keeps
its NFS registration, data and backup schedule. To reuse the data after
removal, choose **Existing NFS** when deploying on the same node.
