package server

import (
	"context"
	"net/http"
	"time"

	"github.com/Doout/runwake/internal/storage"
)

type nfsAttachment struct {
	node   storage.Node
	action storage.Action
}

// A storage node must be pinned to both the selected connection and its live runtime.
func pinnedStorageNode(snapshot *storage.Snapshot, connectionID, runtimeID string) (storage.Node, bool) {
	var match storage.Node
	for _, node := range snapshot.Nodes {
		if node.ConnectionID != connectionID && node.RuntimeID != runtimeID {
			continue
		}
		if match.ID != "" || node.ID == "" || node.ConnectionID != connectionID || node.RuntimeID != runtimeID {
			return storage.Node{}, false
		}
		match = node
	}
	return match, match.ID != ""
}

func (a nfsAttachment) volume(snapshot *storage.Snapshot) (*storage.Volume, bool) {
	var match *storage.Volume
	for i := range snapshot.Volumes {
		v := &snapshot.Volumes[i]
		if v.Name != a.action.Name {
			continue
		}
		if match != nil || v.Node != a.node.ID || v.Profile != "nfs" {
			return nil, false
		}
		match = v
	}
	return match, true
}

func (s *Server) preflightNFS(ctx context.Context, w http.ResponseWriter, n deploymentNode, req deploymentRequest, excludeDeploymentID string) (nfsAttachment, bool) {
	var a nfsAttachment
	records, err := s.state.ListDeployments()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not check NFS attachments")
		return a, false
	}
	for _, d := range records {
		if d.ID != excludeDeploymentID && d.Status != "retired" && d.Spec.NFSVolume == req.NFSVolume {
			writeError(w, http.StatusConflict, "another deployment reserves this NFS volume")
			return a, false
		}
	}
	snapshot, status := s.storageSnapshot(ctx, nil)
	if snapshot == nil {
		writeStorageControllerError(w, status)
		return a, false
	}
	node, ok := pinnedStorageNode(snapshot, n.connection.ID, n.id)
	if !ok || snapshot.Busy {
		writeError(w, http.StatusConflict, "storage is busy or the runtime does not match a configured storage node")
		return a, false
	}
	a.node = node
	a.action = storage.Action{Action: "mount", Name: req.NFSVolume}
	v, valid := a.volume(snapshot)
	if req.NFSCreate {
		a.action = storage.Action{Action: "create", Name: req.NFSVolume, Node: node.ID, Schedule: req.NFSSchedule}
		valid = valid && v == nil && node.Available > 0
	} else {
		valid = valid && v != nil && v.State == "ready"
	}
	if !valid || a.action.Validate() != nil {
		writeError(w, http.StatusConflict, "the requested NFS volume is unavailable on this node")
		return a, false
	}
	return a, true
}

// Accept only the job returned by this POST. Another job, even a successful
// one for the same volume, cannot prove that this operation completed.
func (s *Server) runNFSJob(ctx context.Context, a nfsAttachment, action storage.Action) bool {
	snapshot, _ := s.storageSnapshot(ctx, &action)
	var jobID string
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for snapshot != nil && ctx.Err() == nil {
		node, ok := pinnedStorageNode(snapshot, a.node.ConnectionID, a.node.RuntimeID)
		v, valid := a.volume(snapshot)
		if !ok || node.ID != a.node.ID || !valid || v == nil || v.Job == nil || v.Job.Action != action.Action || v.Job.ID == "" || jobID != "" && jobID != v.Job.ID {
			return false
		}
		jobID = v.Job.ID
		switch v.Job.Status {
		case "succeeded":
			return v.State == "ready" && !snapshot.Busy
		case "running":
			select {
			case <-ctx.Done():
				return false
			case <-ticker.C:
				snapshot, _ = s.storageSnapshot(ctx, nil)
			}
		default:
			return false
		}
	}
	return false
}
