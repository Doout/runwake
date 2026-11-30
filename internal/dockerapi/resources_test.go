package dockerapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/model"
)

func TestResourceInventoryIncludesStoppedReferencesAndUnattachedResources(t *testing.T) {
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Errorf("unexpected Engine method %s", r.Method)
		}
		switch r.URL.Path {
		case "/version":
			_, _ = io.WriteString(w, `{"ApiVersion":"1.47"}`)
		case "/v1.47/images/json":
			if r.URL.Query().Get("all") != "true" {
				t.Errorf("all images must be requested, query %q", r.URL.RawQuery)
			}
			_, _ = io.WriteString(w, `[
				{"Id":"sha256:used","RepoTags":["app:z","app:a","app:a"],"Created":1770000000,"Size":8192,"Labels":{"private":"do-not-expose"}},
				{"Id":"sha256:unused","RepoTags":["<none>:<none>"],"Size":0}
			]`)
		case "/v1.47/volumes":
			_, _ = io.WriteString(w, `{"Volumes":[
				{"Name":"project_db","Driver":"local","Scope":"local","Mountpoint":"/host/do-not-expose","Options":{"password":"do-not-expose"},"Labels":{"com.docker.compose.project":"project","com.docker.compose.volume":"db","private":"do-not-expose"}},
				{"Name":"standalone","Driver":"local","Scope":"local"}
			],"Warnings":null}`)
		case "/v1.47/networks":
			_, _ = io.WriteString(w, `[
				{"Id":"active-id","Name":"shared","Driver":"bridge","Scope":"local","IPAM":{"Config":[{"Subnet":"do-not-expose"}]}},
				{"Id":"different-id","Name":"shared","Driver":"bridge","Scope":"local"},
				{"Id":"global-id","Name":"swarm","Driver":"overlay","Scope":"swarm"}
			]`)
		case "/v1.47/containers/json":
			if r.URL.Query().Get("all") != "true" {
				t.Errorf("stopped containers must be requested, query %q", r.URL.RawQuery)
			}
			_, _ = io.WriteString(w, `[
				{"Id":"container-id","Names":["/project-db-1"],"State":"exited","ImageID":"sha256:used","Command":"do-not-expose","Labels":{"com.docker.compose.project":"project","com.docker.compose.service":"db","private":"do-not-expose"},"Mounts":[{"Type":"volume","Name":"project_db","Source":"/host/do-not-expose"},{"Type":"volume","Name":"project_db"},{"Type":"bind","Name":"standalone"}],"NetworkSettings":{"Networks":{"shared":{"NetworkID":"active-id","IPAddress":"do-not-expose"}}}}
			]`)
		default:
			t.Errorf("unexpected Engine request %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer engine.Close()

	client, err := New(engine.URL, TLSMaterial{})
	if err != nil {
		t.Fatal(err)
	}
	inventory, err := client.ResourceInventory(context.Background(), "connection")
	if err != nil {
		t.Fatal(err)
	}
	if inventory.ConnectionID != "connection" || inventory.ObservedAt.IsZero() {
		t.Fatalf("unexpected inventory identity: %+v", inventory)
	}
	for _, collection := range []model.DockerResourceCollection{inventory.Images, inventory.Volumes, inventory.Networks} {
		if collection.Status != "complete" {
			t.Fatalf("unexpected collection status: %+v", collection)
		}
	}

	for _, item := range []model.DockerResource{
		findResource(t, inventory.Images, "sha256:used"),
		findResource(t, inventory.Volumes, "project_db"),
		findResource(t, inventory.Networks, "active-id"),
	} {
		if item.Usage != "referenced" || item.ReferenceCount != 1 || len(item.References) != 1 {
			t.Fatalf("expected one observed container for %s, got %+v", item.ID, item)
		}
		ref := item.References[0]
		if ref.Name != "project-db-1" || ref.State != "exited" || ref.ComposeProject != "project" || ref.ComposeService != "db" {
			t.Fatalf("unexpected stopped reference: %+v", ref)
		}
	}
	for _, item := range []model.DockerResource{
		findResource(t, inventory.Images, "sha256:unused"),
		findResource(t, inventory.Volumes, "standalone"),
		findResource(t, inventory.Networks, "different-id"),
	} {
		if item.Usage != "unused" || item.ReferenceCount != 0 {
			t.Fatalf("expected unused resource, got %+v", item)
		}
	}
	if item := findResource(t, inventory.Volumes, "project_db"); item.ComposeName != "db" {
		t.Fatalf("missing Compose resource name: %+v", item)
	}
	if item := findResource(t, inventory.Images, "sha256:used"); item.Name != "app:a" || len(item.Tags) != 2 || item.SizeBytes == nil || *item.SizeBytes != 8192 {
		t.Fatalf("unexpected image details: %+v", item)
	}
	if item := findResource(t, inventory.Networks, "global-id"); item.Usage != "unknown" {
		t.Fatalf("local Engine cannot verify usage of a Swarm-scoped network: %+v", item)
	}
	body, err := json.Marshal(inventory)
	if err != nil || strings.Contains(string(body), "do-not-expose") {
		t.Fatalf("resource response exposed an unlisted field: %s, error: %v", body, err)
	}
}

func TestResourceInventorySeparatesUnavailableListsFromUnknownUsage(t *testing.T) {
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/version":
			_, _ = io.WriteString(w, `{"ApiVersion":"1.47"}`)
		case "/v1.47/images/json":
			_, _ = io.WriteString(w, `[{"Id":"sha256:image"}]`)
		case "/v1.47/volumes":
			_, _ = io.WriteString(w, `{"Volumes":null,"Warnings":["driver warning"]}`)
		case "/v1.47/containers/json":
			_, _ = io.WriteString(w, `null`)
		default:
			http.Error(w, "do-not-expose", http.StatusServiceUnavailable)
		}
	}))
	defer engine.Close()

	client, err := New(engine.URL, TLSMaterial{})
	if err != nil {
		t.Fatal(err)
	}
	inventory, err := client.ResourceInventory(context.Background(), "connection")
	if err != nil {
		t.Fatal(err)
	}
	if inventory.Images.Status != "partial" || findResource(t, inventory.Images, "sha256:image").Usage != "unknown" {
		t.Fatalf("unavailable container evidence must leave image usage unknown: %+v", inventory.Images)
	}
	if inventory.Volumes.Status != "partial" || inventory.Networks.Status != "unavailable" {
		t.Fatalf("unexpected list statuses: volumes=%s networks=%s", inventory.Volumes.Status, inventory.Networks.Status)
	}
}

func TestResourceReadLimitsRowsAndReferences(t *testing.T) {
	array := "[" + strings.Repeat("{},", resourceListLimit) + "{}]"
	var rows int
	status := readResourceArray(json.NewDecoder(strings.NewReader(array)), false, func(_ resourceImage) { rows++ })
	if status != "partial" || rows != resourceListLimit {
		t.Fatalf("oversized list status=%s rows=%d", status, rows)
	}
	total := 0
	index := make(map[string]*resourceReferenceSet)
	for i := 0; i <= resourceReferenceLimit; i++ {
		if !indexResourceReference(index, "image", model.DockerResourceReference{ID: strconv.Itoa(i)}, &total) {
			t.Fatalf("unexpected collection edge limit at %d", i)
		}
	}
	if set := index["image"]; set.count != resourceReferenceLimit+1 || len(set.rows) != resourceReferenceLimit {
		t.Fatalf("reference set did not keep a bounded list and full count: %+v", set)
	}
	total = resourceEdgeLimit
	if indexResourceReference(index, "image", model.DockerResourceReference{ID: "overflow"}, &total) {
		t.Fatal("accepted reference beyond total edge limit")
	}
}

func findResource(t *testing.T, collection model.DockerResourceCollection, id string) model.DockerResource {
	t.Helper()
	for _, item := range collection.Items {
		if item.ID == id {
			return item
		}
	}
	t.Fatalf("resource %s absent from %+v", id, collection)
	return model.DockerResource{}
}
