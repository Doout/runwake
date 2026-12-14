package server

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/Doout/runwake/internal/model"
)

type deploymentRouteView struct {
	Hostname string `json:"hostname"`
	Status   string `json:"status"`
}

func recordedRouteView(d model.Deployment) *deploymentRouteView {
	if d.Route == nil || d.Status == "retired" {
		return nil
	}
	status := "maintenance"
	if d.Status == "route_pending" || d.Route.Revision == "" || d.Route.Intent != "" {
		status = "pending"
	} else if d.Route.Node != "" {
		status = "pending"
		if d.Status == "running" {
			status = "active"
		}
	}
	return &deploymentRouteView{Hostname: d.Route.Hostname, Status: status}
}

var errRouteOwner = errors.New("route belongs to a different deployment")
var errRouteScope = errors.New("deployment no longer matches the configured route, node or port")
var errRouteClaim = errors.New("could not confirm the recorded Routebell claim")

func (s *Server) routeScope(d model.Deployment, c model.Connection) error {
	r := d.Route
	if r == nil || s.managedRoutes == nil || r.Hostname == "" || r.Hostname != s.managedRoutes.hostname(d.Spec.Name) {
		return errRouteScope
	}
	backend, err := s.managedRoutes.backend(c, d.Spec.HostPort)
	if err != nil || backend.Node != r.TargetNode || backend.Port != r.TargetPort ||
		((r.Node != "" || r.Port != 0) && (r.Node != backend.Node || r.Port != backend.Port)) {
		return errRouteScope
	}
	return nil
}

// Read back a mutation whose acknowledgement or subsequent local save may have been lost.
// Only the previously confirmed state and the durable intent belong to this operation.
func (s *Server) readDeploymentClaim(ctx context.Context, d *model.Deployment) error {
	r := d.Route
	record, err := s.managedRoutes.get(ctx, r.Hostname)
	if err != nil {
		return err
	}
	if record.Owner != d.ID {
		return errRouteOwner
	}
	if record.Hostname != r.Hostname || record.Revision == "" {
		return errRouteClaim
	}
	if record.Revision == r.Revision {
		if record.Node != r.Node || record.Port != r.Port {
			return errRouteClaim
		}
		return nil
	}
	switch r.Intent {
	case "reserve", "suspend":
		if record.Node != "" || record.Port != 0 {
			return errRouteClaim
		}
	case "retire_fence":
		// A delayed publish may have won its CAS before the retirement fence.
		if (record.Node != "" || record.Port != 0) && (record.Node != r.TargetNode || record.Port != r.TargetPort) {
			return errRouteClaim
		}
	case "publish":
		if record.Node != r.TargetNode || record.Port != r.TargetPort {
			return errRouteClaim
		}
	default:
		return errRouteClaim
	}
	r.Node, r.Port, r.Revision, r.Intent = record.Node, record.Port, record.Revision, ""
	return nil
}

func (s *Server) verifyRouteView(ctx context.Context, d model.Deployment, v *deploymentResponse) {
	if v.Route == nil {
		return
	}
	c, ok := s.state.GetConnection(d.Placement.ConnectionID)
	if ctx.Err() != nil || !ok || deploymentEndpointKey(c) != d.Placement.EndpointKey || s.routeScope(d, c) != nil || s.readDeploymentClaim(ctx, &d) != nil {
		v.Route.Status = "unavailable"
		return
	}
	v.Route = recordedRouteView(d)
}

func (s *Server) routeMoveTarget(ctx context.Context, d model.Deployment, src, dst deploymentNode) (managedRouteBackend, error) {
	if err := s.routeScope(d, src.connection); err != nil {
		return managedRouteBackend{}, err
	}
	if d.Route.Intent != "" || d.Route.Node != d.Route.TargetNode || d.Route.Port != d.Route.TargetPort || s.readDeploymentClaim(ctx, &d) != nil {
		return managedRouteBackend{}, errRouteClaim
	}
	return s.managedRoutes.backend(dst.connection, d.Spec.HostPort)
}

func (s *Server) setDeploymentClaim(ctx context.Context, d *model.Deployment, backend managedRouteBackend) error {
	r := d.Route
	record, err := s.managedRoutes.put(ctx, r.Hostname, d.ID, r.Revision, backend)
	if err != nil {
		return err
	}
	if record.Hostname != r.Hostname || record.Owner != d.ID || record.Revision == "" || record.Node != backend.Node || record.Port != backend.Port {
		return errRouteClaim
	}
	r.Revision, r.Node, r.Port, r.Intent = record.Revision, record.Node, record.Port, ""
	return nil
}

func (s *Server) suspendDeploymentRoute(ctx context.Context, w http.ResponseWriter, d *model.Deployment, src deploymentNode) bool {
	if err := s.routeScope(*d, src.connection); err == nil && s.readDeploymentClaim(ctx, d) == nil {
		d.Status = "suspending"
		d.Route.Intent = "suspend"
		if !s.saveDeployment(w, *d) {
			return false
		}
		if s.setDeploymentClaim(ctx, d, managedRouteBackend{}) == nil && s.readDeploymentClaim(ctx, d) == nil {
			return true
		}
	}
	if d.Pending != nil {
		d.Retained = append(d.Retained, *d.Pending)
		d.Pending = nil
	}
	s.deploymentFailure(w, *d, "route_pending", "Could not confirm that Routebell suspended and drained the route. Source remains running. Retry routing before moving again.")
	return false
}

func (s *Server) publishDeploymentRoute(ctx context.Context, w http.ResponseWriter, d *model.Deployment, n deploymentNode) bool {
	if d.Route == nil {
		return true
	}
	d.Status, d.Message = "route_pending", "The app is running. Route publication needs confirmation."
	if !s.saveDeployment(w, *d) {
		return false
	}
	if !s.deploymentNodeCurrent(ctx, n) || inspectPlacement(ctx, n, *d, d.Placement, true) != nil || s.routeScope(*d, n.connection) != nil || s.readDeploymentClaim(ctx, d) != nil {
		writeError(w, 502, d.Message)
		return false
	}
	r := d.Route
	if r.Node == r.TargetNode && r.Port == r.TargetPort {
		if r.Intent != "suspend" {
			r.Intent = ""
			d.Message = ""
			return true
		}
		// Fence a delayed suspension before declaring the source routable again.
		if s.setDeploymentClaim(ctx, d, managedRouteBackend{}) != nil || s.readDeploymentClaim(ctx, d) != nil {
			writeError(w, 502, d.Message)
			return false
		}
	}
	if r.Node != "" || r.Port != 0 {
		writeError(w, 409, "Route is assigned to another backend")
		return false
	}
	r.Intent = "publish"
	if !s.saveDeployment(w, *d) {
		return false
	}
	if s.setDeploymentClaim(ctx, d, managedRouteBackend{Node: r.TargetNode, Port: r.TargetPort}) != nil {
		writeError(w, 502, d.Message)
		return false
	}
	d.Message = ""
	return true
}

func (s *Server) handleDeploymentRouteRetry(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Generation int `json:"generation"`
	}
	if !decodeJSON(w, r, 1024, &body) {
		return
	}
	d, ok := s.deploymentRecord(w, r.PathValue("id"))
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 2*time.Minute)
	defer cancel()
	n, ok := s.deploymentNode(ctx, w, d.Placement.ConnectionID)
	if !ok {
		return
	}
	release, ok := s.lockDeploymentMutation(w, n.connection)
	if !ok {
		return
	}
	defer release()
	d, ok = s.deploymentRecord(w, d.ID)
	if !ok {
		return
	}
	if d.Status != "route_pending" || d.Generation != body.Generation || d.Route == nil || d.Pending != nil || d.Placement.ConnectionID != n.connection.ID {
		writeError(w, 409, "Refresh the deployment before retrying its route")
		return
	}
	if !s.publishDeploymentRoute(ctx, w, &d, n) {
		return
	}
	d.Status = "running"
	if s.saveDeployment(w, d) {
		writeJSON(w, 200, deploymentView(d))
	}
}

// Check the reservation before touching containers, including on a resumed retirement.
func (s *Server) holdRetirementRoute(ctx context.Context, w http.ResponseWriter, d *model.Deployment, n deploymentNode) bool {
	if d.Route == nil {
		return true
	}
	r := d.Route
	if s.routeScope(*d, n.connection) != nil {
		writeError(w, 409, errRouteScope.Error())
		return false
	}
	err := s.readDeploymentClaim(ctx, d)
	if r.Intent == "release" && (errors.Is(err, errManagedRouteMissing) || errors.Is(err, errRouteOwner)) {
		return true
	}
	if r.Revision == "" && r.Intent == "reserve" && errors.Is(err, errRouteOwner) {
		d.Route = nil
		return s.saveDeployment(w, *d)
	}
	if r.Revision == "" && r.Intent == "reserve" && errors.Is(err, errManagedRouteMissing) {
		// Acquire the reservation before releasing it so a delayed create cannot revive it.
		err = s.setDeploymentClaim(ctx, d, managedRouteBackend{})
	}
	if err != nil {
		writeError(w, 409, "Routebell could not confirm the reservation. Retirement is paused.")
		return false
	}
	if r.Node != "" || r.Intent == "publish" || r.Intent == "retire_fence" {
		if r.Intent == "publish" || r.Intent == "retire_fence" {
			r.Intent = "retire_fence"
		} else {
			r.Intent = "suspend"
		}
		if !s.saveDeployment(w, *d) {
			return false
		}
		if s.setDeploymentClaim(ctx, d, managedRouteBackend{}) != nil || s.readDeploymentClaim(ctx, d) != nil {
			writeError(w, 502, "Routebell did not confirm suspension. Retirement is paused.")
			return false
		}
	}
	return s.saveDeployment(w, *d)
}

func (s *Server) releaseRetirementRoute(ctx context.Context, w http.ResponseWriter, d *model.Deployment) bool {
	if d.Route == nil {
		return true
	}
	r := d.Route
	err := s.readDeploymentClaim(ctx, d)
	if r.Intent == "release" && (errors.Is(err, errManagedRouteMissing) || errors.Is(err, errRouteOwner)) {
		return true
	}
	if err != nil || r.Node != "" || r.Port != 0 {
		writeError(w, 409, "Could not verify the suspended route before release")
		return false
	}
	r.Intent = "release"
	if !s.saveDeployment(w, *d) {
		return false
	}
	if s.managedRoutes.delete(ctx, r.Hostname, d.ID, r.Revision) != nil {
		writeError(w, 502, "Route release is unconfirmed. Confirm retirement again to resume.")
		return false
	}
	return true
}
