# Architecture

Runwake uses one shared Go core for browser, hosted, container, and desktop delivery.

```text
Browser or native WebView
        │ HTTP + SSE
        ▼
runwake server
        │
        ├── Kubernetes HTTP API
        └── Docker Engine API
```

## Core principles

1. Inventory and current metric snapshots remain inexpensive and bounded.
2. Logs and detailed metric streams open only while a user views them.
3. Runtime facts, application output, and metric samples remain distinct.
4. The server does not require an external database, log backend, or time-series store.
5. Connections default to read-only; the server permits the narrow Docker action interface only after a saved connection explicitly opts into changes.

## Core packages

- `internal/kube` — direct Kubernetes API access and kubeconfig parsing;
- `internal/dockerapi` — Docker Engine workload and resource inventory, events, logs, metrics, Compose metadata, and guarded container actions;
- `internal/provider` — normalized provider interfaces;
- `internal/activity` — shared on-demand streams, bounded replay, and fan-out;
- `internal/metrics` — current snapshot caching and selected-workload metric streams;
- `internal/workloadcache` — replaceable workload-inventory cache boundary and in-memory adapter;
- `internal/store` — atomic JSON state, AES-GCM encrypted blobs, and administrator credentials;
- `internal/server` — HTTP API, SSE, authentication, browser session storage, and embedded UI.

Remote-agent packages remain in the repository for later development. Their UI,
API routes, executables, and release artifacts are disabled in `0.1.x`.

## Administrator access

Startup can provision the single administrator before serving requests. An
unconfigured server exposes browser setup and public health. Once setup
completes, the server stores browser sessions in the data directory and accepts
an API bearer token if configured. An existing access token guards interactive
setup during migration. [Administrator setup and migration](authentication.md)

## Provider interface

A provider exposes inventory, namespaces, current metrics, live activity, and
selected-workload metric streams. Kubernetes and Docker implementations normalize
their output into shared workload, activity, and metric records. Direct Docker
providers additionally expose optional interfaces for resource inventory and
guarded Docker runtime actions.

## Activity fan-out

One upstream stream is shared for identical requests:

```text
provider stream
     │
bounded in-memory replay
     ├── browser A
     ├── browser B
     └── browser C
```

The upstream closes after the final subscriber leaves. Runwake does not persist
logs. A slow viewer receives an explicit dropped-record marker instead of blocking
the provider. Opening nearby logs from a runtime event filters the browser's
existing buffer by timestamp and source. It makes no additional upstream request.

## Metrics

Overview requests use a short in-memory snapshot cache with concurrent-request
coalescing. Selected-workload streams share one provider stream and keep a bounded
browser history. No metric samples are written to disk.

## Workload inventory

Successful discovery results are cached per connection. The UI reads this cache
when it opens and refreshes only connections without a snapshot or connections
the user explicitly selected. A partial refresh replaces inventory for its target
connections and leaves every other connection untouched.

`workloadcache.Cache` separates storage from discovery. `0.1.x` uses the in-memory
adapter, so snapshots survive page navigation and browser reloads but not a server
restart. A later Redis or SQLite adapter can use the same interface. Snapshot
timestamps are retained so background refresh policy can be added without changing
the API shape.

## Kubernetes flow

1. Resolve the kubeconfig and selected context.
2. Load static credentials and TLS configuration from the selected user and cluster.
3. Call the Kubernetes HTTP API directly without invoking `kubectl`.
4. List permitted workloads and resolve selected workloads to Pods.
5. Open Pod/container log streams and optional event watches.
6. Read `metrics.k8s.io` when available.

## Docker flow

The Docker client negotiates the Engine API, inspects containers, streams logs and
events, and reads current stats. Inspect metadata also supplies Compose services,
networks, ports, volumes, and bind mounts for the topology view. Resource reads
combine bounded lists of images, volumes, and networks with container summaries.
They preserve available results when a list or its container references are
incomplete. Runtime action routes reload the saved connection, require direct
Docker `manage` access, and invalidate inventory and metric snapshots after
applying changes. Compose plans resolve existing containers and dependency
labels from Docker. Apply verifies the preview revision against a fresh plan
before acting on the ordered targets.

## Desktop delivery

The desktop shell starts the same server on an ephemeral loopback address and
navigates the native WebView to it. Browser, container, hosted, and desktop modes
therefore share the same HTTP and SSE behavior.
