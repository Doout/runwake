package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"

	"github.com/Doout/runwake/internal/storage"
)

// NFS placements cannot use engine auto-restart. Reconcile only the recorded
// running placement, without re-creating the container or changing its route.
func (s *Server) handleDeploymentStart(w http.ResponseWriter, r *http.Request) {
	if s.storageClient == nil {
		writeError(w, http.StatusNotFound, "storage management is disabled")
		return
	}
	if !validStorageMutation(w, r) {
		return
	}
	var req struct {
		Generation  int    `json:"generation"`
		ContainerID string `json:"container_id"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
	dec.DisallowUnknownFields()
	if dec.Decode(&req) != nil || dec.Decode(new(any)) != io.EOF || req.Generation < 1 || req.ContainerID == "" {
		writeError(w, http.StatusBadRequest, "confirm the deployment generation and container ID")
		return
	}
	d, ok := s.deploymentRecord(w, r.PathValue("id"))
	if !ok {
		return
	}
	p := d.Placement
	if d.Spec.NFSVolume == "" || d.Status != "running" || d.Pending != nil || d.Generation != req.Generation || p.Instance.ContainerID != req.ContainerID {
		writeError(w, http.StatusConflict, "refresh and select a running NFS deployment")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	n, ok := s.deploymentNode(ctx, w, p.ConnectionID)
	if !ok {
		return
	}
	release, ok := s.lockDeploymentMutation(w, n.connection)
	if !ok {
		return
	}
	defer release()
	current, ok := s.deploymentRecord(w, d.ID)
	if !ok {
		return
	}
	if current.Placement != p || current.Generation != d.Generation || current.Status != d.Status || current.Pending != nil || current.Spec.NFSVolume != d.Spec.NFSVolume ||
		n.id != p.NodeID || deploymentEndpointKey(n.connection) != p.EndpointKey || !s.deploymentNodeCurrent(ctx, n) {
		writeError(w, http.StatusConflict, "deployment or connection changed")
		return
	}
	i, err := n.runtime.InspectDeployment(ctx, d.ID, p.PlacementID, req.ContainerID)
	if err != nil || i.RestartPolicy != "no" || inspectPlacement(ctx, n, current, p, i.Running) != nil {
		writeError(w, http.StatusConflict, "deployment configuration changed or container is not ready")
		return
	}
	if i.Running {
		writeJSON(w, http.StatusOK, map[string]bool{"started": false})
		return
	}
	if !s.lockStorageMutation(w) {
		return
	}
	defer s.storageMutation.Unlock()
	a, ok := s.preflightNFS(ctx, w, n, deploymentRequest{NFSVolume: d.Spec.NFSVolume}, d.ID)
	if !ok {
		return
	}
	check := storage.Action{Action: "check-mount", Name: d.Spec.NFSVolume}
	if !s.runNFSJob(ctx, a, a.action) || !s.runNFSJob(ctx, a, check) {
		writeError(w, http.StatusBadGateway, "could not verify the NFS mount")
		return
	}
	if !s.deploymentNodeCurrent(ctx, n) || inspectPlacement(ctx, n, current, p, false) != nil {
		writeError(w, http.StatusConflict, "deployment or connection changed before start")
		return
	}
	defer s.invalidateDockerRuntime(p.ConnectionID)
	if err = n.runtime.StartDeployment(ctx, d.ID, p.PlacementID, req.ContainerID); err == nil {
		_, err = readyDeployment(ctx, n, d.ID, p)
	}
	if err != nil {
		writeError(w, http.StatusBadGateway, "could not confirm the app started and became ready; inspect the recorded container")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"started": true})
}
