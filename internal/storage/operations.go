package storage

import (
	"bytes"
	"context"
	"errors"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var errExport = errors.New("storage export or tunnel failed")
var errMount = errors.New("node mount or volume verification failed")
var errBackup = errors.New("backup operation failed")
var registrationPattern = regexp.MustCompile("^[a-f0-9]{32}$")

// runOperation only accepts server-owned registrations. Host output can include
// SSH diagnostics, credentials and paths, so never forward it to the broker.
func runOperation(ctx context.Context, op operation) error {
	if !validName(op.Name) || strings.HasSuffix(op.Name, "-tunnel") ||
		!nodePattern.MatchString(op.Target) || op.Port < 1024 || op.Port > 65535 ||
		op.UID < 1 || op.UID > 2147483647 {
		return errors.New("invalid storage registration")
	}
	port, uid := strconv.Itoa(op.Port), strconv.Itoa(op.UID)
	server := []string{op.Name, port, op.Target, uid}
	client := []string{op.Name, port}
	backup := []string{op.Name, op.Target, port}
	switch {
	case op.Profile == "nfs" && ValidVolumeName(op.Name) && registrationPattern.MatchString(op.ID):
		server = append(server, op.ID)
		client = append(client, op.ID, uid)
		backup = append(backup, "nfs-data", op.ID)
	case op.Profile == "vaultwarden" && op.Name == "vaultwarden" && op.ID == "" && op.Action != "create":
		backup = append(backup, "vaultwarden")
	default:
		return errors.New("invalid storage profile")
	}
	timeout := 45 * time.Minute
	if op.Action == "check" || op.Action == "check-mount" {
		timeout = time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	switch op.Action {
	case "mount", "check-mount":
		if op.Profile != "nfs" {
			return errors.New("invalid storage profile")
		}
		// Restore the tunnel before probing a hard NFS mount, which may
		// block indefinitely while the export is unavailable.
		ensure := func(script, node string, params []string) error {
			err := runHostScript(ctx, script, node, "status", params)
			if err == nil || op.Action == "check-mount" || ctx.Err() != nil {
				return err
			}
			if err := runHostScript(ctx, script, node, "mount", params); err != nil {
				return err
			}
			return runHostScript(ctx, script, node, "status", params)
		}
		if err := ensure("server.sh", "", server); err != nil {
			return err
		}
		return ensure("client.sh", op.Target, client)
	case "create", "repair", "check", "schedule":
		mode := "apply"
		if op.Action == "check" {
			mode = "status"
		} else {
			switch op.Schedule {
			case "hourly", "off":
				backup = append(backup, op.Schedule)
			case "daily":
				backup = append(backup, "02:00")
			default:
				return errors.New("invalid backup schedule")
			}
		}
		if op.Action != "schedule" {
			hostMode := mode
			if op.Action == "repair" && op.Profile == "vaultwarden" {
				hostMode = "repair"
			}
			if err := runHostScript(ctx, "server.sh", "", hostMode, server); err != nil {
				return err
			}
			if err := runHostScript(ctx, "client.sh", op.Target, hostMode, client); err != nil {
				return err
			}
		}
		return runHostScript(ctx, "backup.sh", "", mode, backup)
	case "backup":
		return runHostScript(ctx, "backup.sh", "", "run", backup)
	case "verify":
		return runHostScript(ctx, "backup.sh", "", "verify", backup)
	default:
		return errors.New("invalid storage action")
	}
}

func runHostScript(ctx context.Context, script, node, mode string, params []string) error {
	body, err := scripts.ReadFile(script)
	if err != nil {
		return errors.New("storage installer unavailable")
	}
	args := []string{"sudo", "-n", "bash", "-s", "--", mode}
	args = append(args, params...)
	if node != "" {
		args = append([]string{"ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", "--", node}, args...)
	}
	// Only fixed executables, embedded scripts and the validated tokens above reach this point.
	cmd := exec.CommandContext(ctx, args[0], args[1:]...) //nolint:gosec // G204: fixed sudo or ssh invocation
	cmd.Stdin = bytes.NewReader(body)
	cmd.WaitDelay = 5 * time.Second
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		switch script {
		case "server.sh":
			return errExport
		case "client.sh":
			return errMount
		default:
			return errBackup
		}
	}
	return nil
}
