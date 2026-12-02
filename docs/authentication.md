# Authentication

## Runwake administrator

On first launch, create the administrator account in the setup screen. This
applies to hosted, browser desktop, and native desktop deployments. Sign in
with that username and password on subsequent visits. Runwake stores a
password hash in the data directory and has no default credentials.

Use a username with 1 to 64 characters. Start with a letter or number and
use only ASCII letters, numbers, periods, underscores, hyphens, or `@`.
Use a password with at least 12 characters and at most 72 UTF-8 bytes.
Include at least one non-whitespace character.

For interactive setup, keep the service reachable only by the intended
administrator until the account is created. With no administrator and no
legacy access token configured, the first visitor who completes setup becomes
the administrator.

### Browser sessions

Browser sessions expire 30 days after sign-in. They survive sleep and server
restarts when Runwake uses the same persistent data directory and the browser
retains its session cookie. Sign out to end the current session. Replacing the
administrator credentials invalidates all existing browser sessions.

Run a single active Runwake process per data directory so session updates,
including sign-outs, are preserved.

When upgrading from a release that kept sessions in memory, sign in again once
to create a persistent session.

### CI/CD provisioning

Set `RUNWAKE_ADMIN_USERNAME` and exactly one of
`RUNWAKE_ADMIN_PASSWORD` or `RUNWAKE_ADMIN_PASSWORD_FILE` before starting
Runwake. The file option reads a mounted secret and removes one trailing LF or
CRLF.

```sh
RUNWAKE_ADMIN_USERNAME=operator \
RUNWAKE_ADMIN_PASSWORD_FILE=/run/secrets/runwake/admin-password \
runwake serve --listen 0.0.0.0:8080 --data-dir /data
```

Runwake creates the account before it starts accepting requests when a
username and password are available. If either is missing, empty, or only
whitespace, open Runwake to create the account in the setup screen. A
whitespace-only password file also opens the setup screen. Runwake reads the
password file only when a username is supplied.

With a username supplied, startup fails if both password sources are set to
nonblank values or the selected password file cannot be read. Invalid
credentials in a complete pair also stop startup. Passwords that contain a
non-whitespace character retain their leading and trailing whitespace, apart
from the single final line ending removed from a password file.

After the account exists, Runwake skips the bootstrap variables on every
restart. You can remove the bootstrap values and secret mount after verifying
sign-in. Keep the data directory on persistent storage and configure HTTPS for
remote access.

Docker Compose accepts the bootstrap variables from the invoking environment.
Supply credentials before starting Compose on a shared host because the example
publishes Runwake's port. For file-based provisioning, mount the secret with a
Compose override or a `docker run` volume. Set `RUNWAKE_ADMIN_PASSWORD_FILE`
to the path inside the container and leave `RUNWAKE_ADMIN_PASSWORD` unset.
If Compose reports a permission error under `/data` when using an existing
volume, ensure the volume is writable by the Compose container user. The
image supplies its data directory permissions when Docker initializes an
empty volume.

### Kubernetes deployment

Set the image in the [Kubernetes deployment manifest](../deploy/runwake-server.yaml)
to your Runwake build. The deployment uses one replica and the `Recreate`
strategy so the previous pod stops before the replacement starts during an
update. The image runs as UID and GID `10001`. Ensure the `runwake-data`
persistent volume is writable by that user. Before deploying,
create the `runwake-system` namespace and populate the `runwake-server`
Secret with its required `secret-key` from your deployment secret store.
Keep the existing encryption key when upgrading. The optional `auth-token`
key configures legacy token migration and bearer API access.

For interactive setup, omit the administrator keys and use port forwarding
to reach the setup screen.

```sh
kubectl -n runwake-system port-forward service/runwake 8080:8080
```

Open http://localhost:8080 to create the account. Keep the service private
until setup is complete.

For unattended setup, add `admin-username` and `admin-password` to the
Secret before deploying Runwake. The manifest reads these optional keys
into the bootstrap environment.

For file-based provisioning, mount only the Secret's `admin-password` key
read-only in the container. Replace `RUNWAKE_ADMIN_PASSWORD` with
`RUNWAKE_ADMIN_PASSWORD_FILE` pointing to that file, which must be readable
by the container user.

### Migrate an access-token installation

Keep the existing `RUNWAKE_AUTH_TOKEN` or `--auth-token` setting in place
when upgrading. During interactive setup, Runwake requires that token or
the previous signed-in browser session to authorize account creation. To
perform the upgrade unattended, supply the bootstrap credentials before
starting the new release. After setup, browser sign-in uses the account.

Keep the token configured if automation uses
`Authorization: Bearer <server-token>` for the Runwake API. It is accepted
for protected APIs after the administrator exists. You may remove the
setting and restart when bearer access is no longer needed. Monitor scripts
can continue using the public health endpoint during setup.

## Kubernetes authentication

Runwake deliberately relies on kubeconfig semantics rather than defining provider-specific credentials.

### Kubeconfig path

Path mode is best for laptop use:

```text
~/.kube/config
```

Runwake reads the selected context and calls the Kubernetes API directly. No
`kubectl` executable is required. Referenced files are resolved relative to the
kubeconfig on the machine running Runwake. Supported fields include:

```yaml
certificate-authority: /path/to/ca.crt
client-certificate: /path/to/client.crt
client-key: /path/to/client.key
```

Embedded forms work as well:

```yaml
certificate-authority-data: ...
client-certificate-data: ...
client-key-data: ...
```

### Uploaded kubeconfig

Runwake parses the submitted content directly, embeds its CA and client
certificate material, and encrypts the resulting minimal kubeconfig.

A kubeconfig with file references can only be flattened if those files exist on the Runwake host at import time. Otherwise, flatten it before upload:

```sh
kubectl config view --raw --flatten > runwake.kubeconfig
```

### Exec credential plugins

Modern cloud kubeconfigs often contain:

```yaml
users:
  - name: cloud-user
    user:
      exec:
        command: aws
        args: [eks, get-token, ...]
```

Direct API connections intentionally do not execute these external credential
binaries. Use a kubeconfig containing a static token or client certificate. For
example, OpenShift users can export the token-based kubeconfig produced after
login. Cloud-managed clusters may require a short-lived token to be refreshed
outside Runwake until native authentication for that provider is implemented.

### Hosted deployments

A hosted server cannot use a developer's local keychain, browser login session, or filesystem unless those resources are available to the Runwake process. Use a dedicated kubeconfig and credential-helper environment for hosted private-cluster access.
