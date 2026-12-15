# Vaultwarden backup and restore

The storage server runs `runwake-backup-vaultwarden.timer` hourly. Backups contain an online SQLite snapshot from the app node, its RSA key files and optional configuration, and the live attachment and send directories from the storage disk. SQLite and the file directories are read separately while the application runs. For a backup at a maintenance boundary, stop Vaultwarden and its start timer before running a backup.

The encrypted restic repository is `/var/backups/runwake/vaultwarden/repository` on the storage server. Its password file is `/etc/runwake-storage/vaultwarden/backup-password`. The setup also writes a root-only recovery copy to `/data/runwake-storage/vaultwarden/backup-password` outside the exported directory. The repository retains 24 hourly, seven daily, and four weekly snapshots on a disk separate from `/data`.

## Check backups

From the Runwake checkout, use the storage server account with working SSH and sudo access to the app node.

```sh
ssh server sudo -n bash -s -- status vaultwarden odroid@node1 < internal/storage/backup.sh
ssh server sudo -n bash -s -- run vaultwarden odroid@node1 < internal/storage/backup.sh
ssh server sudo -n bash -s -- verify vaultwarden odroid@node1 < internal/storage/backup.sh
```

The commands accept an optional final argument for the forwarded NFS port. It defaults to `22049`. Use `apply` with the same arguments to install or update the timer on a server with restic, Python 3, and OpenSSL. The run command requires the expected NFS mount, matching volume markers, the database and the private key.

Verification restores the latest snapshot under a temporary root-only directory, verifies restored file contents through restic, checks SQLite integrity, and validates the RSA key files. It can run while the app node or the live storage disk is offline. The command removes the temporary restore when it exits.

## Recover a selected snapshot

1. Run `verify` for the latest snapshot or identify an earlier snapshot with `restic snapshots`. From a root shell on the storage server, create a private recovery directory and restore the selected snapshot there.

   ```bash
   umask 077
   export RESTIC_REPOSITORY=/var/backups/runwake/vaultwarden/repository
   export RESTIC_PASSWORD_FILE=/etc/runwake-storage/vaultwarden/backup-password
   restic snapshots
   recovery=$(mktemp -d /var/backups/runwake/vaultwarden/recovery.XXXXXXXX)
   restic restore latest --verify --target "$recovery"
   ```

2. Inspect the staged database with `sqlite3 -readonly "$recovery/var/backups/runwake/vaultwarden/stage/db.sqlite3" 'PRAGMA integrity_check;'`. Require `ok`. The same directory contains the private key and any public key and configuration saved in that snapshot. The restored attachment and send directories are under `$recovery/data/runwake-storage/vaultwarden/live`.

3. When authorized to replace production data, stop `runwake-backup-vaultwarden.timer` on the server and confirm its backup service has finished. Stop `runwake-vaultwarden.timer` and `runwake-vaultwarden.service` on the app node. Keep the current local data and NFS file directories under root-only rollback paths. Check the expected NFS mount and volume marker before transferring files.

4. Place the recovered SQLite database and key files in a clean `/home/runwake/vaultwarden/data` directory on the app node, owned by `runwake` and writable only by that account. Keep any recovered configuration with the recovery files for review. The production unit takes its settings from `/etc/runwake/vaultwarden.env`. Replace the contents of the server's live attachment and send directories with the recovered contents, maintaining the live directories' existing service ownership and permissions.

5. On the app node, start `runwake-vaultwarden.service`, verify sign-in and a representative attachment through the HTTPS endpoint, then start `runwake-vaultwarden.timer`. Start `runwake-backup-vaultwarden.timer` on the server and run and verify a fresh backup. Remove the isolated recovery directory once recovery is accepted.
