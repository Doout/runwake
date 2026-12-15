package server

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

type deploymentPreview struct {
	Route              *deploymentRouteView `json:"route,omitempty"`
	routeRevision      string
	routeTarget        managedRouteBackend
	Token              string    `json:"token"`
	ImageDigest        string    `json:"image_digest"`
	SourceConnectionID string    `json:"source_connection_id"`
	TargetConnectionID string    `json:"target_connection_id"`
	VolumePath         string    `json:"volume_path"`
	ExpiresAt          time.Time `json:"expires_at"`
	sourcePlacement    string
	generation         int
	targetKey          string
	targetNodeID       string
}

func inspectPlacement(ctx context.Context, n deploymentNode, d model.Deployment, p model.DeploymentPlacement, running bool) error {
	if n.id != p.NodeID || deploymentEndpointKey(n.connection) != p.EndpointKey {
		return errors.New("source endpoint changed")
	}
	i, err := n.runtime.InspectDeployment(ctx, d.ID, p.PlacementID, p.Instance.ContainerID)
	if err != nil || i.ContainerID != p.Instance.ContainerID || i.ImageID != p.Instance.ImageID || i.ImageDigest != p.Instance.ImageDigest || i.Fingerprint != p.Instance.Fingerprint || i.VolumeName != p.Instance.VolumeName {
		return errors.New("source container or configuration changed")
	}
	if i.Running != running || running && !i.Ready || !running && i.RestartPolicy != "no" {
		return errors.New("source is not in the expected runtime state")
	}
	if err = n.runtime.CheckDeployment(ctx, d.ID, p.PlacementID, p.Instance.ContainerID, d.Spec); err != nil {
		return errors.New("source configuration no longer matches this deployment")
	}
	return nil
}

type deploymentInventory interface {
	DeploymentContainerIDs(ctx context.Context, appID string, recordedIDs []string) ([]string, error)
}

// Inventory catches alternate connections to the source daemon and unexpected copies
// already running at a previous destination.
func verifyMoveDestination(ctx context.Context, dst deploymentNode, d model.Deployment) error {
	inventory, ok := dst.runtime.(deploymentInventory)
	if !ok {
		return errors.New("target cannot inventory deployment placements")
	}
	ids, err := inventory.DeploymentContainerIDs(ctx, d.ID, []string{d.Placement.Instance.ContainerID})
	if err != nil {
		return errors.New("could not inventory target placements")
	}
	for _, id := range ids {
		if id == d.Placement.Instance.ContainerID {
			return errors.New("target resolves to the current source node")
		}
		var retained *model.DeploymentPlacement
		for _, placement := range d.Retained {
			if placement.NodeID == dst.id && placement.Instance.ContainerID == id {
				retained = &placement
				break
			}
		}
		if retained == nil {
			return errors.New("target contains an unrecorded deployment container")
		}
		observed, err := dst.runtime.InspectDeployment(ctx, d.ID, retained.PlacementID, id)
		if err != nil || observed.Running || observed.RestartPolicy != "no" || observed.Fingerprint != retained.Instance.Fingerprint {
			return errors.New("a retained target container has changed or is running")
		}
	}
	return nil
}

func (s *Server) movePreflight(ctx context.Context, w http.ResponseWriter, d model.Deployment, target string) (deploymentNode, deploymentNode, bool) {
	var zero deploymentNode
	if d.Spec.NFSVolume != "" {
		writeError(w, http.StatusConflict, "NFS volumes are bound to their storage node and cannot move")
		return zero, zero, false
	}
	if d.Status != "running" || d.Pending != nil {
		writeError(w, http.StatusConflict, "only a running managed deployment can move")
		return zero, zero, false
	}
	src, ok := s.deploymentNode(ctx, w, d.Placement.ConnectionID)
	if !ok {
		return zero, zero, false
	}
	dst, ok := s.deploymentNode(ctx, w, target)
	if !ok {
		return zero, zero, false
	}
	if src.id == dst.id || mutationEndpoint(src.connection) == mutationEndpoint(dst.connection) {
		writeError(w, http.StatusConflict, "select a different runtime node")
		return zero, zero, false
	}
	if err := verifyMoveDestination(ctx, dst, d); err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return zero, zero, false
	}
	if err := inspectPlacement(ctx, src, d, d.Placement, true); err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return zero, zero, false
	}
	if d.Spec.VolumePath != "" {
		if _, ok := src.runtime.(provider.DeploymentVolumeTransfer); !ok {
			writeError(w, http.StatusUnprocessableEntity, "source runtime does not support volume transfer")
			return zero, zero, false
		}
	}
	if err := dst.runtime.PreflightDeployment(ctx, d.Spec); err != nil {
		writeError(w, http.StatusConflict, "target runtime preflight failed")
		return zero, zero, false
	}
	return src, dst, true
}

func (s *Server) handleDeploymentPreview(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConnectionID string `json:"connection_id"`
	}
	if !decodeJSON(w, r, 1024, &body) {
		return
	}
	d, ok := s.deploymentRecord(w, r.PathValue("id"))
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	src, dst, ok := s.movePreflight(ctx, w, d, body.ConnectionID)
	if !ok {
		return
	}
	preview := deploymentPreview{Token: store.NewID("move"), ExpiresAt: time.Now().UTC().Add(5 * time.Minute), ImageDigest: d.Spec.ImageDigest, SourceConnectionID: src.connection.ID, TargetConnectionID: dst.connection.ID, VolumePath: d.Spec.VolumePath, sourcePlacement: d.Placement.PlacementID, generation: d.Generation, targetKey: deploymentEndpointKey(dst.connection), targetNodeID: dst.id}
	if d.Route != nil {
		preview.Route = recordedRouteView(d)
		preview.routeRevision = d.Route.Revision
		target, err := s.routeMoveTarget(ctx, d, src, dst)
		if err != nil {
			writeError(w, 409, err.Error())
			return
		}
		preview.routeTarget = target
	}
	s.deploymentPreviews.Store(d.ID, preview)
	writeJSON(w, http.StatusOK, preview)
}

func (s *Server) handleDeploymentMove(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Token string `json:"token"`
	}
	if !decodeJSON(w, r, 1024, &body) {
		return
	}
	id := r.PathValue("id")
	value, ok := s.deploymentPreviews.Load(id)
	if !ok {
		writeError(w, http.StatusConflict, "preview the move again")
		return
	}
	approval := value.(deploymentPreview)
	if body.Token != approval.Token || !time.Now().Before(approval.ExpiresAt) {
		writeError(w, http.StatusConflict, "move approval is stale")
		return
	}
	d, ok := s.deploymentRecord(w, id)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 30*time.Minute)
	defer cancel()
	src, dst, ok := s.movePreflight(ctx, w, d, approval.TargetConnectionID)
	if !ok {
		return
	}
	release, ok := s.lockDeploymentMutation(w, src.connection)
	if !ok {
		return
	}
	defer release()
	releaseTarget, ok := s.lockDeploymentMutation(w, dst.connection)
	if !ok {
		return
	}
	defer releaseTarget()
	d, ok = s.deploymentRecord(w, id)
	if !ok {
		return
	}
	if d.Status != "running" || d.Pending != nil || d.Generation != approval.generation || d.Placement.PlacementID != approval.sourcePlacement || d.Spec.ImageDigest != approval.ImageDigest || dst.id != approval.targetNodeID || deploymentEndpointKey(dst.connection) != approval.targetKey || !time.Now().Before(approval.ExpiresAt) || !s.deploymentPreviews.CompareAndDelete(id, approval) {
		writeError(w, http.StatusConflict, "the move preview is stale")
		return
	}
	if !s.deploymentNodeCurrent(ctx, src) || !s.deploymentNodeCurrent(ctx, dst) || verifyMoveDestination(ctx, dst, d) != nil || inspectPlacement(ctx, src, d, d.Placement, true) != nil {
		writeError(w, http.StatusConflict, "source or target changed; preview the move again")
		return
	}
	if d.Route != nil {
		target, err := s.routeMoveTarget(ctx, d, src, dst)
		if err != nil || d.Route.Revision != approval.routeRevision || target != approval.routeTarget {
			writeError(w, 409, "Route changed; preview the move again")
			return
		}
	}
	defer s.invalidateDockerRuntime(src.connection.ID)
	defer s.invalidateDockerRuntime(dst.connection.ID)
	s.moveDeployment(ctx, w, d, src, dst, approval.routeTarget)
}

func (s *Server) moveDeployment(ctx context.Context, w http.ResponseWriter, d model.Deployment, src, dst deploymentNode, target managedRouteBackend) {
	p := dst.placement()
	d.Pending = &p
	d.Status, d.Message = "staging", ""
	if !s.saveDeployment(w, d) {
		return
	}
	i, err := dst.runtime.PrepareDeployment(ctx, d.ID, p.PlacementID, d.Spec)
	p.Instance = i
	if err != nil || !validPrepared(i) || i.ImageID != d.Placement.Instance.ImageID || i.ImageDigest != d.Placement.Instance.ImageDigest {
		s.failBeforeStop(w, d, "Target preparation failed or produced a different image build.")
		return
	}
	// Save the container ID before the helper image pulls, which may take several minutes.
	if !s.saveDeployment(w, d) {
		return
	}
	if d.Spec.VolumePath != "" {
		for _, n := range []deploymentNode{src, dst} {
			preflight, ok := n.runtime.(provider.DeploymentVolumePreflight)
			if !ok || preflight.PreflightDeploymentVolume(ctx) != nil {
				s.failBeforeStop(w, d, "The volume transfer helper could not be prepared on both nodes.")
				return
			}
		}
	}
	if !s.deploymentNodeCurrent(ctx, src) || !s.deploymentNodeCurrent(ctx, dst) || inspectPlacement(ctx, src, d, d.Placement, true) != nil || inspectPlacement(ctx, dst, d, p, false) != nil {
		s.failBeforeStop(w, d, "Source or staged target changed before cutover.")
		return
	}
	if d.Route != nil && !s.suspendDeploymentRoute(ctx, w, &d, src) {
		return
	}
	d.Status = "stopping"
	if !s.saveDeployment(w, d) {
		return
	}
	if !s.confirmDeploymentStopped(ctx, src, d.ID, d.Placement) {
		s.restoreDeployment(ctx, w, d, src, dst, false, "Source stop could not be confirmed.")
		return
	}
	if d.Spec.VolumePath != "" {
		d.Status = "copying"
		if !s.saveDeployment(w, d) {
			return
		}
		transfer := src.runtime.(provider.DeploymentVolumeTransfer)
		if err = transfer.CopyDeploymentVolume(ctx, dst.runtime, d.ID, d.Placement, p, d.Spec.VolumePath); err != nil {
			s.restoreDeployment(ctx, w, d, src, dst, false, "Volume copy failed.")
			return
		}
	}
	if !s.deploymentNodeCurrent(ctx, src) || !s.deploymentNodeCurrent(ctx, dst) || inspectPlacement(ctx, src, d, d.Placement, false) != nil || inspectPlacement(ctx, dst, d, p, false) != nil {
		s.restoreDeployment(ctx, w, d, src, dst, false, "Source or target changed before activation.")
		return
	}
	d.Status = "activating"
	if !s.saveDeployment(w, d) {
		return
	}
	err = dst.runtime.StartDeployment(ctx, d.ID, p.PlacementID, i.ContainerID)
	if err == nil {
		var active model.DeploymentInstance
		active, err = readyDeployment(ctx, dst, d.ID, p)
		if err == nil {
			p.Instance = active
		}
	}
	if err != nil {
		s.restoreDeployment(ctx, w, d, src, dst, true, "Target failed to become ready.")
		return
	}
	if !s.deploymentNodeCurrent(ctx, src) || !s.deploymentNodeCurrent(ctx, dst) || inspectPlacement(ctx, src, d, d.Placement, false) != nil {
		s.restoreDeployment(ctx, w, d, src, dst, true, "Source or target changed during activation.")
		return
	}
	d.Placement.Instance.Running, d.Placement.Instance.Ready = false, false
	d.Placement.Instance.RestartPolicy = "no"
	d.Retained = append(d.Retained, d.Placement)
	d.Placement = p
	d.Pending = nil
	d.Generation++
	if d.Route != nil {
		d.Route.TargetNode, d.Route.TargetPort = target.Node, target.Port
		if !s.publishDeploymentRoute(ctx, w, &d, dst) {
			return
		}
	}
	d.Status = "running"
	if s.saveDeployment(w, d) {
		writeJSON(w, http.StatusOK, deploymentView(d))
	}
}

func (s *Server) failBeforeStop(w http.ResponseWriter, d model.Deployment, msg string) {
	if d.Pending != nil {
		d.Retained = append(d.Retained, *d.Pending)
		d.Pending = nil
	}
	s.deploymentFailure(w, d, "running", msg+" Source cutover did not begin. Inspect any retained target resources before retrying.")
}

func (s *Server) restoreDeployment(parent context.Context, w http.ResponseWriter, d model.Deployment, src, dst deploymentNode, targetStartAttempted bool, reason string) {
	d.Status = "rolling_back"
	if !s.saveDeployment(w, d) {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), 3*time.Minute)
	defer cancel()
	// A failed start can still have launched a writer before the client observed the failure.
	if !s.confirmDeploymentStopped(ctx, dst, d.ID, *d.Pending) {
		s.deploymentFailure(w, d, "interrupted", reason+" Verify that the target is stopped with restart disabled before restoring the source.")
		return
	}
	if targetStartAttempted && d.Spec.VolumePath != "" {
		s.deploymentFailure(w, d, "interrupted", reason+" Target is stopped. Inspect both volumes for writes and choose the authoritative copy before restarting a single placement.")
		return
	}
	if !s.deploymentNodeCurrent(ctx, src) {
		s.deploymentFailure(w, d, "interrupted", reason+" Source connection changed. Inspect both recorded placements.")
		return
	}
	p := d.Placement
	i, err := src.runtime.InspectDeployment(ctx, d.ID, p.PlacementID, p.Instance.ContainerID)
	if err != nil || inspectPlacement(ctx, src, d, d.Placement, i.Running) != nil {
		s.deploymentFailure(w, d, "interrupted", reason+" Target is stopped. Verify source identity and configuration before restoring it.")
		return
	}
	// Start also reinstates the managed restart policy if stopping changed it before returning an error.
	err = src.runtime.StartDeployment(ctx, d.ID, p.PlacementID, p.Instance.ContainerID)
	if err == nil {
		_, err = readyDeployment(ctx, src, d.ID, p)
	}
	if err != nil {
		s.deploymentFailure(w, d, "interrupted", reason+" Target is stopped. Inspect source readiness and restart policy.")
		return
	}
	d.Retained = append(d.Retained, *d.Pending)
	d.Pending = nil
	if !s.publishDeploymentRoute(ctx, w, &d, src) {
		return
	}
	s.deploymentFailure(w, d, "running", reason+" Source restored and ready. Staged target retained.")
}
