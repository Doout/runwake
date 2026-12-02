package dockerapi

import "testing"

func TestRoutebellConfigurationDoesNotAssertSleep(t *testing.T) {
	inspect := ContainerInspect{}
	inspect.ID = "id"
	inspect.State.Status = "exited"
	inspect.State.ExitCode = 1
	inspect.Config.Labels = map[string]string{"io.routebell.lifecycle.group": "gallery", "io.routebell.lifecycle.idle-action": "pause"}
	w := dockerWorkload(ContainerSummary{}, inspect, "c", "c")
	if w.Docker.WakeManager != "routebell" || w.Docker.StopReason != "" || w.Severity != "error" {
		t.Fatalf("unexpected attribution: %+v", w)
	}
	delete(inspect.Config.Labels, "io.routebell.lifecycle.group")
	inspect.Config.Labels["io.routebell.lifecycle.member-idle-action"] = "other"
	w = dockerWorkload(ContainerSummary{}, inspect, "c", "c")
	if w.Docker.WakeManager != "" {
		t.Fatal("unknown action is not supported")
	}
}
