#!/usr/bin/env bash
set -euo pipefail

usage() { echo "Usage: sudo $0 apply|status NAME PORT SSH_TARGET UID" >&2; exit 2; }
[[ ( $# == 5 || $# == 6 ) && $EUID == 0 ]] || usage
action=$1 name=$2 port=$3 target=$4 uid=$5
[[ $name != controller && $name != *-tunnel ]] || usage
imported=false
if [[ $action == repair && $name == vaultwarden && $# == 5 ]]; then
  imported=true
  action=apply
fi
[[ $action == apply || $action == status || ( $action == mount && $# == 6 ) ]] || usage
[[ $name =~ ^[a-z][a-z0-9-]{0,31}$ && $port =~ ^[0-9]+$ && $port -ge 1024 && $port -le 65535 && $uid =~ ^[0-9]+$ && ( $uid -gt 0 || ( $action == status && $uid == 0 ) ) && $target =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$ ]] || usage
registration=${6:-}
if (( $# == 6 )); then
  [[ $registration =~ ^[a-f0-9]{32}$ && $uid -gt 0 && $name != vaultwarden ]] || usage
fi
target="runwake-nfs@${target##*@}"
user=${SUDO_USER:?Run through sudo so the SSH user keys and known hosts are used}
home=$(getent passwd "$user" | cut -d: -f6)
[[ -n $home && -d $home/.ssh ]] || { echo 'SSH user home not found' >&2; exit 1; }
base=/data/runwake-storage/$name
config=/etc/runwake-storage/$name
unit=runwake-storage-$name-tunnel.service
container=runwake-storage-$name
network=runwake-storage-$name-net
service=runwake-storage-$name.service
write_export_config() {
cat <<CONF
NFS_CORE_PARAM { Protocols = 4; NFS_Port = 2049; Enable_NLM = false; Enable_RQUOTA = false; }
NFSv4 { RecoveryBackend = fs; }
EXPORT {
  Export_Id = 1;
  Path = /export;
  Pseudo = /$name;
  Access_Type = RW;
  Squash = All_Squash;
  Anonymous_uid = $uid;
  Anonymous_gid = $uid;
  SecType = sys;
  Protocols = 4;
  Transports = TCP;
  FSAL { Name = VFS; }
}
LOG { Default_Log_Level = WARN; }
CONF
}
if [[ $action == status && -z $registration ]]; then
  if [[ $(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null) != true ]] || ! systemctl is-active --quiet "$unit"; then echo "Storage is not running" >&2; exit 1; fi
  docker ps -a --filter "name=^/$container$" --format '{{.Names}} {{.Status}} {{.Ports}}'
  systemctl --no-pager --full status "$unit"
  exit
fi
key=$home/.ssh/runwake-storage/$name
if [[ -n $registration ]]; then
  key=$home/.ssh/runwake-storage/port-$port
fi
[[ -f $key && ! -L $key && $(stat -c '%U:%a' "$key") == "$user:600" ]] || { echo 'Dedicated SSH key missing or permissions invalid' >&2; exit 1; }
mountpoint -q /data || { echo '/data is not mounted; refusing to create storage on root filesystem' >&2; exit 1; }
# Lock the root-owned storage boundary before trusting a path under /data.
# Verify the directory by open descriptor after setting append-only, closing the
# replacement race against other users of the world-writable /data parent.
if [[ $action == apply ]]; then
python3 - <<'PYBOUNDARY'
import array, fcntl, os, stat
parent = os.open('/data', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    try:
        os.mkdir('runwake-storage', 0o700, dir_fd=parent)
    except FileExistsError:
        pass
    fd = os.open('runwake-storage', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        st = os.fstat(fd)
        if st.st_uid != 0 or stat.S_IMODE(st.st_mode) != 0o700:
            raise RuntimeError('Unexpected storage root ownership or mode')
        flags = array.array('L', [0])
        fcntl.ioctl(fd, 0x80086601, flags, True)
        flags[0] |= 0x20
        fcntl.ioctl(fd, 0x40086602, flags, True)
        current = os.stat('runwake-storage', dir_fd=parent, follow_symlinks=False)
        if (st.st_dev, st.st_ino) != (current.st_dev, current.st_ino):
            raise RuntimeError('Storage root was replaced')
    finally:
        os.close(fd)
finally:
    os.close(parent)
PYBOUNDARY
else
  [[ ! -L /data/runwake-storage && $(stat -c '%u:%g:%a' /data/runwake-storage) == 0:0:700 ]] || exit 1
fi
export_unit() {
cat <<UNIT
[Unit]
Description=Runwake storage export for $name
Requires=docker.service
PartOf=docker.service
After=docker.service
RequiresMountsFor=/data
[Service]
ExecStartPre=/usr/bin/mountpoint -q /data
ExecStart=/usr/bin/docker start -a $container
ExecStop=/usr/bin/docker stop $container
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
}
tunnel_unit() {
cat <<UNIT
[Unit]
Description=Runwake storage tunnel for $name
After=network-online.target $service
Wants=network-online.target
Requires=$service
PartOf=$service
[Service]
User=$user
Environment=HOME=$home
ExecStart=/usr/bin/ssh -N -i $key -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -R 127.0.0.1:$port:127.0.0.1:$port $target
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
}
fail() { echo "$1" >&2; exit 1; }
check_or_install_unit() {
  local file=/etc/systemd/system/$1
  if [[ $imported == true || ( -n $registration && ( -e $file || -L $file ) ) ]]; then
    [[ -f $file && ! -L $file && $(stat -c '%u:%g:%a' "$file") == 0:0:644 ]] || fail 'Unsafe systemd unit'
    cmp -s "$file" <("$2") || fail 'Unexpected systemd unit'
  else
    [[ $action == apply && ! -L $file ]] || fail 'Missing or unsafe systemd unit'
    "$2" > "$file"
    chmod 644 "$file"
  fi
}
image=runwake-storage-ganesha:bookworm
labels=()
restore_export=false
children=(attachments sends)
if [[ -n $registration ]]; then
  image=runwake-storage-ganesha:managed-$registration
  children=(data)
  labels=(--label "runwake.registration=$registration")
  [[ ! -L /etc/runwake-storage ]] || fail 'Unexpected config root'
  if [[ -e /etc/runwake-storage ]]; then
    [[ $(stat -c '%u:%g:%a' /etc/runwake-storage) == 0:0:700 ]] || fail 'Unsafe configuration root'
  fi
  exec 9>/run/runwake-storage-provision.lock
  flock -n 9
  if [[ ! -e $base && ! -L $base ]]; then
    [[ $action == apply ]] || fail 'Missing registration'
    for path in "$config" "/etc/systemd/system/$service" "/etc/systemd/system/$unit"; do
      [[ ! -e $path && ! -L $path ]] || fail 'Path collision'
    done
    docker info >/dev/null
    if docker container inspect "$container" >/dev/null 2>&1 || docker network inspect "$network" >/dev/null 2>&1; then
      fail 'Docker resource collision'
    fi
    mkdir -m 700 "$base"
    (umask 077; printf '%s %s %s\n' "$registration" "$port" "$uid" > "$base/.registration")
  fi
  [[ ! -L $base && -d $base && $(stat -c '%u:%g:%a' "$base") == 0:0:700 &&
     ! -L $base/.registration && -f $base/.registration && $(stat -c '%u:%g:%a' "$base/.registration") == 0:0:600 ]] || fail 'Unsafe registration'
  printf '%s %s %s\n' "$registration" "$port" "$uid" | cmp -s - "$base/.registration" || fail 'Registration mismatch'
  for path in "$config" "$base/live" "$base/live/data" "$base/live/.runwake-volume" "$config/Dockerfile" "$config/ganesha.conf"; do
    [[ ! -L $path ]] || fail 'Unexpected symlink'
  done
  # Deployment may restore services only for the original registered data.
  # Never fall through to initial provisioning on a missing registration or data path.
  if [[ $action == mount ]]; then
    [[ -d $base/live && $(stat -c '%u:%g:%a' "$base/live") == 0:0:755 &&
       -d $base/live/data && $(stat -c '%u:%g:%a' "$base/live/data") == "$uid:$uid:700" &&
       -f $base/live/.runwake-volume && $(cat "$base/live/.runwake-volume") == "$name" ]] || fail 'Missing or unsafe volume data'
    restore_export=true
    action=apply
  fi
  if docker network inspect "$network" >/dev/null 2>&1; then
    [[ $(docker network inspect -f '{{index .Labels "runwake.registration"}}' "$network") == "$registration" &&
       $(docker network inspect -f '{{index .Options "com.docker.network.bridge.enable_icc"}}' "$network") == false ]] || fail 'Foreign network'
  fi
fi
[[ ! -L $base && ! -L $base/live && ! -L $config ]] || { echo 'Unexpected symlink' >&2; exit 1; }
if docker inspect "$container" >/dev/null 2>&1; then
  if [[ -n $registration ]]; then
    [[ $(docker inspect -f '{{index .Config.Labels "runwake.registration"}}' "$container") == "$registration" &&
       -d $base/live/data && $(stat -c '%u:%g:%a' "$base/live/data") == "$uid:$uid:700" ]] || fail 'Registration or ownership drift'
  fi
  [[ $(docker inspect -f '{{index .Config.Labels "runwake.storage"}}' "$container") == "$name" ]] || { echo 'Foreign container collision' >&2; exit 1; }
  [[ $(docker inspect -f '{{(index (index .HostConfig.PortBindings "2049/tcp") 0).HostIp}}:{{(index (index .HostConfig.PortBindings "2049/tcp") 0).HostPort}}' "$container") == "127.0.0.1:$port" ]] || { echo 'Port drift' >&2; exit 1; }
  [[ $(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/export"}}{{.Source}}{{end}}{{end}}' "$container") == "$base/live" ]] || { echo 'Export path drift' >&2; exit 1; }
  [[ $(docker inspect -f '{{range .NetworkSettings.Networks}}{{.NetworkID}}{{end}}' "$container") == "$(docker network inspect -f '{{.Id}}' "$network")" ]] || { echo 'Network drift' >&2; exit 1; }
  [[ ! -L $base/live/.runwake-volume && -f $base/live/.runwake-volume && $(cat "$base/live/.runwake-volume") == "$name" ]] || { echo 'Marker drift' >&2; exit 1; }
  [[ -n $registration || -d $base/live/attachments && -d $base/live/sends && ! -L $base/live/attachments && ! -L $base/live/sends ]] || { echo 'Directory drift' >&2; exit 1; }
  cmp -s "$config/ganesha.conf" <(write_export_config) || { echo "Export configuration drift" >&2; exit 1; }
  [[ $(docker network inspect -f '{{index .Options "com.docker.network.bridge.enable_icc"}}' "$network") == false ]] || { echo "Network isolation drift" >&2; exit 1; }
  if [[ -z $registration && $imported == false ]]; then
    grep -Fxq -- "ExecStart=/usr/bin/ssh -N -i $key -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -R 127.0.0.1:$port:127.0.0.1:$port $target" "/etc/systemd/system/$unit" || { echo 'Tunnel configuration drift' >&2; exit 1; }
  else
    check_or_install_unit "$service" export_unit
    check_or_install_unit "$unit" tunnel_unit
  fi
  if [[ $action == apply ]]; then
    systemctl enable --now "$service" "$unit"
  fi
  [[ $(docker inspect -f '{{.State.Running}}' "$container") == true ]] || fail 'Container is stopped'
  if ! systemctl is-active --quiet "$service" || ! systemctl is-active --quiet "$unit"; then echo 'Storage is not running' >&2; exit 1; fi
  echo "Storage $name already provisioned"
  exit 0
fi
[[ $action == apply && $imported == false ]] || fail 'Missing export'
check_or_install_unit "$service" export_unit
check_or_install_unit "$unit" tunnel_unit
install -d -m 700 -o root -g root /etc/runwake-storage "$base" "$config"
if [[ $restore_export == false ]]; then
  install -d -m 755 -o root -g root "$base/live"
  for child in "${children[@]}" .runwake-volume; do
    [[ ! -L $base/live/$child ]] || { echo "Unexpected symlink: $child" >&2; exit 1; }
  done
  for child in "${children[@]}"; do
    install -d -m 700 -o "$uid" -g "$uid" "$base/live/$child"
  done
  if [[ -e $base/live/.runwake-volume ]]; then
    [[ $(cat "$base/live/.runwake-volume") == "$name" ]] || { echo 'Volume marker mismatch' >&2; exit 1; }
  else
    printf '%s\n' "$name" > "$base/live/.runwake-volume"
    chown root:root "$base/live/.runwake-volume"
    chmod 644 "$base/live/.runwake-volume"
  fi
  chown root:root "$base/live/.runwake-volume"
  chmod 644 "$base/live/.runwake-volume"
fi
cat > "$config/Dockerfile" <<'DOCKER'
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends nfs-ganesha nfs-ganesha-vfs && mkdir -p /var/run/ganesha && rm -rf /var/lib/apt/lists/*
ENTRYPOINT ["/usr/bin/ganesha.nfsd", "-F", "-L", "STDERR", "-f", "/etc/ganesha/ganesha.conf"]
DOCKER
write_export_config > "$config/ganesha.conf"
docker build -t "$image" - < "$config/Dockerfile"
if ! docker network inspect "$network" >/dev/null 2>&1; then
  docker network create "${labels[@]}" --opt com.docker.network.bridge.enable_icc=false --label runwake.storage="$name" "$network" >/dev/null
else
  [[ $(docker network inspect -f '{{index .Labels "runwake.storage"}}' "$network") == "$name" ]] || { echo 'Network collision' >&2; exit 1; }
fi
docker create "${labels[@]}" --name "$container" --network "$network" --restart no --cap-add DAC_READ_SEARCH --security-opt no-new-privileges -p "127.0.0.1:$port:2049/tcp" --label runwake.storage="$name" --mount "type=bind,src=$base/live,dst=/export" --mount "type=bind,src=$config/ganesha.conf,dst=/etc/ganesha/ganesha.conf,readonly" "$image" >/dev/null
systemctl daemon-reload
systemctl enable --now "$service"
systemctl enable --now "$unit"
systemctl is-active --quiet "$unit" || { journalctl -u "$unit" -n 20 --no-pager; exit 1; }
docker ps --filter "name=^/$container$" --format '{{.Names}} {{.Status}} {{.Ports}}'
