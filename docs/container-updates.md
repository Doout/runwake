# Docker image checks and container updates

## Check images in Workloads

In **Workloads**, filter to one Direct Docker connection and choose **Check images** from **More options**. This on-demand, read-only check compares running containers that match the current filters, including those in collapsed groups, with their configured tags on public Docker Hub or GitHub Container Registry (GHCR). Runwake checks official `lscr.io/linuxserver/<image>` aliases through `ghcr.io/linuxserver/<image>`.

The check follows the configured tag, including `latest`. For stable numeric tags such as `2`, `2.5`, or `v2.5.1`, Runwake also looks for newer published tags with the same `v` prefix convention. It compares the version components both tags share. For example, `v2` can show `v2 → v3.1.0` because the major version increased. Tags whose first number has four or more digits, such as `20260805`, are compared only with tags whose first number has the same number of digits. If the registry listing is incomplete, Runwake can still show the configured tag result and any newer tag it found.

Workload rows show these image states.

- **Not checked** means the row has no registry result yet.
- **Tag current** means the configured registry tag matches the running image.
- **New build** means the configured registry tag points to a different image for the running container's platform.
- **Check unavailable** means Runwake couldn't verify the configured tag, for example on a private registry.
- **Local tag differs** means discovery found that the tag pointed to a different image on the Docker host. This can appear alongside a registry result.

The results summary counts checked images, including how many have updates or could not be verified. Each Docker group counts a running container with a new build or newer published tag once. When updates are available, select **Updates available** in the inventory toolbar to see those containers. Select it again to restore the list with your other filters still applied. You can also search for a specific tag.

### Hourly image checks

In **Workloads → Automation**, choose a Direct Docker connection and select **Turn on** beside **Hourly image checks**. Checks are off by default and work in both Docker access modes. The panel shows the schedule status and the last and next check times when available. Select **Turn off** to stop the schedule.

Runwake checks running containers on that connection every hour while the server is running, even with **Workloads** closed. Scheduled checks use the same public registry coverage as manual checks and cover the whole connection regardless of the workload filters. Runwake saves the latest scheduled results in its data directory and shows them in workload rows and the **Updates available** filter. A more recent manual result takes precedence for the same running image.

To opt in at server startup, set `RUNWAKE_ENABLE_IMAGE_CHECKS` to the exact ID of an existing Direct Docker connection. The standard Docker Compose configuration passes this variable through from the invoking environment. This initializes the schedule only when the connection has no saved setting. A saved setting, including **Turn off**, takes precedence. An ID that doesn't identify a Direct Docker connection logs a warning and startup continues. You can remove the variable after the first startup. Keep the Runwake data directory across restarts to retain the schedule and latest results.

Hourly checks report available updates for all running containers on the connection. Automatic replacement requires separate enrollment for each container.

## Update a container in Workloads

On a Direct Docker connection that allows container changes, choose **Update** on an eligible running container. Review the current and target image in the confirmation dialog, then choose **Update container**. Docker replaces the running container, so expect a brief interruption.

- **Use new build of current tag** pulls the verified build for the configured tag from the registry.
- **Use build on Docker host** uses the image already tagged on the connected Docker host when a registry build of the current tag is unavailable as an update option.
- **Use newer published tag** uses the newer tag identified by the image check once Runwake verifies an image for the container's platform.

Runwake verifies the selected image and its platform on the Docker host before stopping the original container. If the container or selected image has changed since the check, refresh **Workloads**, check images again, and review the new target.

The replacement retains the container name, configuration, volumes, bind mounts, port bindings, network attachments and aliases, and Compose labels. If the replacement fails to start or pass its health check, Runwake attempts to remove it and restore and restart the original. Application writes to mounted data can survive rollback.

The update requires a supported Linux container with a verifiable image platform. Use the owning deployment for orchestrator-managed containers, containers that remove themselves on exit, and containers that share namespaces, links, or volumes through `volumes_from`, including where other containers depend on those connections.

For externally managed Compose services, choosing a newer tag changes the running container. Update the image tag in the owning Compose file to keep that version on future deployments.

## Enable Runwake auto-updates

In **Workloads → Automation**, choose a connection, select **Eligible**, and choose **Enroll…** beside a container. For a batch, select up to 12 containers on one Direct Docker connection in **Inventory** and open **Manage auto-updates…** from the selected count. For one container, use the same action in the row’s runtime actions menu. Review the listed containers and choose **Enable auto-updates**. Turn on **Hourly image checks** for that connection to let Runwake apply updates.

On a connection with **Manage containers** enabled, Runwake processes enrolled containers one at a time after a scheduled check finds a verified new registry build of the configured tag. For example, an enrolled `app:2.5` can receive a new build of `2.5`. Choose a newer published tag or a build already on the Docker host through the manual **Update** action. Automatic replacement uses the same configuration preservation and rollback behavior as a manual update and can briefly interrupt service.

Eligible containers must be running on a verifiable Linux platform and use a mutable Docker Hub or GHCR tag or a supported LinuxServer alias. Runwake also applies the manual replacement restrictions and excludes its own container, recognized Watchtower workers, and containers explicitly enabled for Watchtower. If Runwake detects another active Watchtower worker on the host, the container must have `com.centurylinklabs.watchtower.enable: "false"` to qualify. Runwake's scoped Watchtower template uses explicit enrollment labels, so it can update separate containers without that extra label.

The **Enrolled** list in **Automation** shows saved enrollments, their tracked images, and the latest check when available. Turning off hourly checks or setting the connection to **View only** pauses saved enrollments. To opt out, open **Manage auto-updates…** and choose **Turn off auto-updates** for the listed enrolled containers. An update already underway can finish or roll back before you can change its enrollment.

Runwake carries enrollment forward when its replacement keeps the same image reference. Switching to a newer tag in the manual **Update** dialog ends enrollment. Enroll the replacement to follow its new tag. If another tool replaces the container, use **Manage…** in **Automation → Enrolled** to remove the old enrollment, then enroll the replacement if you want it updated automatically.

### Schedule automatic replacements

In **Workloads → Automation**, choose a Direct Docker connection with **Manage containers** access. Under **Maintenance window**, select **Set window**, choose the daily start and end times and an IANA time zone such as `America/Toronto`, then select **Save window**. An end time earlier than the start time falls on the next day. The start is inclusive and the end is exclusive. To remove the restriction, select **Edit window → Use anytime**. **Anytime** is the default.

Hourly image checks stay on their usual schedule when enabled. Runwake also checks enrolled containers when the window opens, so a short window can allow updates between hourly checks. Automatic replacements can start only during the window. A replacement or rollback already underway can finish after the window closes. Manual updates can run at any time.

### Review update history

Open **Workloads → Update history** to see manual and automatic replacement attempts, grouped by local day with the newest first. Use the **Trigger** picker to show **Manual**, **Automatic**, or **All triggers**. Combine it with a Docker connection and **Failures only** to narrow the list to failed, rolled-back, incomplete, and interrupted attempts. Each row shows the workload, local start time, image change, and outcome. Open **Details** for full digests and any changed image references. **View logs** opens a bounded window around the attempt when the recorded container and its logs are still available. Returning from logs restores the history filters.

Runwake keeps the latest 1,000 attempts across all connections in its data directory. **All connections** includes past attempts for removed or repointed connections. Manual attempts appear from the version that introduced manual update recording. Image checks without a replacement attempt and external Watchtower activity are outside this history.

## External Watchtower worker

Watchtower runs on the Docker host with its own schedule and container labels. Manage its enrollment through the owning Compose project.

### Configure a host

Install one worker on each Docker host where you want automatic updates. The worker follows each enrolled container's configured tag, pulls a new image when the digest changes, and replaces containers one at a time. It uses the host's Docker socket and continues on its own schedule while Runwake is offline. The standard Runwake installation starts zero workers.

From the Runwake checkout on the Docker host, choose a unique host identifier and generate its schedule. For example, `lab-west` produces the scope `runwake-lab-west`.

```sh
scripts/configure-updates.sh lab-west > updates.env
docker compose --env-file updates.env -f deploy/compose.updates.yaml --profile updates config
docker compose --env-file updates.env -f deploy/compose.updates.yaml --profile updates up -d
```

Use a scope dedicated to this worker. Watchtower removes other Watchtower instances in its scope at startup. On rootless Docker, set `RUNWAKE_DOCKER_SOCKET` to the host's Unix socket path before running Compose. Access to this socket gives the worker administrative control of the host daemon. Private registries require pull credentials in the worker. Mount a read-only, pull-only Docker config as `/config.json` if needed. [Upstream registry authentication](https://watchtower.nickfedor.com/v1.24.1/configuration/registry-and-authentication/)

The default is one check every 24 hours, with a repeatable UTC offset derived from the host identifier. To check every six hours with checks spread across the first 30 minutes of each interval, run `scripts/configure-updates.sh lab-west 6 30 > updates.env` and reapply the worker. Supported intervals are 1, 2, 3, 4, 6, 8, 12 and 24 hours. Set the jitter window to zero to align checks to the beginning of the interval. The generated env file records the exact six-field UTC cron schedule.

### Enroll a container

Add both labels to the service in its owning Compose project, then apply that project's normal deployment. Docker stores labels when it creates a container. Use the same image tag you want the worker to follow.

```yaml
services:
  app:
    image: your-registry.example/team/app:stable
    labels:
      com.centurylinklabs.watchtower.enable: "true"
      com.centurylinklabs.watchtower.scope: runwake-lab-west
```

The worker checks running containers with the exact enable value and matching scope. A container labeled `com.centurylinklabs.watchtower.monitor-only: "true"` can be checked without applying updates. A digest-pinned image already identifies immutable content. Named volumes and bind mounts persist across replacement, and old images remain available for manual rollback. Watchtower leaves existing anonymous volumes on disk and gives the replacement fresh anonymous volumes. Before enrolling a stateful service, inspect its mounts with `docker inspect --format '{{json .Mounts}}' CONTAINER`. Adopt any anonymous volume that holds data by declaring its generated `Name` as an external volume and mounting it at its existing `Destination`. Apply the owning project and verify the data before adding the update labels.

```yaml
services:
  app:
    volumes:
      - app-data:/data
volumes:
  app-data:
    external: true
    name: REPLACE_WITH_EXISTING_VOLUME_NAME
```

Test application-level data migrations separately. Services sharing another container's network namespace can lose connectivity when the owning container is replaced. Update those services together through their owning project.

### Inspect, pause or remove

Open **Connections → Watchtower updates** in Runwake to inspect the discovered worker and enrollment labels. On a connection that permits container changes, you can stop or start the worker. Setting a connection to read-only limits Runwake's controls. To suspend scheduled updates, stop the worker itself.

```sh
docker compose --env-file updates.env -f deploy/compose.updates.yaml --profile updates logs --tail 100
docker compose --env-file updates.env -f deploy/compose.updates.yaml --profile updates stop
docker compose --env-file updates.env -f deploy/compose.updates.yaml --profile updates start
```

To withdraw one application, remove its enable label and reapply its project. To remove the worker, run the same Compose command with `down`. To roll back an application, first suspend its updates, then deploy its previous known-good digest from its owning project.

### Verify the worker

Run `scripts/test-update-worker.sh` to check the default profile, required scope and staggered schedule. Run `scripts/test-update-worker.sh --dind` against a Docker development context to check a real registry tag change in a disposable nested Docker Engine. This test starts a privileged fixture, creates its own registry and removes the fixture and its anonymous volumes on exit.

The template pins the multi-platform image for Watchtower 1.24.1. This release negotiates the Docker API version with the daemon. Version 1.24.2 introduced recreation of excluded containers that join an updated container's network namespace. Repeat the isolation test before changing the pin. [Watchtower release](https://github.com/nicholas-fedor/watchtower/releases/tag/v1.24.1) · [Upstream network behavior change](https://github.com/nicholas-fedor/watchtower/pull/3991)
