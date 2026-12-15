#!/usr/bin/env bash
set -euo pipefail

fail() {
    printf 'runwake storage: %s\n' "$*" >&2
    exit 1
}

if [[ $# != 3 ]]; then
    fail 'usage: client.sh apply|status NAME PORT'
fi

action=$1
name=$2
port=$3
[[ $action == apply || $action == status ]] || fail 'action must be apply or status'
[[ $name =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || fail 'invalid storage name'
if [[ ! $port =~ ^[1-9][0-9]{0,4}$ ]] || (( port > 65535 )); then
    fail 'invalid port'
fi

mount_path=/mnt/runwake/$name
source=127.0.0.1:/$name

require_expected_mount() {
    local actual_source fstype options option
    read -r actual_source fstype options < <(
        findmnt --kernel --mountpoint "$mount_path" -n -o SOURCE,FSTYPE,OPTIONS
    ) || fail "$mount_path is not mounted"
    [[ $actual_source == "$source" && $fstype == nfs4 ]] ||
        fail "unexpected source or filesystem at $mount_path"
    for option in "port=$port" hard nodev nosuid noexec; do
        [[ ,$options, == *",$option,"* ]] || fail "mount at $mount_path is missing $option"
    done
}

status() {
    require_expected_mount
    local marker=$mount_path/.runwake-volume
    if [[ ! -f $marker || -L $marker ]] || ! printf '%s\n' "$name" | cmp -s - "$marker"; then
        fail "invalid volume marker at $mount_path"
    fi
    printf '%s is mounted from %s through TCP port %s\n' "$mount_path" "$source" "$port"
}

if [[ $action == status ]]; then
    status
    exit
fi

(( EUID == 0 )) || fail 'apply must run as root'

if findmnt --kernel --mountpoint "$mount_path" -n >/dev/null; then
    require_expected_mount
else
    [[ ! -L /mnt/runwake && ! -L $mount_path ]] || fail 'mount path contains a symbolic link'
    install -d -m 0755 /mnt/runwake
    [[ -d $mount_path ]] || mkdir -m 0000 "$mount_path"
    [[ $(stat -c '%u:%a' "$mount_path") == 0:0 ]] ||
        fail "unmounted directory $mount_path must be root-owned and inaccessible"
    [[ -z $(find "$mount_path" -mindepth 1 -maxdepth 1 -print -quit) ]] ||
        fail "unmounted directory $mount_path is not empty"
fi

if ! command -v mount.nfs >/dev/null; then
    rpcbind_was_installed=$(dpkg-query -W -f='${db:Status-Abbrev}' rpcbind 2>/dev/null || true)
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y nfs-common
    if [[ $rpcbind_was_installed != ii* ]]; then
        systemctl disable --now rpcbind.socket rpcbind.service
    fi
fi

mount_unit=$(systemd-escape --path --suffix=mount "$mount_path")
timer_unit=runwake-storage-$name.timer

write_unit() {
    local unit=$1 temporary_unit
    temporary_unit=$(mktemp "/etc/systemd/system/.$unit.XXXXXX")
    cat > "$temporary_unit"
    chmod 0644 "$temporary_unit"
    if cmp -s "$temporary_unit" "/etc/systemd/system/$unit"; then
        rm -f "$temporary_unit"
    else
        mv -f "$temporary_unit" "/etc/systemd/system/$unit"
    fi
}

write_unit "$mount_unit" <<EOF
[Unit]
Description=Runwake NFS volume $name
Wants=network-online.target
After=network-online.target

[Mount]
What=$source
Where=$mount_path
Type=nfs4
Options=vers=4,proto=tcp,port=$port,hard,nodev,nosuid,noexec
TimeoutSec=20
EOF

write_unit "$timer_unit" <<EOF
[Unit]
Description=Retry mounting Runwake NFS volume $name

[Timer]
OnBootSec=30s
OnCalendar=minutely
AccuracySec=5s
Unit=$mount_unit

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now "$timer_unit"
systemctl start "$mount_unit"
status
