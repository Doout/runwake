#!/bin/sh
set -eu
repo=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
config=$repo/scripts/configure-updates.sh
compose=$repo/deploy/compose.updates.yaml
work=$(mktemp -d)
fixture=
cleanup() {
  if [ -n "$fixture" ]; then docker rm -fv "$fixture" >/dev/null; fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
assert_rejected() { if "$@" >/dev/null 2>&1; then echo "Unexpected success: $*" >&2; exit 1; fi; }
assert_rejected "$config" ''
assert_rejected "$config" 'bad/name'
assert_rejected "$config" host 5
assert_rejected "$config" host 6 361
assert_rejected "$config" host 6 08
"$config" fixture > "$work/env"
"$config" fixture > "$work/repeat"
cmp "$work/env" "$work/repeat"
"$config" fixture 6 0 | grep -Fq "RUNWAKE_UPDATE_SCHEDULE='0 0 0,6,12,18 * * *'"
assert_rejected env RUNWAKE_UPDATE_HOST= RUNWAKE_UPDATE_SCHEDULE= docker compose -f "$compose" --profile updates config
test -z "$(docker compose --env-file "$work/env" -f "$compose" config --services)"
docker compose --env-file "$work/env" -f "$compose" --profile updates config > "$work/compose.yaml"
echo 'Worker profile, required scope and scheduling checks passed.'
case "${1-}" in '') exit 0;; --dind) ;; *) echo "Usage: $0 [--dind]" >&2; exit 1;; esac

# The outer daemon starts one disposable fixture with no socket mount or published port.
# All registry operations, workload changes, and Watchtower calls run inside it.
fixture=$(docker run -d --privileged -e DOCKER_MIN_API_VERSION=1.44 docker:29-dind dockerd --host=unix:///var/run/docker.sock)
docker cp "$work/compose.yaml" "$fixture:/tmp/worker.yaml"
docker exec -i "$fixture" sh -eu <<'INNER'
for i in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 1; done
docker version --format 'Fixture Docker {{.Server.Version}}, API {{.Server.APIVersion}}, minimum {{.Server.MinAPIVersion}}'
docker run -d --name registry -p 127.0.0.1:5000:5000 registry:2 >/dev/null
for i in $(seq 1 30); do wget -qO- http://127.0.0.1:5000/v2/ >/dev/null && break; sleep 1; done
wget -qO- http://127.0.0.1:5000/v2/ >/dev/null
ref=localhost:5000/fixture/workload:stable
docker pull busybox:1.37 >/dev/null
docker tag busybox:1.37 "$ref"
docker push "$ref" >/dev/null
scope=com.centurylinklabs.watchtower.scope
enabled=com.centurylinklabs.watchtower.enable
docker volume create fixture-data >/dev/null
# Adopt an existing anonymous volume by name before enrollment.
docker create --name seed -v /scratch busybox:1.37 true >/dev/null
adopted=$(docker inspect -f '{{(index .Mounts 0).Name}}' seed)
docker rm seed >/dev/null
docker run -d --name enrolled --label "$scope=runwake-fixture" --label "$enabled=true" -v fixture-data:/data -v "$adopted:/scratch" "$ref" sh -c 'trap "exit 0" TERM; while :; do sleep 1; done' >/dev/null
docker exec enrolled sh -c 'echo kept > /data/check; echo anonymous > /scratch/check'
docker run -d --name unlabeled "$ref" sleep 1d >/dev/null
docker run -d --name scope-only --label "$scope=runwake-fixture" "$ref" sleep 1d >/dev/null
docker run -d --name nonliteral --label "$scope=runwake-fixture" --label "$enabled=1" "$ref" sleep 1d >/dev/null
docker run -d --name wrong-scope --label "$scope=other" --label "$enabled=true" "$ref" sleep 1d >/dev/null
docker run -d --name disabled --label "$scope=runwake-fixture" --label "$enabled=false" "$ref" sleep 1d >/dev/null
docker run -d --name monitor --label "$scope=runwake-fixture" --label "$enabled=true" --label com.centurylinklabs.watchtower.monitor-only=true "$ref" sleep 1d >/dev/null
docker run -d --name joined --network container:enrolled "$ref" sleep 1d >/dev/null
baseline=$(docker inspect -f '{{.Id}} {{.Image}} {{.State.StartedAt}}' unlabeled scope-only nonliteral wrong-scope disabled monitor joined)
before_image=$(docker inspect -f '{{.Image}}' enrolled)
original=$(docker inspect -f '{{.Id}}' enrolled)
# Publish a new digest under the enrolled tag without changing any running container.
docker commit --change 'LABEL fixture.revision=two' unlabeled "$ref" >/dev/null
docker push "$ref" >/dev/null
updated=$(docker image inspect -f '{{.Id}}' "$ref")
docker tag busybox:1.37 "$ref"
docker image rm "$updated" >/dev/null
# Exercise the normal long-running Compose entry point on a short fixture-only schedule.
cat >/tmp/test-schedule.yaml <<'SCHEDULE'
services:
  update-worker:
    environment:
      WATCHTOWER_SCHEDULE: "*/5 * * * * *"
SCHEDULE
worker() { docker compose -f /tmp/worker.yaml -f /tmp/test-schedule.yaml --profile updates "$@"; }
worker up -d </dev/null
for i in $(seq 1 60); do
  if [ "$(docker inspect -f '{{.Image}} {{.State.Running}}' enrolled 2>/dev/null || true)" = "$updated true" ]; then break; fi
  sleep 1
done
worker logs --tail 30
worker stop
test "$(docker inspect -f '{{.Image}}' enrolled)" = "$updated"
test "$(docker inspect -f '{{.Id}}' enrolled)" != "$original"
test "$(docker exec enrolled cat /data/check)" = kept
test "$(docker exec enrolled cat /scratch/check)" = anonymous
test "$(docker inspect -f '{{.Id}} {{.Image}} {{.State.StartedAt}}' unlabeled scope-only nonliteral wrong-scope disabled monitor joined)" = "$baseline"
printf 'Enrolled image %s -> %s\n' "$before_image" "$updated"
echo 'Named and adopted volumes survived. Seven excluded containers retained their IDs, images and start times.'
INNER
