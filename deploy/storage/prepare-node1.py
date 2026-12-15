#!/usr/bin/env python3
"""Run on the storage server; prepare node1's narrowly scoped NFS tunnel keys."""
import json
import os
from pathlib import Path
import subprocess
import sys

PORTS = range(22050, 22058)
KEY_DIR = Path.home() / '.ssh/runwake-storage'
REMOTE = r'''
import ipaddress, json, os, pathlib, re, subprocess, sys, tempfile
keys = json.load(sys.stdin)
config = pathlib.Path('/etc/ssh/sshd_config.d/25-runwake-storage.conf')
auth = pathlib.Path('/var/lib/runwake-nfs/.ssh/authorized_keys')
old = config.read_text()
match = re.search(r'^Match User runwake-nfs Address (\S+)$', old, re.MULTILINE)
if not match:
    raise SystemExit('Expected existing runwake-nfs address restriction')
source = str(ipaddress.ip_address(match.group(1)))
old_line = '    PermitListen 127.0.0.1:22049'
new_line = old_line + ''.join(' 127.0.0.1:' + str(p) for p in range(22050, 22058))
if old.count(new_line) == 1:
    updated = old
elif old.count(old_line) == 1 and old_line + '\n' in old:
    updated = old.replace(old_line + '\n', new_line + '\n')
else:
    raise SystemExit('Unexpected PermitListen configuration; refusing to change it')
existing = auth.read_text()
lines = existing.splitlines()
for p, key in keys.items():
    entry = 'from="' + source + '",restrict,port-forwarding,permitlisten="127.0.0.1:' + p + '" ' + key
    matches = [line for line in lines if key.split()[1] in line]
    if matches and matches != [entry]:
        raise SystemExit('Key already exists with unexpected restrictions: ' + p)
    if not matches:
        lines.append(entry)
# Backup configuration before the only sshd change; retain it outside the include directory.
backup = pathlib.Path('/etc/ssh/sshd_config.d-25-runwake-storage.conf.runwake-backup')
if updated != old:
    if not backup.exists():
        backup.write_text(old)
        os.chmod(backup, 0o600)
    config.write_text(updated)
    try:
        subprocess.run(['sshd', '-t'], check=True)
        subprocess.run(['systemctl', 'reload', 'sshd'], check=True)
    except BaseException:
        config.write_text(old)
        subprocess.run(['systemctl', 'reload', 'sshd'], check=False)
        raise
if lines != existing.splitlines():
    fd, path = tempfile.mkstemp(dir=auth.parent, prefix='.authorized_keys.')
    try:
        with os.fdopen(fd, 'w') as out:
            out.write('\n'.join(lines) + '\n')
        st = auth.stat()
        os.chown(path, st.st_uid, st.st_gid)
        os.chmod(path, 0o600)
        os.replace(path, auth)
    finally:
        if os.path.exists(path): os.unlink(path)
print('node1 SSH access prepared')
'''
KEY_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
os.chmod(KEY_DIR, 0o700)
keys = {}
for port in PORTS:
    path = KEY_DIR / f'port-{port}'
    pub = Path(str(path) + '.pub')
    if not path.exists() and not pub.exists():
        subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(path), '-C', f'runwake-node1-{port}'], check=True)
    elif not path.is_file() or not pub.is_file():
        raise SystemExit(f'Incomplete keypair for {port}')
    os.chmod(path, 0o600)
    derived = subprocess.check_output(['ssh-keygen', '-y', '-f', str(path)], text=True).split()[:2]
    key = pub.read_text().strip()
    if key.split()[:2] != derived:
        raise SystemExit(f'Keypair mismatch for {port}')
    keys[str(port)] = key
subprocess.run(['ssh', '-o', 'BatchMode=yes', 'odroid@node1', 'sudo', '-n', 'python3', '-c', __import__('shlex').quote(REMOTE)], input=json.dumps(keys), text=True, check=True)
