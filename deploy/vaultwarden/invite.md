# Invite a Vaultwarden account

Keep self-registration and organization invitations disabled. To add an account, use the production image and data directory with `invite.py`. The script binds a temporary container to loopback, generates a signed invitation through Vaultwarden, and captures it locally. It removes the temporary container and mail capture before returning. The invitation expires after 24 hours by default.

On the vault host, stop the system timer first and then stop the system service. Confirm that both units are inactive before running the script. This prevents a scheduled start from overlapping the bootstrap.

```sh
sudo systemctl stop runwake-vaultwarden.timer
sudo systemctl stop runwake-vaultwarden.service
sudo systemctl is-active runwake-vaultwarden.timer runwake-vaultwarden.service
```

Use the same rootless Podman account as the service. The image must already be present locally. From a workstation with SSH access, set the variables for your deployment and choose an unused destination file.

```sh
(
  umask 077
  set -C
  remote_command=$(python3 -c 'import shlex, sys; print(shlex.join(sys.argv[1:]))' \
    sudo -n -u runwake env "XDG_RUNTIME_DIR=$VAULT_RUNTIME_DIR" \
    python3 - --image "$VAULT_IMAGE" --data-dir "$VAULT_DATA_DIR" \
    --domain "$VAULT_DOMAIN" --recipient "$VAULT_RECIPIENT") || exit
  ssh "$VAULT_HOST" "$remote_command" \
    < deploy/vaultwarden/invite.py > "$PRIVATE_INVITE_FILE"
)
```

On success the destination contains the private invitation URL and the expiry is reported separately. Start the production service and then the timer with the normal configuration.

```sh
sudo systemctl start runwake-vaultwarden.service
sudo systemctl start runwake-vaultwarden.timer
```

Give the URL to the intended recipient through a private channel. The recipient opens it and chooses their own master password. Remove the file after it has been delivered or used.

If the script fails after Vaultwarden creates the invitation, use the authenticated Vaultwarden admin controls during a private maintenance window to remove the pending account or resend its invitation. Confirm the account is still pending before removing it.
