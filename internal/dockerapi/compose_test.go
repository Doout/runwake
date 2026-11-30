package dockerapi

import (
	"errors"
	"fmt"
	"slices"
	"testing"
)

func composeFixture(i int, project, service, state, deps string) ContainerSummary {
	return ContainerSummary{
		ID: fmt.Sprintf("%064x", i), Names: []string{fmt.Sprintf("/%s-%d", service, i)}, State: state,
		Labels: map[string]string{"com.docker.compose.project": project, "com.docker.compose.service": service, "com.docker.compose.depends_on": deps},
	}
}

func TestComposePlanScopeOrderAndRevision(t *testing.T) {
	stack := []ContainerSummary{
		composeFixture(1, "p", "web", "running", "db:service_healthy:false"),
		composeFixture(2, "p", "db", "running", ""), composeFixture(3, "p", "db", "running", ""),
		composeFixture(4, "p", "job", "running", ""), composeFixture(5, "prod", "web", "running", ""),
		composeFixture(6, "p", "inactive", "exited", ""),
	}
	stack[3].Labels["com.docker.compose.oneoff"] = "True"
	plan := func(conn, service, action string) ComposePlan {
		p, err := buildComposePlan(stack, conn, "p", service, action)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	start := plan("a", "", "restart")
	if len(start.Targets) != 4 || start.Targets[0].Service != "db" || start.Targets[1].Service != "db" || start.Targets[2].Status != "skipped" || start.Targets[3].Service != "web" {
		t.Fatalf("restart: %#v", start)
	}
	slices.Reverse(stack)
	if start.Revision != plan("a", "", "restart").Revision {
		t.Fatal("engine ordering affected revision")
	}
	if start.Revision == plan("b", "", "restart").Revision {
		t.Fatal("connection omitted from revision")
	}
	stop := plan("a", "", "stop")
	if stop.Targets[len(stop.Targets)-1].Service != "db" {
		t.Fatalf("stop: %#v", stop.Targets)
	}
	service := plan("a", "web", "start")
	if len(service.Targets) != 1 || service.Targets[0].Status != "skipped" {
		t.Fatalf("service: %#v", service)
	}
	stack[0].State = "paused"
	if start.Revision == plan("a", "", "restart").Revision {
		t.Fatal("state omitted from revision")
	}
}

func TestComposePlanBlocksCyclesAndLargeScopes(t *testing.T) {
	stack := []ContainerSummary{composeFixture(1, "p", "api", "running", "db"), composeFixture(2, "p", "db", "running", "api"), composeFixture(3, "p", "worker", "running", "api"), composeFixture(4, "p", "independent", "running", "")}
	p, err := buildComposePlan(stack, "local", "p", "", "restart")
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range p.Targets {
		if (target.Status == "blocked") != (target.Service != "independent") {
			t.Fatalf("target: %#v", target)
		}
	}
	for i := 5; i <= 129; i++ {
		stack = append(stack, composeFixture(i, "p", "extra", "running", ""))
	}
	if _, err = buildComposePlan(stack, "local", "p", "", "stop"); !errors.Is(err, ErrComposeScopeLimit) {
		t.Fatalf("expected scope limit, got %v", err)
	}
}
