# Vaultwarden on a Runwake storage client

The system service runs Vaultwarden in rootless Podman as `runwake`. The data directory on the client holds SQLite, signing keys and other instance files. Attachments and Send files use separate directories on the Runwake NFS volume. The HTTPS reverse proxy forwards to the configured private listener.

## Prepare the host

1. Create the rootless Podman account `runwake`, including its subordinate UID and GID allocations. Pull the pinned image as `runwake` before the first start. Keep `/home/runwake/vaultwarden/data` on a local filesystem and make it private to that account.
2. Provision the `vaultwarden` NFS volume and dedicated SSH tunnel as described in the [storage setup](../../docs/storage.md). The export root and `.runwake-volume` marker must be owned by the storage administrator. Give `runwake` read and write access to its `attachments` and `sends` directories.
3. Install the client status script and application files from the repository root. Edit the example environment to set the external HTTPS URL, private listen address and forwarded NFS port.

   ```sh
   sudo install -D -m 0755 internal/storage/client.sh /usr/local/libexec/runwake-storage-client
   sudo install -D -m 0600 deploy/vaultwarden/vaultwarden.env.example /etc/runwake/vaultwarden.env
   sudoedit /etc/runwake/vaultwarden.env
   sudo install -d -m 0700 -o runwake -g runwake /home/runwake/vaultwarden /home/runwake/vaultwarden/data
   sed "s/@UID@/$(id -u runwake)/g" deploy/vaultwarden/runwake-vaultwarden.service.in |
       sudo tee /etc/systemd/system/runwake-vaultwarden.service >/dev/null
   sudo install -m 0644 deploy/vaultwarden/runwake-vaultwarden.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   ```

4. Verify the mounted volume as `runwake`. Replace the port if you changed it in the environment file.

   ```sh
   sudo -u runwake /usr/local/libexec/runwake-storage-client status vaultwarden 22049
   ```

## Start and verify

Finish any private account bootstrap before enabling the production service. Startup requires the local `db.sqlite3` and `rsa_key.pem` created during bootstrap or restored from backup. The service disables public registration and organization invitations, and refuses to start with a Vaultwarden `config.json` override in the data directory. If replacing an existing deployment, take a private offline backup and disable its automatic restart before releasing its listener.

```sh
sudo systemctl start runwake-vaultwarden.service
sudo systemctl enable --now runwake-vaultwarden.timer
sudo systemctl status runwake-vaultwarden.service
```

Check `/alive` through the reverse proxy and check that the web vault loads at the configured HTTPS URL. The app timer retries after a missed storage dependency during boot. For a planned stop, stop the timer first so it cannot restart the app.

```sh
sudo systemctl stop runwake-vaultwarden.timer runwake-vaultwarden.service
```
