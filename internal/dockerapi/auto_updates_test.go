package dockerapi

import "testing"

func TestAutomaticUpdateWatchtowerOwnership(t *testing.T) {
	scoped := ContainerSummary{Image: "nickfedor/watchtower:1.24.1@sha256:example", State: "running",
		Labels: map[string]string{runwakeWorker: "true", watchtowerScope: "runwake-test"}}
	external := ContainerSummary{Image: "docker.io/containrrr/watchtower:latest", State: "running",
		Labels: map[string]string{watchtowerScope: "externally-defined"}}
	stopped := external
	stopped.State = "exited"
	for _, tt := range []struct {
		name, target string
		labels       map[string]string
		peers        []ContainerSummary
		blocked      bool
	}{
		{name: "no worker", target: "nginx:stable"},
		{name: "scoped Runwake worker", target: "nginx:stable", peers: []ContainerSummary{scoped}},
		{name: "known external worker", target: "nginx:stable", peers: []ContainerSummary{external}, blocked: true},
		{name: "stopped external worker", target: "nginx:stable", peers: []ContainerSummary{stopped}},
		{name: "explicit exclusion", target: "nginx:stable", labels: map[string]string{watchtowerEnable: "false"}, peers: []ContainerSummary{external}},
		{name: "ambiguous exclusion", target: "nginx:stable", labels: map[string]string{watchtowerEnable: "0"}, peers: []ContainerSummary{external}, blocked: true},
		{name: "external opt-in", target: "nginx:stable", labels: map[string]string{watchtowerEnable: "true"}, blocked: true},
		{name: "Watchtower worker", target: "ghcr.io/nicholas-fedor/watchtower:latest", blocked: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var v updateInspect
			v.ContainerInspect.Config.Image = tt.target
			v.ContainerInspect.Config.Labels = tt.labels
			if err := checkWatchtowerOwnership(v, hasExternalWatchtower(tt.peers)); (err != nil) != tt.blocked {
				t.Fatalf("blocked=%t, got %v", tt.blocked, err)
			}
		})
	}
}
