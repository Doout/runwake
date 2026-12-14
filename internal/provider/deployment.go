package provider

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"strings"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/sshx"
)

// DeploymentRuntime manages individual Runwake-owned placements on a direct engine.
type DeploymentRuntime interface {
	DeploymentNodeID(ctx context.Context) (string, error)
	PreflightDeployment(ctx context.Context, spec model.DeploymentSpec) error
	PrepareDeployment(ctx context.Context, appID, placementID string, spec model.DeploymentSpec) (model.DeploymentInstance, error)
	InspectDeployment(ctx context.Context, appID, placementID, containerID string) (model.DeploymentInstance, error)
	CheckDeployment(ctx context.Context, appID, placementID, containerID string, spec model.DeploymentSpec) error
	StartDeployment(ctx context.Context, appID, placementID, containerID string) error
	StopDeployment(ctx context.Context, appID, placementID, containerID string) error
	RemoveDeployment(ctx context.Context, appID, placementID, containerID string) error
}

func (p *dockerProvider) DeploymentNodeID(ctx context.Context) (string, error) {
	identity, err := p.client.DeploymentEngineID(ctx)
	if err != nil || identity.DockerID != "" {
		return identity.DockerID, err
	}
	if p.podmanNode == nil {
		return "", errors.New("identifying a Podman deployment requires an authenticated SSH connection to its local socket")
	}
	return p.podmanNode(ctx)
}
func (p *dockerProvider) PreflightDeployment(ctx context.Context, s model.DeploymentSpec) error {
	return p.client.PreflightDeployment(ctx, s)
}
func (p *dockerProvider) PrepareDeployment(ctx context.Context, appID, placementID string, s model.DeploymentSpec) (model.DeploymentInstance, error) {
	return p.client.PrepareDeployment(ctx, appID, placementID, s)
}
func (p *dockerProvider) InspectDeployment(ctx context.Context, appID, placementID, id string) (model.DeploymentInstance, error) {
	return p.client.InspectDeployment(ctx, appID, placementID, id)
}
func (p *dockerProvider) CheckDeployment(ctx context.Context, appID, placementID, id string, s model.DeploymentSpec) error {
	return p.client.CheckDeployment(ctx, appID, placementID, id, s)
}
func (p *dockerProvider) StartDeployment(ctx context.Context, appID, placementID, id string) error {
	return p.client.StartDeployment(ctx, appID, placementID, id)
}
func (p *dockerProvider) StopDeployment(ctx context.Context, appID, placementID, id string) error {
	return p.client.StopDeployment(ctx, appID, placementID, id)
}
func (p *dockerProvider) RemoveDeployment(ctx context.Context, appID, placementID, id string) error {
	return p.client.RemoveDeployment(ctx, appID, placementID, id)
}

// sshPodmanNodeID uses the same authenticated dial-stdio command authorized on
// the host. Reading /info over this connection binds the storage path to the
// server key actually negotiated by OpenSSH, including for host aliases.
func sshPodmanNodeID(ctx context.Context, config sshx.Config, endpoint string, env map[string]string) (string, error) {
	log, err := os.CreateTemp("", "runwake-ssh-peer-*")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.Remove(log.Name()) }()
	defer func() { _ = log.Close() }()
	config.PeerLog = log.Name()
	probe, err := dockerapi.NewWithDialer(config.DisplayURL(), config.DockerDialerWithEnvironment(endpoint, env))
	if err != nil {
		return "", err
	}
	defer probe.CloseIdleConnections()
	identity, err := probe.DeploymentEngineID(ctx)
	if err != nil {
		return "", err
	}
	if identity.PodmanRoot == "" {
		return "", errors.New("expected a Podman storage root")
	}
	var key string
	scanner := bufio.NewScanner(log)
	for scanner.Scan() {
		line, ok := strings.CutPrefix(scanner.Text(), "debug1: Server host key: ")
		if !ok {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 2 {
			continue
		}
		raw, ok := strings.CutPrefix(fields[1], "SHA256:")
		if !ok {
			continue
		}
		hash, err := base64.RawStdEncoding.DecodeString(raw)
		if err != nil || len(hash) != sha256.Size {
			continue
		}
		if key != "" && key != raw {
			return "", errors.New("SSH host key changed during identity probe")
		}
		key = raw
	}
	if err := scanner.Err(); err != nil {
		return "", err
	}
	if key == "" {
		return "", errors.New("could not verify Podman SSH host key")
	}
	hash := sha256.Sum256([]byte(key + "\x00" + identity.PodmanHostname + "\x00" + identity.PodmanRoot))
	return "podman:" + hex.EncodeToString(hash[:]), nil
}
