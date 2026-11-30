# Authentication

## Runwake administrator

On first launch, create the administrator account in the setup screen. This
applies to hosted, browser desktop, and native desktop deployments. Sign in
with that username and password on subsequent visits. Runwake stores a
password hash in the data directory and has no default credentials.

Use a username with 1 to 64 characters. Start with a letter or number and
use only ASCII letters, numbers, periods, underscores, hyphens, or `@`.
Use a password with at least 12 characters and at most 72 UTF-8 bytes.

For interactive setup, keep the service reachable only by the intended
administrator until the account is created. With no administrator and no
legacy access token configured, the first visitor who completes setup becomes
the administrator.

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

Runwake creates the account before it starts accepting requests. An incomplete
pair, both password sources, or invalid credentials stop startup. Omit all
three variables to use interactive setup. After the account exists, Runwake
skips the bootstrap variables on every restart. You can remove the
bootstrap values and secret mount after verifying sign-in. Keep the data
directory on persistent storage and configure HTTPS for remote access.

Docker Compose accepts the bootstrap variables from the invoking environment.
Supply credentials before starting Compose on a shared host because the example
publishes Runwake's port. For file-based provisioning, mount the secret with a
Compose override or a `docker run` volume. Set `RUNWAKE_ADMIN_PASSWORD_FILE`
to the path inside the container and leave `RUNWAKE_ADMIN_PASSWORD` unset.

The Kubernetes example reads the username and
encryption key from the `runwake-server` Secret and mounts its
`admin-password` key as a file. Before applying the manifest, create the
`runwake-system` namespace and populate that Secret from your deployment
secret store. The required keys are `admin-username`, `admin-password`, and
`secret-key`. The optional `auth-token` key configures bearer access.
[Kubernetes deployment manifest](../deploy/runwake-server.yaml)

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
