package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/model"
)

// Exercise the deployment handlers with a revision-checking Routebell peer.
type deploymentRoutePeer struct {
	record       managedRouteRecord
	changes      int
	beforePut    func(managedRouteBackend) int
	afterPut     func(managedRouteBackend) int
	beforeDelete func()
}

func attachDeploymentRoutes(t *testing.T, s *Server, d *model.Deployment) *deploymentRoutePeer {
	t.Helper()
	p := new(deploymentRoutePeer)
	c := &managedRoutesClient{suffix: "apps.example.test", prefix: "rw-", portMin: 18000, portMax: 18099, nodes: map[string]managedRouteNode{}}
	for _, n := range s.state.ListConnections() {
		c.nodes[n.ID] = managedRouteNode{alias: n.ID, createdAt: n.CreatedAt, endpointKey: deploymentEndpointKey(n)}
	}
	c.client = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		w := httptest.NewRecorder()
		host := strings.TrimPrefix(r.URL.Path, "/v1/routes/")
		if r.Method != http.MethodGet {
			var in struct {
				Owner    string `json:"owner"`
				Revision string `json:"expected_revision"`
				managedRouteBackend
			}
			if json.NewDecoder(r.Body).Decode(&in) != nil {
				t.Fatal("invalid route request")
			}
			if in.Revision != p.record.Revision || (p.record.Owner != "" && in.Owner != p.record.Owner) {
				w.WriteHeader(http.StatusConflict)
				return w.Result(), nil
			}
			if r.Method == http.MethodDelete {
				if p.beforeDelete != nil {
					p.beforeDelete()
				}
				if p.record.Node != "" {
					t.Fatal("released active route")
				}
				p.record = managedRouteRecord{}
				w.WriteHeader(http.StatusNoContent)
				return w.Result(), nil
			}
			if p.beforePut != nil {
				if code := p.beforePut(in.managedRouteBackend); code != 0 {
					w.WriteHeader(code)
					return w.Result(), nil
				}
			}
			p.changes++
			p.record = managedRouteRecord{Hostname: host, Owner: in.Owner, Revision: strconv.Itoa(p.changes), managedRouteBackend: in.managedRouteBackend}
			if p.afterPut != nil {
				if code := p.afterPut(in.managedRouteBackend); code != 0 {
					w.WriteHeader(code)
					return w.Result(), nil
				}
			}
		}
		if p.record.Hostname != host {
			w.WriteHeader(http.StatusNotFound)
		} else {
			writeJSON(w, 200, p.record)
		}
		return w.Result(), nil
	})}
	s.managedRoutes = c
	if d != nil {
		d.Spec.HostPort, d.Spec.ContainerPort = 18080, 80
		node := d.Placement.ConnectionID
		host := c.hostname(d.Spec.Name)
		d.Route = &model.DeploymentRoute{Hostname: host, Node: node, Port: 18080, Revision: "initial", TargetNode: node, TargetPort: 18080}
		p.record = managedRouteRecord{Hostname: host, Owner: d.ID, Revision: "initial", managedRouteBackend: managedRouteBackend{Node: node, Port: 18080}}
		if err := s.state.SaveDeployment(*d, s.secrets); err != nil {
			t.Fatal(err)
		}
	}
	return p
}

func callDeploymentRoute(s *Server, method, path, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "/api/v1/deployments"+path, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer admin")
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w
}

func TestDeploymentRouteCreateReservesBeforeStart(t *testing.T) {
	t.Parallel()
	f := newDeploymentMoveFixture(t, "")
	p := attachDeploymentRoutes(t, f.s, nil)
	p.beforePut = func(b managedRouteBackend) int {
		switch b.Node {
		case "":
			if f.dst.instance.ContainerID != "" || f.dst.starts != 0 {
				t.Error("reservation after container preparation")
			}
		case "dst":
			if !f.dst.instance.Ready || f.dst.starts != 1 {
				t.Error("published before readiness")
			}
		default:
			t.Errorf("unexpected node %q", b.Node)
		}
		return 0
	}
	p.afterPut = func(managedRouteBackend) int { return 502 } // Lost responses must reconcile via GET.
	body := `{"name":"new","image":"app","host_port":18080,"container_port":80,"connection_id":"dst","publish_route":true}`
	w := callDeploymentRoute(f.s, "POST", "", body)
	if w.Code != 201 || !strings.Contains(w.Body.String(), `"hostname":"rw-new.apps.example.test","status":"active"`) || p.changes != 2 {
		t.Fatalf("create %d %s", w.Code, w.Body.String())
	}
	if w := callDeploymentRoute(f.s, "POST", "", body); w.Code != 409 || p.changes != 2 {
		t.Fatalf("duplicate claim %d %s", w.Code, w.Body.String())
	}
}

func TestDeploymentRoutePublishRetryKeepsSoleWriter(t *testing.T) {
	t.Parallel()
	f := newDeploymentMoveFixture(t, "/data")
	p := attachDeploymentRoutes(t, f.s, &f.d)
	p.beforePut = func(b managedRouteBackend) int {
		if b.Node == "" && (f.src.stops != 0 || f.dst.starts != 0) {
			t.Error("source stopped before suspension")
		}
		if b.Node == "dst" {
			stored, err := f.s.state.GetDeployment(f.d.ID, f.s.secrets)
			if err != nil || stored.Status != "route_pending" || stored.Placement.ConnectionID != "dst" || stored.Pending != nil || f.src.instance.Running || !f.dst.instance.Ready {
				t.Error("destination was not recorded before publish")
			}
			return 503
		}
		return 0
	}
	w := f.request("", f.approval(t))
	if w.Code != 502 || p.record.Node != "" || f.src.starts != 0 || f.src.instance.Running || !f.dst.instance.Running {
		t.Fatalf("publish failure %d %s", w.Code, w.Body.String())
	}
	if w := f.request("/preview", `{"connection_id":"src"}`); w.Code != 409 {
		t.Fatal("second move allowed")
	}
	p.beforePut = nil
	if w := callDeploymentRoute(f.s, "POST", "/managed/route/retry", `{"generation":1}`); w.Code != 409 {
		t.Fatal("accepted stale generation")
	}
	f.dst.instance.Fingerprint = "drift"
	if w := callDeploymentRoute(f.s, "POST", "/managed/route/retry", `{"generation":2}`); w.Code != 502 || p.record.Node != "" {
		t.Fatal("published drifted placement")
	}
	f.dst.instance.Fingerprint = "dst-fingerprint"
	if w := callDeploymentRoute(f.s, "POST", "/managed/route/retry", `{"generation":2}`); w.Code != 200 || p.record.Node != "dst" || f.src.stops != 1 || f.dst.starts != 1 {
		t.Fatalf("retry %d %s", w.Code, w.Body.String())
	}
}

func TestDeploymentRouteUnconfirmedSuspendKeepsSource(t *testing.T) {
	t.Parallel()
	f := newDeploymentMoveFixture(t, "")
	p := attachDeploymentRoutes(t, f.s, &f.d)
	p.beforePut = func(managedRouteBackend) int { return 409 }
	if w := f.request("", f.approval(t)); w.Code != 502 || f.src.stops != 0 || f.dst.starts != 0 {
		t.Fatalf("unconfirmed suspension %d %s", w.Code, w.Body.String())
	}
	p.beforePut = nil
	if w := callDeploymentRoute(f.s, "POST", "/managed/route/retry", `{"generation":1}`); w.Code != 200 || p.changes != 2 || p.record.Node != "src" {
		t.Fatalf("source retry %d %s", w.Code, w.Body.String())
	}
}

func TestDeploymentRoutePreviewChecksOwnedRevision(t *testing.T) {
	t.Parallel()
	f := newDeploymentMoveFixture(t, "")
	p := attachDeploymentRoutes(t, f.s, &f.d)
	body := f.approval(t)
	p.record.Revision = "superseded"
	if w := f.request("", body); w.Code != 409 || f.src.stops != 0 || f.dst.instance.ContainerID != "" {
		t.Fatalf("stale route accepted %d", w.Code)
	}
	p.record.Owner = "another-app"
	if w := f.request("/preview", `{"connection_id":"dst"}`); w.Code != 409 {
		t.Fatal("accepted foreign owner")
	}
	w := callDeploymentRoute(f.s, "GET", "", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"status":"unavailable"`) {
		t.Fatal(w.Body.String())
	}
}

func TestDeploymentRouteRetireFencesPendingPublication(t *testing.T) {
	t.Parallel()
	f := newRetirementFixture(t)
	p := attachDeploymentRoutes(t, f.s, &f.d)
	f.d.Status = "route_pending"
	f.d.Route.Intent = "publish"
	f.d.Route.Node, f.d.Route.Port = "", 0
	p.record.managedRouteBackend = managedRouteBackend{}
	f.save(t)
	p.beforePut = func(b managedRouteBackend) int {
		if b.Node != "" || len(f.actions) > 0 {
			t.Fatal("retirement did not fence pending publication first")
		}
		return 0
	}
	p.beforeDelete = func() {
		if len(f.actions) != 4 {
			t.Fatal("route released before all removals")
		}
	}
	if w := f.retire(confirmRetire); w.Code != 200 || p.changes != 1 || p.record.Hostname != "" {
		t.Fatalf("retire %d %s", w.Code, w.Body.String())
	}
}

func TestDeploymentRouteRollbackPublishesOnlySafeSource(t *testing.T) {
	for _, tc := range []struct {
		name     string
		copyFail bool
	}{{"copy failure", true}, {"uncertain writes", false}} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f := newDeploymentMoveFixture(t, "/data")
			p := attachDeploymentRoutes(t, f.s, &f.d)
			if tc.copyFail {
				f.src.copyErr = errRouteClaim
			} else {
				f.dst.startErr = errRouteClaim
			}
			w := f.request("", f.approval(t))
			if w.Code != 502 || (p.record.Node == "src") != tc.copyFail || f.dst.instance.Running || f.src.instance.Running != tc.copyFail {
				t.Fatalf("rollback %d route=%s", w.Code, p.record.Node)
			}
		})
	}
}

func TestDeploymentRetirementLeavesForeignClaimAndContainersAlone(t *testing.T) {
	f := newRetirementFixture(t)
	p := attachDeploymentRoutes(t, f.s, &f.d)
	p.record.Owner = "other"
	if w := f.retire(confirmRetire); w.Code != 409 || len(f.actions) != 0 || p.changes != 0 || p.record.Owner != "other" {
		t.Fatalf("retirement crossed ownership boundary: %d %s", w.Code, w.Body.String())
	}
}

func TestDeploymentRouteMoveAndRetireVolume(t *testing.T) {
	t.Parallel()
	f := newDeploymentMoveFixture(t, "/data")
	peer := attachDeploymentRoutes(t, f.s, &f.d)
	host := peer.record.Hostname
	var targetVolume string
	f.src.onCopy = func(src, dst model.DeploymentPlacement) {
		if f.src.instance.Running || f.dst.instance.Running || peer.record.Node != "" || peer.record.Hostname != host ||
			src.Instance.VolumeName != "original-data" || dst.Instance.VolumeName == "" {
			t.Fatal("volume copy requires two stopped placements under the suspended hostname")
		}
		targetVolume = dst.Instance.VolumeName
	}
	peer.beforePut = func(b managedRouteBackend) int {
		switch peer.changes {
		case 0:
			if b.Node != "" || !f.src.instance.Running || f.src.stops != 0 {
				t.Fatal("move must suspend before stopping the source")
			}
		case 1:
			if b.Node != "dst" || b.Port != 18080 || targetVolume == "" || !f.dst.instance.Ready || f.src.instance.Running {
				t.Fatal("move published before copy and destination readiness")
			}
		case 2:
			if b.Node != "" || !f.dst.instance.Running || f.dst.stops != 0 {
				t.Fatal("retirement must suspend before stopping the destination")
			}
		default:
			t.Fatalf("unexpected route mutation %+v", b)
		}
		return 0
	}
	if w := f.request("", f.approval(t)); w.Code != 200 {
		t.Fatalf("move %d %s", w.Code, w.Body.String())
	}
	w := callDeploymentRoute(f.s, http.MethodGet, "", "")
	var list struct {
		Deployments []deploymentResponse `json:"deployments"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &list) != nil || len(list.Deployments) != 1 {
		t.Fatalf("list %d %s", w.Code, w.Body.String())
	}
	d := list.Deployments[0]
	if d.Status != "running" || d.ConnectionID != "dst" || d.Generation != 2 || d.VolumeName != targetVolume ||
		d.Route == nil || d.Route.Hostname != host || d.Route.Status != "active" || peer.record.Hostname != host || peer.record.Node != "dst" ||
		len(d.Retained) != 1 || d.Retained[0].VolumeName != "original-data" || d.Retained[0].ConnectionID != "src" {
		t.Fatalf("unexpected routed placement %+v", d)
	}
	released := false
	peer.beforeDelete = func() {
		if f.src.instance.ContainerID != "" || f.dst.instance.ContainerID != "" || peer.record.Node != "" || peer.record.Hostname != host {
			t.Fatal("released the hostname before both containers were removed")
		}
		released = true
	}
	w = callDeploymentRoute(f.s, http.MethodPost, "/managed/retire", `{"name":"test","generation":2}`)
	if w.Code != 200 || !released || peer.record.Hostname != "" || !strings.Contains(w.Body.String(), targetVolume) || !strings.Contains(w.Body.String(), "original-data") {
		t.Fatalf("retire %d %s", w.Code, w.Body.String())
	}
}
