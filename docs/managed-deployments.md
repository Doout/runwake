# Managed deployments

Runwake can create a single-container application on a direct Docker or Podman
connection and move it to another node. Both connections must allow **Manage
containers**. This is for new applications created by Runwake; it does not adopt
existing containers or Compose projects. Moves are operator initiated, not
automatic failover.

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
3. Expand **Ports, storage and environment**, enter an available host TCP port
   such as `8080` and container port `80`, then choose **Deploy**. The pilot
   does not need a data volume or environment variables.
4. Open the application to see its status, placement, workload and logs. Check
   the response from the host on port 8080 using an appropriate network path.
5. Choose **Move**, select the second node, and review the preview before
   choosing **Approve move**. After it is ready, check the response on the
   destination and update any DNS or proxy route pointing at the old node.

Published ports bind on the host and may be reachable beyond the local machine.
Restrict access with host and network firewalls. Runwake does not update DNS,
proxies, or Routebell configuration when an application moves. Any Routebell
changes are a separate operation.

## Data and availability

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

Moves have downtime from source stop until the destination is ready and traffic
reaches it. Runwake checks readiness, but this does not guarantee application
correctness or uninterrupted traffic. It can attempt to restore the source after
a failure, but rollback is not guaranteed. In particular, if a destination with
a data volume may have started, it may contain new writes: Runwake attempts to
stop it and requires inspection instead of automatically restarting the source.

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
retained as retired and named volumes are preserved for manual cleanup. An
interrupted move, missing connection, or uncertain or changed container can
block removal; inspect the recorded placements and resolve the situation before
removing anything manually.
