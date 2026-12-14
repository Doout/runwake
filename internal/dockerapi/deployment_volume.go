package dockerapi

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/Doout/runwake/internal/model"
)

// Official Debian bookworm-slim multiarchitecture index, including linux/arm/v7.
// Both ends run the same GNU tar implementation. The Podman compatibility archive
// endpoint rewrites owners on export and the native API omits volume root metadata.
const volumeHelperImage = "docker.io/library/debian@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e"

func (c *Client) PreflightDeploymentVolume(ctx context.Context) error {
	if _, err := c.Negotiate(ctx); err != nil {
		return err
	}
	var image struct{ ID string }
	if c.getJSON(ctx, true, "/images/"+volumeHelperImage+"/json", nil, &image) == nil && isImageDigest(image.ID) {
		return nil
	}
	if err := c.pullUpdate(ctx, volumeHelperImage, ""); err != nil {
		return fmt.Errorf("pull pinned volume helper: %w", err)
	}
	return nil
}

func (c *Client) stoppedVolume(ctx context.Context, appID string, p model.DeploymentPlacement, mount string, fresh bool, helperID string) error {
	v, err := c.inspectDeploymentContainer(ctx, appID, p.PlacementID, p.Instance.ContainerID)
	if err != nil {
		return err
	}
	if mount == "" || p.Instance.VolumeName != deploymentVolumeName(p.PlacementID) || v.State.Running || v.State.Paused || v.State.Restarting {
		return errors.New("volume transfer requires stopped, owned placements")
	}
	if v.HostConfig.RestartPolicy.Name != "" && v.HostConfig.RestartPolicy.Name != "no" {
		return errors.New("volume transfer requires a fenced placement")
	}
	if fresh && v.State.Status != "created" && v.State.Status != "configured" {
		return errors.New("destination placement has already been started")
	}
	if err := c.checkDeploymentMount(ctx, v, p.PlacementID, mount); err != nil {
		return err
	}
	filter, _ := json.Marshal(map[string][]string{"volume": {p.Instance.VolumeName}})
	var users []struct{ ID string }
	if err := c.getJSON(ctx, true, "/containers/json", url.Values{"all": {"1"}, "filters": {string(filter)}}, &users); err != nil {
		return err
	}
	found := false
	for _, user := range users {
		switch user.ID {
		case p.Instance.ContainerID:
			found = true
		case helperID:
			if helperID == "" {
				return errors.New("engine did not identify a volume user")
			}
		default:
			return errors.New("another container references the deployment volume")
		}
	}
	if !found {
		return errors.New("engine could not confirm exclusive use of deployment volume")
	}
	return nil
}

func (c *Client) CopyDeploymentVolume(ctx context.Context, dst *Client, appID string, source, dest model.DeploymentPlacement, mount string) (err error) {
	if source.PlacementID == dest.PlacementID || source.Instance.VolumeName == dest.Instance.VolumeName {
		return errors.New("volume transfer requires separate placements")
	}
	if err = c.stoppedVolume(ctx, appID, source, mount, false, ""); err != nil {
		return err
	}
	if err = dst.stoppedVolume(ctx, appID, dest, mount, true, ""); err != nil {
		return err
	}
	srcHelper, err := c.volumeHelper(ctx, source.Instance.VolumeName, true)
	if err != nil {
		return err
	}
	defer srcHelper.remove(ctx, &err)
	dstHelper, err := dst.volumeHelper(ctx, dest.Instance.VolumeName, false)
	if err != nil {
		return err
	}
	defer dstHelper.remove(ctx, &err)

	empty, err := dstHelper.scan(ctx, nil, true)
	if err != nil || empty.entries != 1 {
		return errors.New("destination volume could not be confirmed empty")
	}
	if err = dst.stoppedVolume(ctx, appID, dest, mount, true, dstHelper.id); err != nil {
		return err
	}
	if err = c.stoppedVolume(ctx, appID, source, mount, false, srcHelper.id); err != nil {
		return err
	}
	const extract = "tar --extract --file=- --blocking-factor=1 --numeric-owner --same-owner --same-permissions --delay-directory-restore --xattrs --xattrs-include=* --acls"
	writer, err := dstHelper.exec(ctx, strings.Fields(extract), true)
	if err != nil {
		return err
	}
	defer writer.close()
	stream := bufio.NewWriterSize(writer.conn, 64<<10)
	expected, err := srcHelper.scan(ctx, stream, false)
	if err != nil {
		return err
	}
	if err = stream.Flush(); err != nil {
		return errors.New("volume transfer stream interrupted")
	}
	if err = writer.finish(ctx); err != nil {
		return fmt.Errorf("restore target volume: %w", err)
	}
	actual, err := dstHelper.scan(ctx, nil, false)
	if err != nil {
		return err
	}
	if actual != expected {
		return errors.New("copied volume contents or metadata differ from the source")
	}
	if err := dst.stoppedVolume(ctx, appID, dest, mount, true, dstHelper.id); err != nil {
		return err
	}
	return c.stoppedVolume(ctx, appID, source, mount, false, srcHelper.id)
}

type transferHelper struct {
	client *Client
	id     string
}

func (c *Client) volumeHelper(ctx context.Context, name string, readOnly bool) (*transferHelper, error) {
	if err := c.PreflightDeploymentVolume(ctx); err != nil {
		return nil, err
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, err
	}
	helperName := "runwake-volume-helper-" + hex.EncodeToString(nonce[:])
	caps := []string{"DAC_OVERRIDE"}
	if !readOnly {
		caps = append(caps, "CHOWN", "FOWNER", "FSETID", "SETFCAP")
	}
	mount := map[string]any{"Type": "volume", "Source": name, "Target": "/data", "ReadOnly": readOnly, "VolumeOptions": map[string]bool{"NoCopy": true}}
	host := map[string]any{
		"Mounts": []any{mount}, "NetworkMode": "none", "ReadonlyRootfs": true,
		"CapDrop": []string{"ALL"}, "CapAdd": caps, "SecurityOpt": []string{"no-new-privileges"},
		"AutoRemove": true, "PidsLimit": 16, "Memory": 64 << 20,
		"LogConfig": map[string]string{"Type": "none"},
	}
	body := map[string]any{
		"Image": volumeHelperImage, "StopSignal": "SIGKILL", "WorkingDir": "/data", "User": "0:0",
		"Entrypoint": []string{"/bin/sleep"}, "Cmd": []string{"86400"}, "HostConfig": host,
		"Labels": map[string]string{"io.runwake.volume-helper": "true"},
	}
	id, err := c.volumeCreateID(ctx, "/containers/create", url.Values{"name": {helperName}}, body)
	if err != nil {
		// The engine can create the helper before a cancellation or lost response.
		recovery, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		filter, _ := json.Marshal(map[string][]string{"name": {helperName}})
		var matches []ContainerSummary
		if listErr := c.getJSON(recovery, true, "/containers/json", url.Values{"all": {"1"}, "filters": {string(filter)}}, &matches); listErr != nil {
			return nil, fmt.Errorf("%w (could not check for temporary helper %s)", err, helperName)
		}
		for _, item := range matches {
			if fullContainerID(item.ID) && len(item.Names) == 1 && strings.TrimPrefix(item.Names[0], "/") == helperName && item.Labels["io.runwake.volume-helper"] == "true" {
				if cleanErr := c.removeUpdate(recovery, item.ID, false); cleanErr != nil {
					return nil, fmt.Errorf("%w (could not remove temporary helper %s)", err, helperName)
				}
			}
		}
		return nil, err
	}
	helper := &transferHelper{c, id}
	if err := c.StartContainer(ctx, id); err != nil {
		helper.remove(ctx, &err)
		return nil, err
	}
	return helper, nil
}

func (h *transferHelper) remove(parent context.Context, result *error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), 30*time.Second)
	defer cancel()
	if err := h.client.removeUpdate(ctx, h.id, true); err != nil {
		*result = errors.Join(*result, errors.New("could not remove temporary volume helper"))
	}
}

func (c *Client) volumeCreateID(ctx context.Context, resource string, query url.Values, body any) (string, error) {
	resp, err := c.updatePost(ctx, resource, query, body)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	var created struct{ ID string }
	if json.NewDecoder(resp.Body).Decode(&created) != nil || !fullContainerID(created.ID) {
		return "", errors.New("engine did not identify the volume helper operation")
	}
	return created.ID, nil
}

type volumeExec struct {
	h      *transferHelper
	id     string
	conn   io.ReadWriteCloser
	stop   func() bool
	stdout *volumeStdout
}

func (h *transferHelper) exec(ctx context.Context, cmd []string, stdin bool) (*volumeExec, error) {
	id, err := h.client.volumeCreateID(ctx, "/containers/"+h.id+"/exec", nil, map[string]any{"Cmd": cmd, "AttachStdin": stdin, "AttachStdout": true, "AttachStderr": true, "WorkingDir": "/data"})
	if err != nil {
		return nil, err
	}
	u := *h.client.baseURL
	u.Path = h.client.apiPath("/exec/" + id + "/start")
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), strings.NewReader(`{"Detach":false,"Tty":false}`))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "tcp")
	resp, err := h.client.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	conn, ok := resp.Body.(io.ReadWriteCloser)
	if resp.StatusCode != http.StatusSwitchingProtocols || !ok {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("engine did not open the volume transfer stream (HTTP %d)", resp.StatusCode)
	}
	v := &volumeExec{h: h, id: id, conn: conn, stdout: &volumeStdout{r: conn}}
	v.stop = context.AfterFunc(ctx, func() { _ = conn.Close() })
	return v, nil
}

func (v *volumeExec) close() { v.stop(); _ = v.conn.Close() }

func (v *volumeExec) finish(ctx context.Context) error {
	if _, err := io.Copy(io.Discard, v.stdout); err != nil || v.stdout.stderr {
		return errors.New("volume helper reported an archive error")
	}
	var state struct {
		Running  bool
		ExitCode *int
	}
	if err := v.h.client.getJSON(ctx, true, "/exec/"+url.PathEscape(v.id)+"/json", nil, &state); err != nil {
		return err
	}
	if state.Running || state.ExitCode == nil || *state.ExitCode != 0 {
		return errors.New("volume helper did not successfully finish")
	}
	return nil
}

func (h *transferHelper) scan(ctx context.Context, output io.Writer, empty bool) (volumeSummary, error) {
	args := []string{"tar", "--create", "--file=-", "--format=pax", "--sort=name", "--blocking-factor=1", "--numeric-owner", "--xattrs", "--xattrs-include=*", "--acls", "--pax-option=delete=atime,delete=ctime", "."}
	proc, err := h.exec(ctx, args, false)
	if err != nil {
		return volumeSummary{}, err
	}
	defer proc.close()
	sum, err := volumeArchive(proc.stdout, output, empty)
	if err != nil {
		return volumeSummary{}, err
	}
	return sum, proc.finish(ctx)
}
