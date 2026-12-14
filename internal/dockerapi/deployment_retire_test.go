package dockerapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestDeploymentRetirementDockerAPI(t *testing.T) {
	const app, placement = "app_test", "placement_test"
	id, drifted, unrelated := strings.Repeat("a", 64), strings.Repeat("b", 64), strings.Repeat("c", 64)
	volume := deploymentVolumeName(placement)
	labels := map[string]string{deploymentLabel: app, placementLabel: placement}
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/version":
			_, _ = fmt.Fprint(w, `{"ApiVersion":"1.55"}`)
		case r.Method == http.MethodGet && r.URL.Path == "/v1.55/containers/json":
			if r.URL.Query().Get("all") != "1" {
				t.Errorf("retirement must inventory stopped containers: %s", r.URL)
			}
			_ = json.NewEncoder(w).Encode([]ContainerSummary{{ID: id, Labels: labels}, {ID: drifted}, {ID: unrelated}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1.55/volumes":
			_ = json.NewEncoder(w).Encode(map[string]any{"Volumes": []deploymentVolumeInfo{{Name: volume, Labels: labels, Driver: "local", Scope: "local"}}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1.55/containers/"+id+"/json":
			_, _ = fmt.Fprintf(w, `{"Id":%q,"Config":{"Labels":{"io.runwake.deployment":%q,"io.runwake.placement":%q}},"HostConfig":{"RestartPolicy":{"Name":"no"}},"State":{"Running":false,"Status":"exited"}}`, id, app, placement)
		case r.Method == http.MethodDelete && r.URL.Path == "/v1.55/containers/"+id:
			if query := r.URL.Query(); query.Get("v") != "0" || query.Has("force") {
				t.Errorf("retirement must preserve volumes and use non-forced removal: %s", r.URL)
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unplanned API request %s %s", r.Method, r.URL)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(engine.Close)
	c, err := New(engine.URL, TLSMaterial{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	ids, err := c.DeploymentContainerIDs(ctx, app, []string{drifted})
	if err != nil || !slices.Equal(ids, []string{id, drifted}) {
		t.Fatalf("retirement inventory = %v, %v", ids, err)
	}
	if found, err := c.DeploymentVolumeForRetirement(ctx, app, placement); err != nil || found != volume {
		t.Fatalf("owned volume = %q, %v", found, err)
	}
	if _, err := c.DeploymentVolumeForRetirement(ctx, "another-app", placement); err == nil {
		t.Fatal("retirement accepted another app's volume")
	}
	if err := c.RemoveDeployment(ctx, app, placement, id); err != nil {
		t.Fatal(err)
	}
}
