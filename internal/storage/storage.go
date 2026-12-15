// Package storage provides operator-only SSH provisioning for the Runwake CLI.
package storage

import (
	"bytes"
	"context"
	"embed"
	"errors"
	"flag"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/Doout/runwake/internal/sshx"
)

//go:embed server.sh client.sh backup.sh
var scripts embed.FS

var (
	namePattern   = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	nodePattern   = regexp.MustCompile(`^([a-z_][a-z0-9_-]{0,31}@)?[a-zA-Z0-9]([a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$`)
	targetPattern = regexp.MustCompile(`^([a-zA-Z_][a-zA-Z0-9_-]{0,31}@)?[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}$`)
)

const usage = `Usage: runwake storage ACTION --server HOST --node [USER@]HOST --name NAME [--port 22049] [--uid UID]
Specify --uid for plan and apply. Use the numeric Runwake account ID on the node.

  plan             Print paths and SSH targets without connecting
  apply            Provision the NFS export, SSH tunnel and client mount
  status           Check the export, tunnel and mounted volume
  enable-backups   Configure Vaultwarden backups after the app is running
  backup-status    Check backup configuration
  backup           Run a backup now
  verify           Verify the latest backup
`

func Run(ctx context.Context, args []string, out, stderr io.Writer) error {
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		_, err := fmt.Fprint(out, usage)
		return err
	}
	action := args[0]
	flags := flag.NewFlagSet("storage "+action, flag.ContinueOnError)
	flags.SetOutput(stderr)
	flags.Usage = func() { _, _ = fmt.Fprint(stderr, usage) }
	server := flags.String("server", "", "SSH target for the Docker server")
	node := flags.String("node", "", "SSH target from the server")
	name := flags.String("name", "", "storage name")
	port := flags.Int("port", 22049, "loopback TCP port on both hosts")
	uid := flags.Int("uid", 0, "export UID and GID")
	if err := flags.Parse(args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional arguments after storage action")
	}
	if !targetPattern.MatchString(*server) || !nodePattern.MatchString(*node) {
		return errors.New("use --server [USER@]HOST and --node [user@]hostname")
	}
	if !namePattern.MatchString(*name) || strings.HasSuffix(*name, "-") {
		return errors.New("--name must start with a lowercase letter, contain up to 32 lowercase letters, digits or hyphens and end with a letter or digit")
	}
	if *name == "controller" || strings.HasSuffix(*name, "-tunnel") {
		return errors.New("controller and names ending in -tunnel are reserved for storage services")
	}
	if *port < 1024 || *port > 65535 {
		return errors.New("--port must be 1024–65535")
	}
	if *uid < 0 || *uid > 2147483647 || (*uid == 0 && (action == "plan" || action == "apply")) {
		return errors.New("specify --uid between 1 and 2147483647 for plan and apply")
	}
	if action == "plan" {
		_, err := fmt.Fprintf(out, "Server %s exports /data/runwake-storage/%s/live as UID/GID %d\nNode %s mounts /mnt/runwake/%s via SSH from %s on loopback TCP port %d\nOptional Vaultwarden backups use /home/runwake/%s/data on %s\n", *server, *name, *uid, *node, *name, *server, *port, *name, *node)
		return err
	}

	ssh := sshx.Config{Host: *server, HostKeyPolicy: "strict"}
	run := func(script string, params ...string) error {
		body, err := scripts.ReadFile(script)
		if err != nil {
			return err
		}
		timeout := 45 * time.Minute
		if action == "status" || action == "backup-status" {
			timeout = time.Minute
		}
		step, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		target := *server
		var remote []string
		if script == "client.sh" {
			target = *node
			remote = append(remote, "ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", "--", *node)
		}
		remote = append(remote, "sudo", "-n", "bash", "-s", "--")
		cmd, cleanup, err := ssh.Command(step, nil, append(remote, params...)...)
		if err != nil {
			return err
		}
		defer cleanup()
		cmd.Stdin, cmd.Stdout, cmd.Stderr = bytes.NewReader(body), out, stderr
		if _, err := fmt.Fprintf(out, "%s on %s (%s)\n", action, target, script); err != nil {
			return err
		}
		if err := cmd.Run(); err != nil {
			if step.Err() != nil {
				return fmt.Errorf("%s on %s interrupted, check remote status before retrying: %w", action, target, step.Err())
			}
			return fmt.Errorf("%s on %s (%s): %w", action, target, script, err)
		}
		return nil
	}
	p := strconv.Itoa(*port)
	switch action {
	case "apply", "status":
		if err := run("server.sh", action, *name, p, *node, strconv.Itoa(*uid)); err != nil {
			return err
		}
		return run("client.sh", action, *name, p)
	case "enable-backups":
		return run("backup.sh", "apply", *name, *node, p)
	case "backup-status":
		return run("backup.sh", "status", *name, *node, p)
	case "backup":
		return run("backup.sh", "run", *name, *node, p)
	case "verify":
		return run("backup.sh", "verify", *name, *node, p)
	default:
		return fmt.Errorf("unknown storage action %q (see runwake storage --help)", action)
	}
}
