# Managed deployments

Runwake creates single-container applications on direct Docker or Podman
connections that allow **Manage containers**. You can move applications with no
data mount or a managed local volume. NFS-backed deployments stay on their
original node. Runwake manages new applications it creates. Moves are
operator initiated.

An optional Routebell integration gives a new deployment a stable HTTPS URL
that follows it when it moves between configured nodes.

## Try a deployment

Use two reachable nodes with the same image build and enough disk space.
Create and test their direct connections in Runwake, and enable **Manage
containers** on each. Podman deployment connections require authenticated SSH
to the node's local Podman socket. The administrator account or configured API bearer token
can perform these actions, so protect those credentials and use HTTPS for shared
Runwake installations. Only public images are supported; Runwake does not supply
registry credentials.

For a small ARM-compatible, long-running pilot:

1. Open **Workloads → Deployments** and choose **Deploy application**.
2. Enter `pilot-web` for the name, `docker.io/library/nginx:alpine` for the public image, and
   choose the first node. Both nodes need the same image build for their platform.
3. Expand **Ports and environment**, enter an available host TCP port
   such as `8080` and container port `80`, then choose **Deploy**. The pilot
   does not need a data volume or environment variables.
4. Open the application to see its status, placement, workload and logs. Check
   the response from the host on port 8080 using an appropriate network path.
5. Choose **Move**, select the second node, and review the preview before
   choosing **Approve move**. After it is ready, check the response on the
   destination. For a deployment without a managed route, update any DNS or
   proxy route pointing at the old node.

Published ports bind on the host and may be reachable beyond the local machine.
Restrict access with host and network firewalls.

## Publish a stable URL with Routebell

Use Runwake and Routebell builds that support managed routes. Choose a dedicated
lowercase DNS suffix such as `apps.example.test` and point its wildcard DNS record
(`*.apps.example.test`) at Routebell's HTTPS ingress. Configure Routebell with a
TLS certificate covering that wildcard, trusted by your clients, and expose the
HTTPS listener on port 443 to those clients. Use a nonempty lowercase prefix
such as `rw-` and keep existing Routebell routes out of the managed namespace.

1. Add a `managed_routes` object to Routebell's JSON config. Use lowercase DNS
   labels for node aliases and map each to the node's reachable RFC 1918 private
   IPv4 address. Choose an inclusive host port range between `1024` and `65535`.
   This example uses PEM files for the wildcard certificate and key.

   ```json
   {
     "tls": {
       "cert": "/etc/routebell/tls/apps-fullchain.pem",
       "key": "/etc/routebell/tls/apps-key.pem"
     },
     "managed_routes": {
       "socket": "/run/routebell-managed/routes.sock",
       "suffix": "apps.example.test",
       "prefix": "rw-",
       "nodes": {
         "node-a": "10.20.30.10",
         "node-b": "10.20.30.11"
       },
       "port_min": 8080,
       "port_max": 8099
     }
   }
   ```

2. On Linux, create a dedicated socket directory owned by the Routebell user and
   a group shared with Runwake. Use setgid directory mode `2750`. Routebell
   creates the control socket with mode `0660`. Give Runwake the shared group.
   For a containerized Runwake, add the group's numeric GID and bind-mount the
   directory read-only so Runwake can see the socket after Routebell replaces it.
   Keep the Routebell admin and Docker sockets out of this directory.
3. Configure the host firewall on each deployment node to allow the managed
   port range only from Routebell's backend source address. Verify from the
   Routebell host that it can reach a published port on each allowed node, and
   verify from an untrusted network that the port is blocked. Routebell
   terminates TLS and uses HTTP to reach the application, so use a trusted
   backend network.
4. Save a separate JSON file for Runwake. Match the suffix, prefix, node aliases
   and port range. Use the absolute socket path as seen by Runwake. In `nodes`,
   map each saved Runwake connection ID to the alias for that same node in
   Routebell. Use a distinct alias for each connection. Find IDs in the
   signed-in response from
   [`GET /api/v1/connections`](api.md#get-apiv1connections).

   ```json
   {
     "socket": "/run/routebell-managed/routes.sock",
     "suffix": "apps.example.test",
     "prefix": "rw-",
     "nodes": {
       "connection-id-a": "node-a",
       "connection-id-b": "node-b"
     },
     "port_min": 8080,
     "port_max": 8099
   }
   ```

   Set `RUNWAKE_MANAGED_ROUTES_FILE` to the file's path as seen by Runwake, then
   start Routebell and restart Runwake. Make the file readable by Runwake and
   restrict writes to trusted operators. Runwake reads the file and records the
   configured connections on startup. Restart Runwake after updating the file or
   those connections' endpoints. Preserve the Routebell state directory with
   the Runwake data directory so both services can verify existing claims.
   Keep each active backend's alias, address and port valid in the Routebell
   configuration. Routebell verifies those stored backends at startup.
5. In **Deploy application**, choose a configured node, check **Publish a stable
   URL**, and enter both the host port from the configured range and the
   application's HTTP container port. The form previews the address. For
   `pilot-web` with the example configuration it is
   `https://rw-pilot-web.apps.example.test`. Open **Stable URL** on the deployment
   after it is ready.

Runwake reserves the hostname before starting the application. Move a routed
app to another configured node where the same host port is free. Routebell
sends new requests an HTTP `503` maintenance response and lets existing requests
and WebSocket connections finish. If Runwake cannot confirm the route has
drained, the move stops before shutting down the source. Once Runwake confirms
drain, it stops the source, verifies the destination is ready and asks Routebell
to switch the same URL to the new node. Routebell must be able to establish a TCP
connection to the new backend within two seconds to activate the route. The
wildcard DNS record continues to point to Routebell throughout the move.

If a deployment shows **Route pending** after a deploy or move, open the
application, check **Route status** and the operation message, and choose
**Retry route**. This verifies the recorded placement and retries route
publication without moving the application or copying data. Check the URL
after retrying. If the move stopped before shutting down the source, preview the
move again after routing is restored. If Runwake can't verify the controller or
the claim, check the socket, Routebell state and node mapping before trying again.

## Use NFS data storage

The [storage controller](../deploy/storage/) must pair the selected connection
with the runtime on that node. Open **Workloads → Deployments → Deploy
application** and select the paired node.

1. In **Storage**, select **Existing NFS** or **New NFS**. Use the **NFS volume**
   picker for an existing ready, unclaimed volume on the selected node. New
   volumes require free capacity. The imported Vaultwarden volume is reserved
   for that service.
2. Set **Container path** to the absolute path where the application writes
   its data. The image can declare at most one `VOLUME`, at that exact path.
3. For **New NFS**, fill in **Volume name** and choose **Hourly**, **Daily**
   or **Off** under **Backup schedule**. The form defaults to **Hourly**. Daily
   backups run at 02:00 UTC. To change the schedule of an existing volume, use
   **Storage & backups**.
4. Choose **Deploy**. Runwake checks the managed mount and binds its data
   directory read-write at the container path. The mount hides any image files
   at that path. Populate the volume separately if the application needs
   initial data.

Only one Runwake deployment can claim an NFS volume at a time. Keep other
applications from writing to it and verify that your application can write
under the [configured storage identity](storage.md). After a host or runtime
restart, open the previously running deployment and choose **Start if stopped**
to verify the volume and start the container. If a storage check fails, inspect
the deployment message and use **Check** or **Repair** in **Storage & backups**
before trying again.

If creation fails, inspect the deployment and storage job before retrying. A
failed deployment can retain its volume claim until you remove the application.
A failed volume registration stays in **Storage & backups**. Repair the volume
there before selecting it again.

## Local volume moves and availability

An optional data mount creates one managed local named volume at the specified
absolute container path. During a move Runwake stops the source and copies that
volume before starting the destination. Both nodes must be able to run
Runwake's pinned volume-copy helper image and pull it from Docker Hub on the
first move unless it is already present. Copies reject sockets, FIFOs, device
nodes, unsupported archive metadata, and volumes exceeding one million entries
or 64 MiB of metadata path names. The source container and volume are
retained after a successful move. Data written elsewhere in the container's
writable layer stays on the source and is not copied. Keep independent backups;
a retained volume is not a backup strategy.

Moves have downtime until the destination is ready and traffic reaches it. For
a managed URL, maintenance begins before the source stops. Runwake can attempt
to restore the source after a failure. If a destination with a data volume may
have started, it may contain new writes. Runwake attempts to stop it and
requires inspection before service is restored.

If an operation is interrupted, refresh the deployment and inspect its message,
current, pending, and retained placements. Check the actual containers, their
restart policies, logs, and volumes on both nodes. Determine which volume has
the authoritative data and ensure only one placement can write before restoring
service. Do not blindly retry or start both copies. A Runwake restart during an
operation records an interruption; it does not automatically resume the move.

Environment values are encrypted in Runwake's data directory and omitted from
deployment responses, but the container runtime can expose them to users with
runtime access. Preserve the Runwake data directory and its encryption key along
with separate application data backups.

## Remove an application

Open the application, choose **More actions → Remove application**, and enter
its name to confirm. Runwake checks the current and retained placements before
stopping and removing verified managed containers. The deployment record is
retained as retired. Local named volumes are preserved for manual cleanup.
For an NFS-backed app, removal releases the claim and preserves the storage
registration, data and backup schedule. If an interrupted move, missing
connection or uncertain container blocks removal, inspect the recorded
placements before removing anything manually.

For a deployment with a stable URL, Runwake suspends and drains the route before
removing the containers and releases the hostname when removal is confirmed.
If retirement pauses while connections are still draining, wait for them to
finish and confirm removal again. For other failures, inspect the status and
recorded placements before resuming.
