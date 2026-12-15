package storage

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func managedVolume() operation {
	return operation{Action: "create", Name: "example-2", Target: "odroid@node1", Profile: "nfs", Schedule: "daily", ID: "00112233445566778899aabbccddeeff", Port: 22050, UID: 1001}
}

func fakeHostCommands(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	for _, cmd := range []string{"ssh", "sudo"} {
		err := os.WriteFile(filepath.Join(dir, cmd), []byte(`#!/bin/sh
echo "${0##*/} $*" >> "$LOG/args"
/bin/cat > "$LOG/${0##*/}-$5"
echo 'secret host diagnostics' >&2
if [ "$FAIL_ONCE" = "${0##*/}" ] && [ ! -f "$LOG/failed" ]; then
    : > "$LOG/failed"
    exit 1
fi
if [ "$FAIL" = "${0##*/}" ]; then exit 1; fi
`), 0700)
		if err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("LOG", dir)
	t.Setenv("PATH", dir)
	return dir
}

func TestManagedHostOperations(t *testing.T) {
	op := managedVolume()
	for _, action := range []string{"create", "repair", "check", "backup", "schedule", "verify"} {
		t.Run(action, func(t *testing.T) {
			dir := fakeHostCommands(t)
			op.Action = action
			if err := runOperation(context.Background(), op); err != nil {
				t.Fatal(err)
			}
			lines := strings.Split(strings.TrimSpace(readLog(t, dir, "args")), "\n")
			mode := map[string]string{"create": "apply", "repair": "apply", "check": "status", "schedule": "apply", "backup": "run", "verify": "verify"}[action]
			prefix := "sudo -n bash -s -- " + mode + " example-2 "
			if action == "create" || action == "repair" || action == "check" {
				if len(lines) != 3 || lines[0] != prefix+"22050 odroid@node1 1001 "+op.ID ||
					lines[1] != "ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -- odroid@node1 "+prefix+"22050 "+op.ID+" 1001" {
					t.Fatalf("unexpected provisioning: %q", lines)
				}
				lines = lines[2:]
			}
			want := prefix + "odroid@node1 22050 nfs-data " + op.ID
			if mode == "apply" {
				want += " 02:00"
			}
			if len(lines) != 1 || lines[0] != want {
				t.Fatalf("unexpected backup: %q", lines)
			}
		})
	}
}

func TestImportedVaultBackup(t *testing.T) {
	dir := fakeHostCommands(t)
	op := managedVolume()
	op.Name, op.Profile, op.ID, op.Action, op.Port = "vaultwarden", "vaultwarden", "", "backup", 22049
	if err := runOperation(context.Background(), op); err != nil {
		t.Fatal(err)
	}
	if got := readLog(t, dir, "args"); got != "sudo -n bash -s -- run vaultwarden odroid@node1 22049 vaultwarden\n" {
		t.Fatal(got)
	}
}

func TestRejectUnsafeOperations(t *testing.T) {
	dir := fakeHostCommands(t)
	for _, bad := range []func(*operation){
		func(op *operation) { op.Name = "../file" }, func(op *operation) { op.Profile = "vaultwarden" },
		func(op *operation) { op.Name = "vaultwarden" }, func(op *operation) { op.ID = "" },
		func(op *operation) { op.Target = "-oProxyCommand=foo" }, func(op *operation) { op.UID = 0 },
		func(op *operation) { op.Port = 65536 }, func(op *operation) { op.Action = "bash" },
		func(op *operation) { op.Schedule = "hourly;rm" },
	} {
		op := managedVolume()
		bad(&op)
		if runOperation(context.Background(), op) == nil {
			t.Fatal("invalid operation accepted")
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := runOperation(ctx, managedVolume()); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "args")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("executed invalid operation")
	}
}

func TestNodeFailureStopsBeforeBackup(t *testing.T) {
	dir := fakeHostCommands(t)
	t.Setenv("FAIL", "ssh")
	err := runOperation(context.Background(), managedVolume())
	if err == nil || err.Error() != "node mount or volume verification failed" || strings.Count(readLog(t, dir, "args"), "\n") != 2 {
		t.Fatalf("unexpected failure: %v", err)
	}
}

func TestMountHostOperations(t *testing.T) {
	for _, tc := range []struct {
		action, failOnce, fail, want string
		err                          error
	}{
		{"mount", "", "", "sudo/status ssh/status", nil},
		{"check-mount", "", "", "sudo/status ssh/status", nil},
		{"mount", "sudo", "", "sudo/status sudo/mount sudo/status ssh/status", nil},
		{"mount", "ssh", "", "sudo/status ssh/status ssh/mount ssh/status", nil},
		{"mount", "", "sudo", "sudo/status sudo/mount", errExport},
		{"check-mount", "", "ssh", "sudo/status ssh/status", errMount},
	} {
		t.Run(tc.action+tc.failOnce+tc.fail, func(t *testing.T) {
			dir := fakeHostCommands(t)
			t.Setenv("FAIL_ONCE", tc.failOnce)
			t.Setenv("FAIL", tc.fail)
			op := managedVolume()
			op.Action = tc.action
			if err := runOperation(context.Background(), op); !errors.Is(err, tc.err) {
				t.Fatal(err)
			}
			var steps []string
			for _, line := range strings.Split(strings.TrimSpace(readLog(t, dir, "args")), "\n") {
				if strings.Contains(line, "nfs-data") || !strings.Contains(line, op.ID) {
					t.Fatal(line)
				}
				_, args, ok := strings.Cut(line, "bash -s -- ")
				if !ok {
					t.Fatal(line)
				}
				steps = append(steps, strings.Fields(line)[0]+"/"+strings.Fields(args)[0])
			}
			if strings.Join(steps, " ") != tc.want {
				t.Fatalf("got %v want %s", steps, tc.want)
			}
		})
	}
}
