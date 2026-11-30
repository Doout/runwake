# Verification

Runwake `0.1.0` uses the following release checks:

```sh
make check
make vuln
make race
make smoke
make release VERSION=0.1.0
```

These validate Go formatting, unit and integration tests for both modules, the
race detector, `go vet`, GolangCI-Lint, JavaScript syntax, compilation, startup,
the health API, cross-platform archives, and checksums.

The release pipeline also verifies that:

- the embedded UI reports version `0.1.0`;
- remote-agent HTTP routes return `404`;
- release archives contain the Runwake server, README, and license;
- no generated binaries, runtime data, credentials, or local tool state are tracked.

## Unreleased Docker operations

A disposable fixture on the `kiri` Docker context exercised resource inventory,
read-only denial of container start and stop, managed container lifecycle, and
Compose preview and apply. The checks also covered stale preview rejection and
a service stop that preserved another service. The fixture was removed after
the checks.

### Automatic image updates

```sh
DOCKER_CONTEXT=kiri scripts/test-update-worker.sh --dind
```

The scheduled Watchtower 1.24.1 worker negotiated API 1.57 with a disposable
Docker 29.10.1 daemon whose minimum API was 1.44. It pulled a new digest from
the fixture registry, recreated the enrolled container, and preserved data in
its named volume and explicitly adopted anonymous volume.

Seven control containers retained their container IDs, image IDs, and start
times. The controls covered no labels, a scope label alone, an enable value of
`1`, the wrong scope, explicit disablement, monitor-only enrollment, and an
unlabelled container sharing the enrolled container's network namespace. The
fixture and its anonymous volumes were removed after the test.

Live Kubernetes, cloud credential helpers, and native desktop release signing,
notarization, and installers require separate validation.
