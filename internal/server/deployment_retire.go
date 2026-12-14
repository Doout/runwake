package server

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

func (s *Server) handleDeploymentRetire(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name       string `json:"name"`
		Generation int    `json:"generation"`
	}
	if !decodeJSON(w, r, 1024, &req) {
		return
	}
	if req.Name == "" || req.Generation < 1 {
		writeError(w, 400, "confirm the deployment name and generation")
		return
	}
	d, ok := s.deploymentRecord(w, r.PathValue("id"))
	if !ok {
		return
	}
	if req.Name != d.Spec.Name || req.Generation != d.Generation {
		writeError(w, 409, "deployment name or generation changed; refresh and confirm again")
		return
	}
	if d.Status == "retired" {
		writeDeploymentRetired(w, d)
		return
	}
	if d.Pending != nil || (d.Status != "running" && d.Status != "failed" && d.Status != "route_pending" && d.Status != "retiring") {
		writeError(w, 409, "deployment has an unfinished operation; inspect its placements before retiring it")
		return
	}
	placements := deploymentPlacements(d)
	if ((d.Status == "running" || d.Status == "route_pending") && d.Placement.Instance.ContainerID == "") || !distinctRetirementPlacements(placements) {
		writeError(w, 409, "deployment has incomplete or conflicting placement records; inspect them before retiring it")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	nodes := make(map[string]deploymentNode)
	locked := make(map[dockerMutationEndpoint]bool)
	for _, p := range placements {
		if _, opened := nodes[p.ConnectionID]; opened {
			continue
		}
		n, opened := s.deploymentNode(ctx, w, p.ConnectionID)
		if !opened {
			return
		}
		if _, supported := n.runtime.(provider.DeploymentRetirementRuntime); !supported {
			writeError(w, 422, "this runtime cannot check placements for retirement")
			return
		}
		key := mutationEndpoint(n.connection)
		if locked[key] {
			release, acquired := s.lockDeploymentConnection(w, n.connection.ID)
			if !acquired {
				return
			}
			defer release()
		} else {
			release, acquired := s.lockDeploymentMutation(w, n.connection)
			if !acquired {
				return
			}
			defer release()
			locked[key] = true
		}
		nodes[p.ConnectionID] = n
	}
	current, ok := s.deploymentRecord(w, d.ID)
	if !ok {
		return
	}
	if current.Spec.Name != req.Name || current.Generation != req.Generation || current.Status != d.Status || current.Pending != nil || current.Placement != d.Placement || !slices.Equal(current.Retained, d.Retained) {
		writeError(w, 409, "deployment placements changed; refresh and confirm again")
		return
	}
	d = current
	present, err := s.retirementInventory(ctx, d.ID, nodes, placements)
	if err != nil {
		writeError(w, 409, err.Error())
		return
	}
	for index, p := range placements {
		n := nodes[p.ConnectionID]
		if p.Instance.ContainerID == "" {
			rt := n.runtime.(provider.DeploymentRetirementRuntime)
			name, volumeErr := rt.DeploymentVolumeForRetirement(ctx, d.ID, p.PlacementID)
			if volumeErr != nil || (name != "" && (d.Spec.VolumePath == "" || p.Instance.VolumeName != "" && p.Instance.VolumeName != name)) {
				writeError(w, 409, "could not verify the data volume for an incomplete placement; inspect it before retiring the app")
				return
			}
			if name != "" {
				placements[index].Instance.VolumeName = name
			}
			continue
		}
		if !present[p.Instance.ContainerID] && d.Status == "retiring" {
			continue
		}
		if !present[p.Instance.ContainerID] || verifyRetirementPlacement(ctx, n, d, p, index != 0) != nil {
			writeError(w, 409, "deployment container, configuration or retained state changed; inspect its placements")
			return
		}
	}
	if d.Status != "retiring" || d.Placement != placements[0] || !slices.Equal(d.Retained, placements[1:]) {
		d.Placement, d.Retained = placements[0], placements[1:]
		d.Status, d.Message = "retiring", "Retirement in progress. Confirm again to resume if interrupted."
		if !s.saveDeployment(w, d) {
			return
		}
	}
	if !s.holdRetirementRoute(ctx, w, &d, nodes[d.Placement.ConnectionID]) {
		return
	}
	s.deploymentPreviews.Delete(d.ID)
	for id := range nodes {
		defer s.invalidateDockerRuntime(id)
	}
	for index, p := range placements {
		if !present[p.Instance.ContainerID] {
			continue
		}
		if !s.removeRetirementPlacement(ctx, nodes[p.ConnectionID], d, p, index != 0) {
			s.deploymentFailure(w, d, "retiring", "Retirement paused. Inspect the recorded placements and confirm retirement again to resume.")
			return
		}
	}
	remaining, err := s.retirementInventory(ctx, d.ID, nodes, placements)
	if err != nil || len(remaining) != 0 {
		s.deploymentFailure(w, d, "retiring", "Could not confirm that all managed containers are removed. Inspect the recorded placements before retrying.")
		return
	}
	if !s.releaseRetirementRoute(ctx, w, &d) {
		return
	}
	d.Status, d.Message = "retired", ""
	d.Spec.Env = nil
	d.Placement.Instance.Running, d.Placement.Instance.Ready = false, false
	if s.saveDeployment(w, d) {
		writeDeploymentRetired(w, d)
	}
}

func distinctRetirementPlacements(placements []model.DeploymentPlacement) bool {
	ids, placementIDs := make(map[string]bool), make(map[string]bool)
	for _, p := range placements {
		i := p.Instance
		if p.ConnectionID == "" || p.NodeID == "" || p.EndpointKey == "" || p.PlacementID == "" || placementIDs[p.PlacementID] {
			return false
		}
		placementIDs[p.PlacementID] = true
		if i.ContainerID == "" {
			if i.Fingerprint != "" || i.Running || i.Ready {
				return false
			}
			continue
		}
		if i.Fingerprint == "" || i.ImageID == "" || i.ImageDigest == "" || ids[i.ContainerID] {
			return false
		}
		ids[i.ContainerID] = true
	}
	return true
}

func (s *Server) retirementInventory(ctx context.Context, id string, nodes map[string]deploymentNode, placements []model.DeploymentPlacement) (map[string]bool, error) {
	byNode := make(map[string][]string)
	for _, p := range placements {
		n := nodes[p.ConnectionID]
		if n.id != p.NodeID || deploymentEndpointKey(n.connection) != p.EndpointKey {
			return nil, errors.New("a recorded placement's runtime node changed")
		}
		if p.Instance.ContainerID != "" {
			byNode[n.id] = append(byNode[n.id], p.Instance.ContainerID)
		}
	}
	present := make(map[string]bool)
	for _, n := range nodes {
		if !s.deploymentNodeCurrent(ctx, n) {
			return nil, errors.New("a recorded connection changed during retirement")
		}
		recorded := byNode[n.id]
		rt := n.runtime.(provider.DeploymentRetirementRuntime)
		ids, err := rt.DeploymentContainerIDs(ctx, id, recorded)
		if err != nil {
			return nil, errors.New("could not verify the runtime's deployment containers")
		}
		for _, containerID := range ids {
			if !slices.Contains(recorded, containerID) {
				return nil, errors.New("an unrecorded deployment container exists; inspect it before retiring the app")
			}
			present[containerID] = true
		}
	}
	return present, nil
}

func verifyRetirementPlacement(ctx context.Context, n deploymentNode, d model.Deployment, p model.DeploymentPlacement, stopped bool) error {
	want := p.Instance
	i, err := n.runtime.InspectDeployment(ctx, d.ID, p.PlacementID, want.ContainerID)
	if err != nil || i.ContainerID != want.ContainerID || i.ImageID != want.ImageID || i.ImageDigest != want.ImageDigest || i.Fingerprint != want.Fingerprint || i.VolumeName != want.VolumeName || (stopped && i.Running) {
		return errors.New("placement identity or runtime state changed")
	}
	spec := d.Spec
	spec.ImageDigest = want.ImageDigest
	return n.runtime.CheckDeployment(ctx, d.ID, p.PlacementID, want.ContainerID, spec)
}

func (s *Server) removeRetirementPlacement(ctx context.Context, n deploymentNode, d model.Deployment, p model.DeploymentPlacement, stopped bool) bool {
	if !s.deploymentNodeCurrent(ctx, n) || verifyRetirementPlacement(ctx, n, d, p, stopped) != nil {
		return false
	}
	if err := n.runtime.StopDeployment(ctx, d.ID, p.PlacementID, p.Instance.ContainerID); err != nil {
		return false
	}
	if !s.deploymentNodeCurrent(ctx, n) || verifyRetirementPlacement(ctx, n, d, p, true) != nil {
		return false
	}
	return n.runtime.RemoveDeployment(ctx, d.ID, p.PlacementID, p.Instance.ContainerID) == nil
}

func writeDeploymentRetired(w http.ResponseWriter, d model.Deployment) {
	volumes := make([]map[string]string, 0, 1+len(d.Retained))
	for _, p := range deploymentPlacements(d) {
		if p.Instance.VolumeName != "" {
			volumes = append(volumes, map[string]string{"connection_id": p.ConnectionID, "volume_name": p.Instance.VolumeName})
		}
	}
	writeJSON(w, 200, map[string]any{"id": d.ID, "name": d.Spec.Name, "generation": d.Generation, "status": "retired", "retained_volumes": volumes})
}
