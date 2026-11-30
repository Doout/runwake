package imageregistry

import (
	"context"
	"net/http"
	"testing"
)

func TestLinuxServerAliasUsesGHCR(t *testing.T) {
	id := running()
	id.Reference = "lscr.io/linuxserver/ardour:latest"
	child := imageManifest(id.ConfigID)
	childDigest := digest([]byte(child))
	c := New()
	calls := 0
	c.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Method != http.MethodGet || r.URL.Scheme != "https" || r.URL.Host != "ghcr.io" {
			t.Fatalf("unexpected request %s %v", r.Method, r.URL)
		}
		if r.URL.Path == "/token" {
			if r.Header.Get("Authorization") != "" || r.URL.Query().Get("scope") != "repository:linuxserver/ardour:pull" {
				t.Fatal("expected an anonymous, repository-scoped token request")
			}
			return response(http.StatusOK, `{"token":"anonymous"}`), nil
		}
		if r.Header.Get("Authorization") != "Bearer anonymous" {
			t.Fatal("missing registry token")
		}
		switch r.URL.Path {
		case "/v2/linuxserver/ardour/manifests/latest":
			return response(http.StatusOK, imageIndex(platformEntry("linux", "amd64", childDigest))), nil
		case "/v2/linuxserver/ardour/manifests/" + childDigest:
			return response(http.StatusOK, child), nil
		default:
			t.Fatalf("unexpected path %s", r.URL.Path)
			return nil, nil
		}
	})
	got := c.Check(context.Background(), "host", id)
	if got.Status != "current" || got.Reference != id.Reference || got.RegistryHost != "ghcr.io" || got.RegistryID != id.ConfigID || calls != 3 {
		t.Fatalf("got %+v after %d requests", got, calls)
	}
}

func TestLinuxServerAliasScope(t *testing.T) {
	for _, ref := range []string{
		"lscr.io/other/ardour:latest",
		"lscr.io/linuxserver:latest",
		"lscr.io/linuxserver/:latest",
		"lscr.io/linuxserver/nested/ardour:latest",
		"lscr.io/linuxserver-extra/ardour:latest",
		"lscr.io.invalid/linuxserver/ardour:latest",
		"lscr.io:443/linuxserver/ardour:latest",
	} {
		if _, ok := parseReference(ref); ok {
			t.Errorf("accepted %q", ref)
		}
	}
}
