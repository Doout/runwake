package imageregistry

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestStableReleaseTagSelection(t *testing.T) {
	for _, tc := range []struct{ current, published, want string }{
		{"v2", "v2.99.9 v3-rc.1 V4 v8-alpine 9 v3", "v3"},
		{"v2", "v2.2 v2.999.999", ""},
		{"v2", "v3.1.0 v3.2 v3 v3.2.8", "v3.2.8"},
		{"v2.1", "v2.1.99 v2.2.3", "v2.2.3"},
		{"v2.1.0", "v2.1.3 v2.1.10 v2.1.100-beta v2.2.0-alpine", "v2.1.10"},
		{"2.0.0", "v3.0.0 2.0.1", "2.0.1"},
		{"3.19", "20260805 2025.10 3.22.2 3.22 3.21.8 202601", "3.22.2"},
		{"v2", "v2026.1.0 v20260805", ""},
		{"2025.1", "2026.2 20260805 202604 3.2", "2026.2"},
		{"v2.1", "v02.2 v2.03 v2.1.2.1 v2.1.2", ""},
		{"latest", "v3", ""}, {"v2-alpine", "v3", ""},
	} {
		t.Run(tc.current+"_"+tc.want, func(t *testing.T) {
			current, ok := parseReleaseTag(tc.current)
			var got string
			if ok {
				tags := make(releaseTags)
				for _, raw := range strings.Fields(tc.published) {
					tags.observe(raw)
				}
				got = tags.newer(current)
			}
			if got != tc.want {
				t.Errorf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestRegistryReleasePaginationAndCoalescing(t *testing.T) {
	c := New()
	id := running()
	id.Reference = "ghcr.io/org/app:v2"
	manifest := imageManifest(id.ConfigID)
	hash := digest([]byte(manifest))
	var pages, tokens atomic.Int32
	c.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != "ghcr.io" {
			t.Errorf("unexpected host %s", r.URL)
		}
		if r.URL.Path == "/token" {
			tokens.Add(1)
			return response(200, `{"token":"scoped"}`), nil
		}
		if r.Header.Get("Authorization") != "Bearer scoped" {
			t.Error("incorrect token")
		}
		switch r.URL.Path {
		case "/v2/org/app/manifests/v2", "/v2/org/app/manifests/v1.0.0", "/v2/org/app/manifests/v3.1.0":
			return response(200, imageIndex(platformEntry("linux", "amd64", hash))), nil
		case "/v2/org/app/manifests/" + hash:
			return response(200, manifest), nil
		case "/v2/org/app/tags/list":
			pages.Add(1)
			if r.URL.Query().Get("last") == "" {
				res := response(200, `{"name":"org/app","tags":["v2","v2.1"]}`)
				res.Header.Set("Link", `</v2/org/app/tags/list?n=1000&last=v2.1>; rel="next"`)
				return res, nil
			}
			if r.URL.Query().Get("last") != "v2.1" {
				t.Errorf("incorrect cursor %s", r.URL)
			}
			return response(200, `{"name":"org/app","tags":["v3","v3.1.0","v9-rc.1"]}`), nil
		default:
			t.Errorf("unexpected request %s", r.URL)
			return response(404, ""), nil
		}
	})
	ctx := context.Background()
	// A single exact-tag lookup reuses its scoped token for discovery.
	if got := c.Check(ctx, "host", id); got.Status != "current" || got.NewerTag != "v3.1.0" || tokens.Load() != 1 {
		t.Fatal(got, tokens.Load())
	}
	// Different tags, connections and containers share the public repository list.
	id.Reference = "ghcr.io/org/app:v1.0.0"
	var group sync.WaitGroup
	for range 8 {
		group.Add(1)
		go func() {
			defer group.Done()
			got := c.Check(ctx, "host2", id)
			if got.Status != "current" || got.NewerTag != "v3.1.0" {
				t.Error(got)
			}
		}()
	}
	group.Wait()
	if pages.Load() != 2 {
		t.Fatalf("made %d tag page calls", pages.Load())
	}
	id.ConfigID = ""
	got := c.Check(ctx, "host", id)
	if got.Status != "unknown" || got.NewerTag != "v3.1.0" {
		t.Fatal(got)
	}
}

func TestReleaseDiscoveryBoundaries(t *testing.T) {
	for _, scenario := range []string{"429", "untrusted link", "page cap", "partial positive"} {
		t.Run(scenario, func(t *testing.T) {
			id := running()
			id.Reference = "image:v2"
			c := New()
			manifest := imageManifest(id.ConfigID)
			hash := digest([]byte(manifest))
			pages := 0
			c.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
				if r.URL.Host == "auth.docker.io" {
					return response(200, `{"token":"scoped"}`), nil
				}
				if r.URL.Host != "registry-1.docker.io" {
					t.Fatalf("unexpected host %s", r.URL)
				}
				switch r.URL.Path {
				case "/v2/library/image/manifests/v2", "/v2/library/image/manifests/" + hash:
					if r.URL.Path == "/v2/library/image/manifests/v2" {
						return response(200, imageIndex(platformEntry("linux", "amd64", hash))), nil
					}
					return response(200, manifest), nil
				case "/v2/library/image/manifests/v3":
					if scenario != "page cap" {
						t.Fatalf("unexpected alias probe %s", r.URL)
					}
					return response(200, imageIndex(platformEntry("linux", "amd64", hash))), nil
				case "/v2/library/image/tags/list":
					pages++
					if scenario == "429" || (scenario == "partial positive" && pages > 1) {
						return response(429, ""), nil
					}
					res := response(200, `{"name":"library/image","tags":["v2.9"]}`)
					if scenario == "partial positive" {
						res = response(200, `{"name":"library/image","tags":["v4"]}`)
					}
					link := fmt.Sprintf(`</v2/library/image/tags/list?last=cursor%d>; rel="next"`, pages)
					if scenario == "untrusted link" {
						link = `<https://other.example/path?last=x>; rel="next"`
					}
					res.Header.Set("Link", link)
					return res, nil
				default:
					t.Fatalf("unexpected request %s", r.URL)
					return nil, nil
				}
			})
			got := c.Check(context.Background(), "host", id)
			want := ""
			if scenario == "page cap" {
				want = "v3"
				if pages != maxTagPages {
					t.Fatal(pages)
				}
			}
			if scenario == "partial positive" {
				want = "v4"
			}
			if got.NewerTag != want || got.Status != "current" || got.RunningID != id.ConfigID || got.RegistryID != id.ConfigID {
				t.Fatal(got)
			}
			if scenario == "429" && c.cooldown["registry-1.docker.io"].IsZero() {
				t.Fatal("rate limit ignored")
			}
		})
	}
}

func TestUpdateRequiresConfirmedReleaseAndLivePlatformDigest(t *testing.T) {
	c := New()
	id := running()
	id.Reference = "lscr.io/linuxserver/app:v1"
	id.ObservedID = id.ConfigID
	confirmed := digest([]byte("original target"))
	current := confirmed
	platform := "amd64"
	c.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != "ghcr.io" {
			t.Fatalf("wrong registry %s", r.URL.Host)
		}
		old := imageManifest(id.ConfigID)
		next := imageManifest(current)
		switch r.URL.Path {
		case "/token":
			return response(200, `{"token":"pull"}`), nil
		case "/v2/linuxserver/app/tags/list":
			return response(200, `{"name":"linuxserver/app","tags":["v1","v2"]}`), nil
		case "/v2/linuxserver/app/manifests/v1":
			return response(200, imageIndex(platformEntry("linux", "amd64", digest([]byte(old))))), nil
		case "/v2/linuxserver/app/manifests/v2":
			return response(200, imageIndex(platformEntry("linux", platform, digest([]byte(next))))), nil
		case "/v2/linuxserver/app/manifests/" + digest([]byte(old)):
			return response(200, old), nil
		case "/v2/linuxserver/app/manifests/" + digest([]byte(next)):
			return response(200, next), nil
		default:
			t.Fatalf("unverified registry target %s", r.URL)
		}
		return nil, nil
	})
	ctx := context.Background()
	if got := c.Check(ctx, "host", id); got.NewerTag != "v2" || got.NewerTagImageID != confirmed {
		t.Fatal(got)
	}
	wantManifest := digest([]byte(imageManifest(confirmed)))
	ref, manifest, err := c.ResolveUpdate(ctx, "host", id, "v2", confirmed)
	if err != nil || ref != "lscr.io/linuxserver/app:v2" || manifest != wantManifest {
		t.Fatal(ref, manifest, err)
	}
	for _, tag := range []string{"v1", "v3", "other:latest", "ghcr.io/other/app:v2"} {
		if _, _, err = c.ResolveUpdate(ctx, "host", id, tag, confirmed); err == nil {
			t.Fatal("accepted unconfirmed target", tag)
		}
	}
	current = digest([]byte("moved tag"))
	if _, _, err = c.ResolveUpdate(ctx, "host", id, "v2", confirmed); err == nil {
		t.Fatal("accepted moved tag")
	}
	current = confirmed
	platform = "arm64"
	if _, _, err = c.ResolveUpdate(ctx, "host", id, "v2", confirmed); err == nil {
		t.Fatal("accepted incompatible image")
	}
}
