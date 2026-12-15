#!/usr/bin/env bash
set -euo pipefail

if (( EUID != 0 || $# != 3 )); then
    echo "Usage: sudo $0 RUNWAKE_BINARY SHA256 CONTROLLER_CONFIG" >&2
    exit 2
fi

bundle="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
binary="$1"
expected_checksum="$2"
config="$3"
service="runwake-storage-controller.service"
tmpfiles="runwake-storage-controller.conf"
config_dir="/etc/runwake-storage-controller"
operator="${SUDO_USER:-}"

if [[ ! "$operator" =~ ^[a-z_][a-z0-9_-]*$ ]] || ! operator_uid="$(id -u -- "$operator" 2>/dev/null)" || [[ "$operator_uid" == 0 ]]; then
    echo "Run through sudo from the controller operator account" >&2
    exit 1
fi
[[ -f "$binary" && -f "$config" && -f "$bundle/$service.in" && -f "$bundle/$tmpfiles.in" ]]

packaging_stage="$(mktemp -d)"
staged=""
trap 'rm -rf -- "$packaging_stage"; [[ -z "$staged" ]] || rm -f -- "$staged"' EXIT
sed "s/@OPERATOR@/$operator/g" "$bundle/$service.in" > "$packaging_stage/$service"
sed "s/@OPERATOR@/$operator/g" "$bundle/$tmpfiles.in" > "$packaging_stage/$tmpfiles"

if [[ ! -d /usr/local/libexec ]]; then
    install -d -m 0755 /usr/local/libexec
fi
staged="$(mktemp /usr/local/libexec/.runwake-storage-controller.XXXXXXXX)"
install -o root -g root -m 0755 "$binary" "$staged"
actual_checksum="$(sha256sum < "$staged")"
if [[ ! "$expected_checksum" =~ ^[0-9a-f]{64}$ || "${actual_checksum%% *}" != "$expected_checksum" ]]; then
    echo "Runwake binary checksum mismatch" >&2
    exit 1
fi

if [[ -e "$config_dir/config.json" ]] && ! cmp -s "$config" "$config_dir/config.json"; then
    echo "The existing controller config differs. Review and update it before installing." >&2
    exit 1
fi

if ! group="$(getent group runwake-storage)"; then
    groupadd --system --gid 10001 runwake-storage
    group="$(getent group runwake-storage)"
fi
if [[ "$group" != runwake-storage:*:10001: ]] || [[ -n "$(getent passwd | awk -F: '$4 == 10001')" ]]; then
    echo "GID 10001 must be dedicated to the controller socket" >&2
    exit 1
fi

if [[ ! -d "$config_dir" ]]; then
    install -d -o root -g runwake-storage -m 0750 "$config_dir"
fi
if [[ ! -e "$config_dir/config.json" ]]; then
    install -o root -g runwake-storage -m 0440 "$config" "$config_dir/config.json"
fi
mv -fT -- "$staged" /usr/local/libexec/runwake-storage-controller
install -o root -g root -m 0644 "$packaging_stage/$service" "/etc/systemd/system/$service"
install -o root -g root -m 0644 "$packaging_stage/$tmpfiles" "/etc/tmpfiles.d/$tmpfiles"
systemd-tmpfiles --create "/etc/tmpfiles.d/$tmpfiles"
systemctl daemon-reload
