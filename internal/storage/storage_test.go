package storage

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func storageArgs(action string) []string {
	return []string{action, "--server", "server", "--node", "odroid@node1", "--name", "vaultwarden"}
}

func TestPlanAndValidation(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	if err := Run(context.Background(), storageArgs("plan"), io.Discard, io.Discard); err == nil {
		t.Fatal("accepted plan without explicit uid")
	}
	var out bytes.Buffer
	if err := Run(context.Background(), append(storageArgs("plan"), "--uid", "1001"), &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"/data/runwake-storage/vaultwarden/live", "/mnt/runwake/vaultwarden", "/home/runwake/vaultwarden/data", "22049", "1001", "odroid@node1"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("missing %q in %s", want, &out)
		}
	}
	for _, bad := range [][]string{
		{"--name", "controller"}, {"--name", "vaultwarden-tunnel"},
		{"--name", "../path"}, {"--name", "-x"}, {"--name", "bad-"}, {"--name", "a;id"},
		{"--server", "-V"}, {"--server", "user@-host"}, {"--node", "a@b@c"}, {"--node", "host\ncommand"},
		{"--node", "host;id"}, {"--node", ""}, {"--port", "1023"}, {"--port", "65536"}, {"--uid", "0"}, {"extra"},
	} {
		if err := Run(context.Background(), append(append(storageArgs("plan"), "--uid", "1001"), bad...), io.Discard, io.Discard); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func fakeSSH(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	const fake = `#!/bin/sh
set -eu
echo "$*" >> "$LOG/args"
if [ -f "$LOG/first" ]; then
  /bin/cat > "$LOG/second"
  exit "${FAIL_NODE:-0}"
fi
/bin/cat > "$LOG/first"
exit "${FAIL_SERVER:-0}"
`
	if err := os.WriteFile(filepath.Join(dir, "ssh"), []byte(fake), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	t.Setenv("LOG", dir)
	return dir
}

func readLog(t *testing.T, dir, file string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, file))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestSSHSequence(t *testing.T) {
	for _, action := range []string{"apply", "status"} {
		t.Run(action, func(t *testing.T) {
			dir := fakeSSH(t)
			args := append(storageArgs(action), "--port", "23049")
			uid := "0"
			if action == "apply" {
				uid = "1200"
				args = append(args, "--uid", uid)
			}
			if err := Run(context.Background(), args, io.Discard, io.Discard); err != nil {
				t.Fatal(err)
			}
			lines := strings.Split(strings.TrimSpace(strings.ReplaceAll(readLog(t, dir, "args"), "'", "")), "\n")
			if len(lines) != 2 || !strings.HasSuffix(lines[0], "-- server sudo -n bash -s -- "+action+" vaultwarden 23049 odroid@node1 "+uid) ||
				!strings.Contains(lines[1], "-- server ssh -T ") || !strings.HasSuffix(lines[1], "-- odroid@node1 sudo -n bash -s -- "+action+" vaultwarden 23049") {
				t.Fatalf("unexpected commands %q", lines)
			}
			for i, f := range []string{"first", "second"} {
				for _, opt := range []string{"BatchMode=yes", "StrictHostKeyChecking=yes"} {
					if strings.Count(lines[i], opt) != i+1 {
						t.Errorf("missing %s on SSH hop %d", opt, i)
					}
				}
				want, err := scripts.ReadFile([]string{"server.sh", "client.sh"}[i])
				if err != nil || readLog(t, dir, f) != string(want) {
					t.Fatalf("incorrect script for %s", f)
				}
			}
		})
	}
}

func TestFailureStopsProvisioning(t *testing.T) {
	for _, stage := range []string{"SERVER", "NODE"} {
		t.Run(stage, func(t *testing.T) {
			dir := fakeSSH(t)
			t.Setenv("FAIL_"+stage, "9")
			err := Run(context.Background(), append(storageArgs("apply"), "--uid", "1001"), io.Discard, io.Discard)
			if err == nil || !strings.Contains(err.Error(), "exit status 9") {
				t.Fatalf("expected SSH failure, got %v", err)
			}
			if stage == "SERVER" && strings.Count(readLog(t, dir, "args"), "\n") != 1 {
				t.Fatal("attempted mount after server failure")
			}
		})
	}
}

func TestBackupActions(t *testing.T) {
	for action, mode := range map[string]string{"enable-backups": "apply", "backup-status": "status", "backup": "run", "verify": "verify"} {
		t.Run(action, func(t *testing.T) {
			dir := fakeSSH(t)
			if err := Run(context.Background(), append(storageArgs(action), "--port", "24049"), io.Discard, io.Discard); err != nil {
				t.Fatal(err)
			}
			args := strings.ReplaceAll(readLog(t, dir, "args"), "'", "")
			if strings.Count(args, "\n") != 1 || !strings.HasSuffix(args, "-- server sudo -n bash -s -- "+mode+" vaultwarden odroid@node1 24049\n") {
				t.Fatalf("unexpected command %q", args)
			}
			want, err := scripts.ReadFile("backup.sh")
			if err != nil || readLog(t, dir, "first") != string(want) {
				t.Fatal("incorrect backup script")
			}
		})
	}
}
