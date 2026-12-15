package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path"
	"regexp"
	"strings"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/storage"
	"github.com/Doout/runwake/internal/store"
)

var (
	deploymentName   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	deploymentImage  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,254}$`)
	deploymentEnvKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

type deploymentRequest struct {
	PublishRoute  bool              `json:"publish_route"`
	Name          string            `json:"name"`
	Image         string            `json:"image"`
	ConnectionID  string            `json:"connection_id"`
	HostPort      int               `json:"host_port"`
	ContainerPort int               `json:"container_port"`
	VolumePath    string            `json:"volume_path"`
	NFSVolume     string            `json:"nfs_volume"`
	NFSCreate     bool              `json:"nfs_create"`
	NFSSchedule   string            `json:"nfs_schedule"`
	Env           map[string]string `json:"env"`
}

func (r deploymentRequest) spec() (model.DeploymentSpec, error) {
	s := model.DeploymentSpec{Name: r.Name, Image: r.Image, HostPort: r.HostPort, ContainerPort: r.ContainerPort, VolumePath: r.VolumePath, Env: r.Env, NFSVolume: r.NFSVolume}
	switch {
	case !deploymentName.MatchString(r.Name):
		return s, errors.New("use a lowercase app name of up to 63 letters, digits and hyphens")
	case !deploymentImage.MatchString(r.Image) || strings.Contains(r.Image, "://"):
		return s, errors.New("enter a container image reference")
	case (r.HostPort == 0) != (r.ContainerPort == 0) || r.HostPort < 0 || r.ContainerPort < 0 || r.HostPort > 65535 || r.ContainerPort > 65535:
		return s, errors.New("provide both TCP ports between 1 and 65535")
	case r.VolumePath != "" && (!path.IsAbs(r.VolumePath) || r.VolumePath == "/" || path.Clean(r.VolumePath) != r.VolumePath || strings.ContainsAny(r.VolumePath, "\x00\r\n:") || len(r.VolumePath) > 512):
		return s, errors.New("use a clean absolute directory path for the persistent volume")
	case (r.NFSCreate || r.NFSVolume != "") && (!storage.ValidVolumeName(r.NFSVolume) || r.VolumePath == ""):
		return s, errors.New("provide a managed NFS volume name and container directory")
	case r.NFSSchedule != "" && (!r.NFSCreate || (storage.Action{Action: "schedule", Name: r.NFSVolume, Schedule: r.NFSSchedule}).Validate() != nil):
		return s, errors.New("choose off, hourly or daily only when creating an NFS volume")
	case len(r.Env) > 128:
		return s, errors.New("too many environment variables")
	}
	for k, v := range r.Env {
		if !deploymentEnvKey.MatchString(k) || strings.ContainsRune(v, '\x00') {
			return s, errors.New("invalid environment variable")
		}
	}
	return s, nil
}

type deploymentPlacementView struct {
	ConnectionID  string `json:"connection_id"`
	PlacementID   string `json:"placement_id"`
	ContainerID   string `json:"container_id"`
	ContainerName string `json:"container_name"`
	VolumeName    string `json:"volume_name"`
}

type deploymentResponse struct {
	Route *deploymentRouteView `json:"route,omitempty"`
	deploymentPlacementView
	ID            string                    `json:"id"`
	Name          string                    `json:"name"`
	Image         string                    `json:"image"`
	ImageDigest   string                    `json:"image_digest"`
	Status        string                    `json:"status"`
	Message       string                    `json:"message"`
	HostPort      int                       `json:"host_port"`
	ContainerPort int                       `json:"container_port"`
	VolumePath    string                    `json:"volume_path"`
	NFSVolume     string                    `json:"nfs_volume,omitempty"`
	Generation    int                       `json:"generation"`
	Pending       *deploymentPlacementView  `json:"pending,omitempty"`
	Retained      []deploymentPlacementView `json:"retained"`
}

func placementView(p model.DeploymentPlacement) deploymentPlacementView {
	return deploymentPlacementView{
		ConnectionID: p.ConnectionID, PlacementID: p.PlacementID,
		ContainerID: p.Instance.ContainerID, ContainerName: "runwake-" + p.PlacementID,
		VolumeName: p.Instance.VolumeName,
	}
}

func deploymentView(d model.Deployment) deploymentResponse {
	result := deploymentResponse{
		deploymentPlacementView: placementView(d.Placement), Route: recordedRouteView(d),
		ID: d.ID, Name: d.Spec.Name, Image: d.Spec.Image, ImageDigest: d.Placement.Instance.ImageDigest,
		Status: d.Status, Message: d.Message, Generation: d.Generation,
		HostPort: d.Spec.HostPort, ContainerPort: d.Spec.ContainerPort, VolumePath: d.Spec.VolumePath, NFSVolume: d.Spec.NFSVolume,
		Retained: make([]deploymentPlacementView, 0, len(d.Retained)),
	}
	for _, p := range d.Retained {
		result.Retained = append(result.Retained, placementView(p))
	}
	if d.Pending != nil {
		pending := placementView(*d.Pending)
		result.Pending = &pending
	}
	return result
}

func (s *Server) handleDeploymentList(w http.ResponseWriter, r *http.Request) {
	records, err := s.state.ListDeployments()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not read managed deployments")
		return
	}
	items := make([]deploymentResponse, 0, len(records))
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	for _, d := range records {
		v := deploymentView(d)
		s.verifyRouteView(ctx, d, &v)
		items = append(items, v)
	}
	response := map[string]any{"deployments": items}
	if s.managedRoutes != nil {
		response["routing"] = s.managedRoutes.options(s.state)
	}
	if s.backupStatusDir != "" {
		response["backups"] = listBackupStatus(s.backupStatusDir, time.Now())
	}
	if s.storageClient != nil {
		response["storage_enabled"] = true
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) deploymentRecord(w http.ResponseWriter, id string) (model.Deployment, bool) {
	d, err := s.state.GetDeployment(id, s.secrets)
	if errors.Is(err, os.ErrNotExist) {
		writeError(w, http.StatusNotFound, "managed deployment not found")
		return d, false
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not read managed deployment")
		return d, false
	}
	return d, true
}

type deploymentNode struct {
	connection model.Connection
	runtime    provider.DeploymentRuntime
	id         string
}

func deploymentEndpointKey(c model.Connection) string { return dockerTargetFingerprint(c) }

func (s *Server) deploymentNode(ctx context.Context, w http.ResponseWriter, id string) (deploymentNode, bool) {
	var n deploymentNode
	c, ok := s.state.GetConnection(id)
	if !ok {
		writeError(w, http.StatusNotFound, "connection not found")
		return n, false
	}
	if !directDocker(c) || !c.CanManageDocker() {
		writeError(w, http.StatusForbidden, "select a writable direct Docker or Podman connection")
		return n, false
	}
	p, err := s.factory.ProviderFor(c)
	if err != nil {
		writeError(w, http.StatusBadGateway, "could not open runtime connection")
		return n, false
	}
	rt, ok := p.(provider.DeploymentRuntime)
	if !ok {
		writeError(w, http.StatusUnprocessableEntity, "this runtime does not support managed deployments")
		return n, false
	}
	nodeID, err := rt.DeploymentNodeID(ctx)
	if err != nil || nodeID == "" {
		writeError(w, http.StatusBadGateway, "could not identify the runtime node")
		return n, false
	}
	return deploymentNode{c, rt, nodeID}, true
}

func (n deploymentNode) placement() model.DeploymentPlacement {
	return model.DeploymentPlacement{ConnectionID: n.connection.ID, PlacementID: store.NewID(""), NodeID: n.id, EndpointKey: deploymentEndpointKey(n.connection)}
}

func (s *Server) deploymentNodeCurrent(ctx context.Context, n deploymentNode) bool {
	c, ok := s.state.GetConnection(n.connection.ID)
	if !ok || !directDocker(c) || !c.CanManageDocker() || deploymentEndpointKey(c) != deploymentEndpointKey(n.connection) {
		return false
	}
	id, err := n.runtime.DeploymentNodeID(ctx)
	return err == nil && id == n.id
}

func (s *Server) saveDeployment(w http.ResponseWriter, d model.Deployment) bool {
	if err := s.state.SaveDeployment(d, s.secrets); err != nil {
		if errors.Is(err, store.ErrDeploymentNameInUse) {
			writeError(w, http.StatusConflict, "a managed deployment already uses this name")
			return false
		}
		writeError(w, http.StatusInternalServerError, "could not save deployment state; inspect the recorded placements before retrying")
		return false
	}
	return true
}

func (s *Server) deploymentFailure(w http.ResponseWriter, d model.Deployment, status, message string) {
	d.Status, d.Message = status, message
	if s.saveDeployment(w, d) {
		writeError(w, http.StatusBadGateway, message)
	}
}

// Require multiple consecutive ready observations, including for images without a HEALTHCHECK.
func readyDeployment(ctx context.Context, n deploymentNode, id string, p model.DeploymentPlacement) (model.DeploymentInstance, error) {
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	ready := 0
	for {
		i, err := n.runtime.InspectDeployment(ctx, id, p.PlacementID, p.Instance.ContainerID)
		if err != nil {
			return i, err
		}
		if i.ContainerID != p.Instance.ContainerID || i.ImageID != p.Instance.ImageID || i.Fingerprint != p.Instance.Fingerprint {
			return i, errors.New("deployment identity changed")
		}
		if i.Running && i.Ready {
			ready++
			if ready >= 3 {
				return i, nil
			}
		} else {
			ready = 0
		}
		select {
		case <-ctx.Done():
			return i, ctx.Err()
		case <-ticker.C:
		}
	}
}

func (s *Server) handleDeploymentCreate(w http.ResponseWriter, r *http.Request) {
	var req deploymentRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&req) != nil || decoder.Decode(new(any)) != io.EOF {
		writeError(w, http.StatusBadRequest, "invalid deployment request")
		return
	}
	spec, err := req.spec()
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if spec.NFSVolume != "" {
		if s.storageClient == nil {
			writeError(w, http.StatusNotFound, "storage management is disabled")
			return
		}
		if !validStorageMutation(w, r) {
			return
		}
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 20*time.Minute)
	defer cancel()
	n, ok := s.deploymentNode(ctx, w, req.ConnectionID)
	if !ok {
		return
	}
	release, ok := s.lockDeploymentMutation(w, n.connection)
	if !ok {
		return
	}
	defer release()
	if !s.deploymentNodeCurrent(ctx, n) {
		writeError(w, http.StatusConflict, "connection changed")
		return
	}
	if err = n.runtime.PreflightDeployment(ctx, spec); err != nil {
		writeError(w, http.StatusConflict, "target preflight failed; check the image reference, connection and published port")
		return
	}
	d := model.Deployment{ID: store.NewID("app"), Spec: spec, Placement: n.placement(), Generation: 1, Status: "preparing"}
	if req.PublishRoute {
		if s.managedRoutes == nil {
			writeError(w, 409, "Managed routing is unavailable")
			return
		}
		backend, scopeErr := s.managedRoutes.backend(n.connection, spec.HostPort)
		host := s.managedRoutes.hostname(spec.Name)
		if scopeErr != nil || host == "" {
			writeError(w, 400, "Choose a configured routing node, hostname and published port")
			return
		}
		if _, err = s.managedRoutes.get(ctx, host); !errors.Is(err, errManagedRouteMissing) {
			if err == nil || errors.Is(err, errManagedRouteConflict) {
				writeError(w, 409, "The hostname is already reserved")
			} else {
				writeError(w, 502, "Could not check hostname availability")
			}
			return
		}
		d.Status = "reserving"
		d.Route = &model.DeploymentRoute{Hostname: host, Intent: "reserve", TargetNode: backend.Node, TargetPort: backend.Port}
	}
	var attachment nfsAttachment
	if spec.NFSVolume != "" {
		// Keep public storage operations and other deployments out of the mount-to-start window.
		if !s.lockStorageMutation(w) {
			return
		}
		defer s.storageMutation.Unlock()
		attachment, ok = s.preflightNFS(ctx, w, n, req, "")
		if !ok {
			return
		}
	}
	if !s.saveDeployment(w, d) {
		return
	}
	if d.Route != nil {
		if err = s.setDeploymentClaim(ctx, &d, managedRouteBackend{}); err != nil {
			if errors.Is(err, errManagedRouteConflict) {
				d.Route = nil
				d.Status = "failed"
				d.Message = "The hostname is already reserved."
				if s.saveDeployment(w, d) {
					writeError(w, 409, d.Message)
				}
				return
			}
			s.deploymentFailure(w, d, "failed", "Could not confirm the Routebell reservation. The deployment has not started.")
			return
		}
		d.Status = "preparing"
		if !s.saveDeployment(w, d) {
			return
		}
	}
	if spec.NFSVolume != "" && (!s.deploymentNodeCurrent(ctx, n) || !s.runNFSJob(ctx, attachment, attachment.action)) {
		s.deploymentFailure(w, d, "failed", "Could not confirm the NFS mount. Check Storage and retire this deployment before retrying.")
		return
	}
	defer s.invalidateDockerRuntime(n.connection.ID)
	i, err := n.runtime.PrepareDeployment(ctx, d.ID, d.Placement.PlacementID, spec)
	d.Placement.Instance = i
	if err != nil || !validPrepared(i) {
		if i.ContainerID == "" {
			inventory, ok := n.runtime.(deploymentInventory)
			if !ok {
				s.deploymentFailure(w, d, "interrupted", "Could not verify whether preparation created a container. Inspect the recorded placement.")
				return
			}
			ids, inventoryErr := inventory.DeploymentContainerIDs(ctx, d.ID, nil)
			if inventoryErr != nil || len(ids) > 0 {
				s.deploymentFailure(w, d, "interrupted", "Preparation did not confirm a container ID. Inspect the recorded placement before retrying.")
				return
			}
		}
		s.deploymentFailure(w, d, "failed", "Could not prepare the image and stopped container. Inspect the recorded placement before retrying.")
		return
	}
	d.Status = "starting"
	d.Spec.ImageDigest = i.ImageDigest
	if !s.saveDeployment(w, d) {
		return
	}
	if !s.deploymentNodeCurrent(ctx, n) || inspectPlacement(ctx, n, d, d.Placement, false) != nil {
		s.deploymentFailure(w, d, "interrupted", "Target connection changed before start. Inspect the recorded placement.")
		return
	}
	if spec.NFSVolume != "" {
		check := storage.Action{Action: "check-mount", Name: spec.NFSVolume}
		if !s.runNFSJob(ctx, attachment, check) || !s.deploymentNodeCurrent(ctx, n) {
			s.deploymentFailure(w, d, "failed", "Could not verify the NFS mount on the target runtime. The container was not started.")
			return
		}
	}
	err = n.runtime.StartDeployment(ctx, d.ID, d.Placement.PlacementID, i.ContainerID)
	if err == nil {
		d.Placement.Instance, err = readyDeployment(ctx, n, d.ID, d.Placement)
		if err != nil {
			d.Placement.Instance = i
		}
	}
	if err != nil {
		cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), 45*time.Second)
		defer stop()
		if !s.confirmDeploymentStopped(cleanup, n, d.ID, d.Placement) {
			s.deploymentFailure(w, d, "interrupted", "Start did not complete. Inspect the recorded container and its restart policy.")
			return
		}
		s.deploymentFailure(w, d, "failed", "The app did not become ready. Its container is stopped and retained for inspection.")
		return
	}
	if !s.publishDeploymentRoute(ctx, w, &d, n) {
		return
	}
	d.Status = "running"
	if s.saveDeployment(w, d) {
		writeJSON(w, http.StatusCreated, deploymentView(d))
	}
}

func validPrepared(i model.DeploymentInstance) bool {
	return i.ContainerID != "" && i.Fingerprint != "" && i.ImageDigest != "" && i.ImageID != "" && !i.Running
}

func (s *Server) confirmDeploymentStopped(ctx context.Context, n deploymentNode, id string, p model.DeploymentPlacement) bool {
	if !s.deploymentNodeCurrent(ctx, n) {
		return false
	}
	if err := n.runtime.StopDeployment(ctx, id, p.PlacementID, p.Instance.ContainerID); err != nil {
		return false
	}
	i, err := n.runtime.InspectDeployment(ctx, id, p.PlacementID, p.Instance.ContainerID)
	return err == nil && !i.Running && i.RestartPolicy == "no" && i.Fingerprint == p.Instance.Fingerprint && i.ContainerID == p.Instance.ContainerID
}
