#!/usr/bin/env bash
set -euo pipefail
umask 077

if (( EUID != 0 )); then
    echo 'Run with sudo on the storage server.' >&2
    exit 1
fi
if (( $# < 3 || $# > 4 )); then
    echo 'Usage: backup.sh apply|status|run|verify NAME SSH_TARGET [PORT]' >&2
    exit 2
fi

# Also works when invoked through bash -s over SSH.
runner=$(mktemp /run/runwake-backup.XXXXXXXX)
trap 'rm -f -- "$runner"' EXIT
cat > "$runner" <<'RUNNER'
#!/usr/bin/env bash
set -euo pipefail
umask 077

die() {
    echo "$1" >&2
    exit 1
}

(( EUID == 0 && $# == 5 )) || die 'Run with sudo on the storage server.'
action=$1
name=$2
target=$3
port=$4
ssh_user=$5

case "$action" in apply|status|run|verify) ;; *) die 'Unknown backup action.' ;; esac
[[ $name =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || die 'Invalid volume name.'
[[ $target =~ ^([a-z_][a-z0-9_-]*@)?[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ ]] ||
    die 'Use an SSH alias or a target in user@hostname format.'
if [[ ! $port =~ ^[1-9][0-9]{0,4}$ ]] || (( port > 65535 )); then
    die 'Invalid NFS port.'
fi
[[ $ssh_user =~ ^[a-z_][a-z0-9_-]*$ && $(id -u "$ssh_user") != 0 ]] ||
    die 'Invoke through sudo from the account with SSH access to the node.'

base=/var/backups/runwake
work=$base/$name
config=/etc/runwake-storage/$name
live=/data/runwake-storage/$name/live
stage=$work/stage
unit=runwake-backup-$name
installed=$config/backup.sh
password=$config/backup-password
recovery_password=${live%/live}/backup-password
status_dir=/var/lib/runwake-storage/status

private_dir() {
    [[ $(realpath -e -- "$1") == "$1" && -d $1 && $(stat -c '%u:%g:%a' -- "$1") == 0:0:700 ]]
}

root_dir() {
    [[ $(realpath -e -- "$1") == "$1" && -d $1 && $(stat -c '%u:%g' -- "$1") == 0:0 ]] &&
        (( (8#$(stat -c '%a' -- "$1") & 022) == 0 ))
}

private_file() {
    [[ $(realpath -e -- "$1") == "$1" && -f $1 && $(stat -c '%u:%g:%a' -- "$1") == 0:0:600 ]]
}

provision_password() {
    private_dir "${live%/live}" || die 'Recovery credential directory is unsafe.'
    if [[ ! -e $password && ! -L $password ]]; then
        local new_password
        new_password=$(mktemp "$config/.backup-password.XXXXXXXX")
        if [[ -e $recovery_password || -L $recovery_password ]]; then
            private_file "$recovery_password" || die 'Recovery credential is unsafe.'
            cp -- "$recovery_password" "$new_password"
        else
            [[ ! -e $work/repository/config ]] || die 'Existing repository credentials are missing.'
            openssl rand -hex 32 > "$new_password"
        fi
        ln -T -- "$new_password" "$password"
        rm -f -- "$new_password"
    fi
    private_file "$password" || die 'Backup credentials are unsafe.'
    if [[ ! -e $recovery_password && ! -L $recovery_password ]]; then
        local recovery_copy
        recovery_copy=$(mktemp "${live%/live}/.backup-password.XXXXXXXX")
        cp -- "$password" "$recovery_copy"
        ln -T -- "$recovery_copy" "$recovery_password"
        rm -f -- "$recovery_copy"
    fi
    if ! private_file "$recovery_password" || ! cmp -s -- "$password" "$recovery_password"; then
        die 'Recovery credential is unsafe or does not match.'
    fi
}

restic_cmd() {
    restic --repo "$work/repository" --password-file "$password" "$@"
}

write_status() {
    python3 - "$status_dir" "$name" "${target#*@}" "$action" "$1" "$2" <<'PYTHON'
import json
import os
import stat
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

directory, name, node, action, result, completed = sys.argv[1:]
directory = Path(directory)
for path in (directory.parent, directory):
    path.mkdir(mode=0o755, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        sys.exit(1)
    path.chmod(0o755)

destination = directory / f"{name}.json"
status = {"name": name, "node": node}
try:
    with os.fdopen(os.open(destination, os.O_RDONLY | os.O_NOFOLLOW)) as previous:
        details = json.load(previous)
        for field in ("last_backup", "last_verified"):
            value = details.get(field, "")
            if value:
                datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")
                status[field] = value
except (FileNotFoundError, ValueError, TypeError, AttributeError):
    pass
now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
status.update(last_attempt=now, status="ok" if result == "0" else "failed")
if completed == "yes":
    status["last_backup" if action == "run" else "last_verified"] = now
with tempfile.NamedTemporaryFile(mode="w", dir=directory, prefix=".status-", delete=False) as output:
    temporary = Path(output.name)
    try:
        os.fchmod(output.fileno(), 0o644)
        json.dump(status, output)
        output.write("\n")
        output.flush()
        os.fsync(output.fileno())
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)
PYTHON
}

finish_action() {
    local result=$?
    if [[ -n $temporary_data ]]; then
        rm -rf --one-file-system -- "$temporary_data"
    fi
    write_status "$result" "$completed" || die 'Could not publish backup status.'
    exit "$result"
}

check_filesystems() {
    [[ $(findmnt -n -M /data -o TARGET) == /data && $(realpath -e "$live") == "$live" &&
        $(findmnt -n -T "$live" -o TARGET) == /data ]] || die 'Storage disk or live directory is missing.'
    [[ $(stat -c %d /data) != "$(stat -c %d "$work")" ]] ||
        die 'The backup repository must be on a separate filesystem from /data.'
    [[ $(realpath -e "$live/.runwake-volume") == "$live/.runwake-volume" &&
        -f $live/.runwake-volume ]] || die 'Storage marker is missing.'
    printf '%s\n' "$name" | cmp -s - "$live/.runwake-volume" ||
        die 'Storage marker does not match the volume.'
    for dir in attachments sends; do
        [[ $(realpath -e "$live/$dir") == "$live/$dir" && -d $live/$dir &&
            $(findmnt -n -T "$live/$dir" -o TARGET) == /data ]] ||
            die 'Attachment or send directory is missing or mounted separately.'
    done
}

scan_tree() {
    python3 - "$@" <<'PYTHON'
import os
import stat
import sys

def fail(error):
    raise error

try:
    for path in sys.argv[1:]:
        if os.path.realpath(path) != path or not os.path.isdir(path):
            raise ValueError()
        device = os.stat(path).st_dev
        for _, dirs, files, fd in os.fwalk(path, onerror=fail):
            for name in dirs + files:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if info.st_dev != device or not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
                    raise ValueError()
except (OSError, ValueError):
    sys.exit(1)
PYTHON
}

check_payload() {
    scan_tree "$1" "$2/attachments" "$2/sends" ||
        die 'Backup contains an unreadable entry, symlink, special file, or nested filesystem.'
    [[ -s $1/db.sqlite3 && -s $1/rsa_key.pem ]] || die 'Database or private key is missing.'
    python3 - "$1/db.sqlite3" <<'PYTHON' || die 'SQLite integrity check failed.'
import sqlite3
import sys
from pathlib import Path

try:
    with sqlite3.connect(Path(sys.argv[1]).as_uri() + "?mode=ro&immutable=1", uri=True) as db:
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            sys.exit(1)
except sqlite3.Error:
    sys.exit(1)
PYTHON
    local public_key
    openssl pkey -in "$1/rsa_key.pem" -passin pass: -check -noout >/dev/null 2>&1 ||
        die 'Private key validation failed.'
    public_key=$(openssl pkey -in "$1/rsa_key.pem" -passin pass: -pubout 2>/dev/null) ||
        die 'Private key validation failed.'
    if [[ -e $1/rsa_key.pub.pem ]]; then
        local saved_public_key
        saved_public_key=$(openssl pkey -pubin -in "$1/rsa_key.pub.pem" -pubout 2>/dev/null) ||
            die 'Public key validation failed.'
        [[ $public_key == "$saved_public_key" ]] || die 'The saved keys do not match.'
    fi
    if [[ -e $1/config.json ]]; then
        python3 -c 'import json, sys; assert isinstance(json.load(open(sys.argv[1])), dict)' \
            "$1/config.json" >/dev/null 2>&1 || die 'Vaultwarden config is invalid.'
    fi
}

pull_local_data() {
    sudo -n -u "$ssh_user" -H ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes \
        -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=2 \
        "$target" sudo -n -u runwake -H python3 - "$name" "$port" 2>/dev/null <<'NODE'
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

os.umask(0o077)
name, port = sys.argv[1:]
mount = Path("/mnt/runwake") / name
data = Path("/home/runwake") / name / "data"

try:
    for path in (mount, data):
        if path.resolve(strict=True) != path:
            raise ValueError()
    mount_info = subprocess.check_output(
        ["findmnt", "-n", "-M", str(mount), "-o", "FSTYPE,SOURCE,OPTIONS"], text=True
    ).split()
    if len(mount_info) != 3 or mount_info[0] != "nfs4" or mount_info[1] != f"127.0.0.1:/{name}":
        raise ValueError()
    options = set(mount_info[2].split(","))
    if not {f"port={port}", "hard", "nodev", "nosuid", "noexec"}.issubset(options):
        raise ValueError()
    marker = mount / ".runwake-volume"
    with os.fdopen(os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode) or stream.read(65) != (name + "\n").encode():
            raise ValueError()
    source = data / "db.sqlite3"
    if not stat.S_ISREG(source.lstat().st_mode):
        raise ValueError()
    for suffix in ("-wal", "-shm"):
        sidecar = Path(str(source) + suffix)
        if not sidecar.is_symlink() and not sidecar.exists():
            continue
        if not stat.S_ISREG(sidecar.lstat().st_mode):
            raise ValueError()

    with tempfile.TemporaryDirectory(prefix="runwake-backup-") as temporary:
        snapshot = Path(temporary)
        db = sqlite3.connect(source.as_uri() + "?mode=ro", uri=True, timeout=10)
        output = sqlite3.connect(snapshot / "db.sqlite3")
        try:
            db.backup(output)
            output.execute("PRAGMA journal_mode=DELETE")
        finally:
            output.close()
            db.close()

        for filename in ("rsa_key.pem", "rsa_key.pub.pem", "config.json"):
            try:
                fd = os.open(data / filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            except FileNotFoundError:
                if filename == "rsa_key.pem":
                    raise
                continue
            with os.fdopen(fd, "rb") as source_file, (snapshot / filename).open("wb") as output_file:
                if not stat.S_ISREG(os.fstat(source_file.fileno()).st_mode):
                    raise ValueError()
                shutil.copyfileobj(source_file, output_file)

        with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
            for item in sorted(snapshot.iterdir()):
                archive.add(item, arcname=item.name, recursive=False)
except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError):
    sys.exit(1)
NODE
}

unpack_local_data() {
    python3 -c '
import shutil
import sys
import tarfile
from pathlib import Path

allowed = {"db.sqlite3", "rsa_key.pem", "rsa_key.pub.pem", "config.json"}
try:
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
        for item in archive:
            if item.name not in allowed or not item.isfile():
                sys.exit(1)
            with (Path(sys.argv[1]) / item.name).open("xb") as output:
                shutil.copyfileobj(archive.extractfile(item), output)
except (OSError, tarfile.TarError):
    sys.exit(1)
' "$stage"
}

if [[ $action == apply ]]; then
    for command in restic python3 openssl; do
        command -v "$command" >/dev/null || die "Install $command on the storage server."
    done
    if [[ ! -e /etc/runwake-storage && ! -L /etc/runwake-storage ]]; then
        mkdir -m 700 -- /etc/runwake-storage
    fi
    root_dir /etc/runwake-storage || die 'Storage configuration directory is unsafe.'
    for dir in "$config" "$base" "$work" "$work/repository"; do
        if [[ ! -e $dir && ! -L $dir ]]; then
            mkdir -m 700 -- "$dir"
        fi
        private_dir "$dir" || die 'Backup directory must be root-owned, mode 0700, and resolved without symlinks.'
    done
fi

if ! private_dir "$config" || ! private_dir "$work" || ! private_dir "$work/repository"; then
    die 'Backup is not configured or its directories are unsafe.'
fi
exec 9<"$work"
flock -x -w 30 9 || die 'Another backup operation is active.'

if [[ $action == run || $action == verify ]]; then
    completed=no
    temporary_data=
    trap finish_action EXIT
    trap 'exit 1' INT TERM
fi

case "$action" in
    apply)
        check_filesystems
        provision_password
        if [[ ! -e $work/repository/config ]]; then
            restic_cmd init >/dev/null 2>&1 || die 'Could not initialize the backup repository.'
        fi
        restic_cmd snapshots --latest 1 >/dev/null 2>&1 || die 'Could not open the backup repository.'
        install -m 700 "$0" "$installed"
        cat > "/etc/systemd/system/$unit.service" <<UNIT
[Unit]
Description=Back up Runwake volume $name
Wants=network-online.target
After=network-online.target
RequiresMountsFor=/data /var/backups

[Service]
Type=oneshot
UMask=0077
TimeoutStartSec=45min
ExecStart=$installed run $name $target $port $ssh_user
UNIT
        cat > "/etc/systemd/system/$unit.timer" <<UNIT
[Unit]
Description=Hourly backup for Runwake volume $name

[Timer]
OnCalendar=hourly
Persistent=true

[Install]
WantedBy=timers.target
UNIT
        systemctl daemon-reload
        systemctl enable --now "$unit.timer"
        echo 'Hourly backup configured.'
        ;;
    status)
        private_file "$password" || die 'Backup credentials are missing or unsafe.'
        systemctl show "$unit.timer" -p ActiveState -p UnitFileState -p NextElapseUSecRealtime
        systemctl show "$unit.service" -p Result -p ExecMainStatus
        restic_cmd snapshots --latest 1 --json 2>/dev/null | python3 -c '
import json, sys
snapshots = json.load(sys.stdin)
if snapshots:
    latest = snapshots[-1]
    print("Latest snapshot {} ({})".format(latest["short_id"], latest["time"]))
else:
    print("No backup snapshots.")
'
        ;;
    run)
        private_file "$password" || die 'Backup credentials are missing or unsafe.'
        check_filesystems
        if [[ -e $stage || -L $stage ]]; then
            private_dir "$stage" || die 'Unexpected backup staging path.'
            rm -rf --one-file-system -- "$stage"
        fi
        mkdir -m 700 -- "$stage"
        temporary_data=$stage
        pull_local_data | unpack_local_data || die 'Node snapshot failed. Check SSH, the NFS mount, marker, database, and keys.'
        check_payload "$stage" "$live"
        restic_cmd backup --one-file-system "$stage" "$live/attachments" "$live/sends" >/dev/null 2>&1 ||
            die 'Backup failed. The live files may have changed during the read.'
        completed=yes
        restic_cmd forget --keep-hourly 24 --keep-daily 7 --keep-weekly 4 --prune >/dev/null 2>&1 ||
            die 'Snapshot saved, but retention failed.'
        echo 'Backup snapshot saved.'
        ;;
    verify)
        private_file "$password" || die 'Backup credentials are missing or unsafe.'
        restore=$(mktemp -d "$work/restore.XXXXXXXX")
        temporary_data=$restore
        restic_cmd restore latest --verify --target "$restore" >/dev/null 2>&1 ||
            die 'Could not restore and verify the latest snapshot.'
        check_payload "$restore$stage" "$restore$live"
        completed=yes
        echo 'Latest snapshot restored and verified in isolation.'
        ;;
esac
RUNNER
bash "$runner" "$1" "$2" "$3" "${4:-22049}" "${SUDO_USER:-}"
