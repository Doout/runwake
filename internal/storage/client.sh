#!/usr/bin/env bash
set -euo pipefail

fail() {
    printf 'runwake storage: %s\n' "$*" >&2
    exit 1
}

if [[ $# != 3 && $# != 5 ]]; then
    fail 'usage: client.sh apply|status NAME PORT'
fi

action=$1
name=$2
port=$3
imported=false
if [[ $action == repair && $name == vaultwarden && $# == 3 ]]; then
    imported=true
    action=apply
fi
[[ $action == apply || $action == status || ( $action == mount && $# == 5 ) ]] || fail 'action must be apply or status'
[[ $name =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || fail 'invalid storage name'
if [[ ! $port =~ ^[1-9][0-9]{0,4}$ ]] || (( port > 65535 )); then
    fail 'invalid port'
fi

mount_path=/mnt/runwake/$name
source=127.0.0.1:/$name

registration=${4:-}
uid=${5:-}
mount_unit=$(systemd-escape --path --suffix=mount "$mount_path")
timer_unit=runwake-storage-$name.timer
if [[ $imported == true ]]; then
    [[ ! -L /mnt/runwake && ! -L $mount_path && -d $mount_path ]] || fail 'invalid imported mount point'
fi
if (( $# == 5 )); then
    [[ $registration =~ ^[a-f0-9]{32}$ && $uid =~ ^[1-9][0-9]{0,9}$ && $name != vaultwarden && $EUID == 0 ]] ||
        fail 'invalid registration'
    exec 9>/run/runwake-storage-provision.lock
    flock -n 9
    for path in /mnt /mnt/runwake /etc/runwake-storage; do
        [[ ! -L $path ]] || fail 'unexpected symlink'
        if [[ -e $path ]]; then
            [[ -d $path && $(stat -c '%u:%g' "$path") == 0:0 ]] || fail 'unsafe directory owner'
            (( (8#$(stat -c '%a' "$path") & 022) == 0 )) || fail 'unsafe parent directory'
        fi
    done
    [[ ! -L $mount_path ]] || fail 'unexpected symlink'
    receipt=/etc/runwake-storage/$name.mount-id
    if [[ ! -e $receipt && ! -L $receipt ]]; then
        [[ $action == apply ]] || fail 'missing registration'
        for path in "$mount_path" "/etc/systemd/system/$mount_unit" "/etc/systemd/system/$timer_unit"; do
            [[ ! -e $path && ! -L $path ]] || fail 'path collision'
        done
        [[ -d /etc/runwake-storage ]] || mkdir -m 700 /etc/runwake-storage
        (umask 077; printf '%s %s %s\n' "$registration" "$port" "$uid" > "$receipt")
    fi
    [[ -f $receipt && ! -L $receipt && $(stat -c '%u:%g:%a' "$receipt") == 0:0:600 ]] || fail 'unsafe registration'
    printf '%s %s %s\n' "$registration" "$port" "$uid" | cmp -s - "$receipt" || fail 'registration mismatch'
fi

require_expected_mount() {
    local actual_source fstype options option
    read -r actual_source fstype options < <(
        findmnt --kernel --mountpoint "$mount_path" -n -o SOURCE,FSTYPE,OPTIONS
    ) || fail "$mount_path is not mounted"
    [[ $actual_source == "$source" && $fstype == nfs4 ]] ||
        fail "unexpected source or filesystem at $mount_path"
    if [[ -n $registration && ,$options, != *,rw,* ]]; then
        fail "managed mount at $mount_path must be writable"
    fi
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
    if [[ -n $registration ]]; then
        [[ -d $mount_path/data && ! -L $mount_path/data && $(stat -c '%u:%g:%a' "$mount_path/data") == "$uid:$uid:700" ]] ||
            fail 'invalid data directory'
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

write_unit() {
    local unit=$1 temporary_unit
    temporary_unit=$(mktemp "/etc/systemd/system/.$unit.XXXXXX")
    cat > "$temporary_unit"
    chmod 0644 "$temporary_unit"
    if [[ $imported == true || ( -n $registration && ( -e /etc/systemd/system/$unit || -L /etc/systemd/system/$unit ) ) ]]; then
        if [[ -L /etc/systemd/system/$unit || ! -f /etc/systemd/system/$unit ]] ||
            ! cmp -s "$temporary_unit" "/etc/systemd/system/$unit"; then
            rm -f "$temporary_unit"
            fail 'unexpected systemd unit'
        fi
    fi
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
