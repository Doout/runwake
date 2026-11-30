package imageregistry

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func response(code int, body string) *http.Response {
	return &http.Response{StatusCode: code, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}
}
func imageManifest(config string) string {
	return fmt.Sprintf(`{"schemaVersion":2,"mediaType":%q,"config":{"mediaType":"application/vnd.oci.image.config.v1+json","digest":%q}}`, ociManifest, config)
}
func platformEntry(os, arch, hash string) string {
	return fmt.Sprintf(`{"platform":{"os":%q,"architecture":%q},"mediaType":%q,"digest":%q}`, os, arch, ociManifest, hash)
}
func imageIndex(entries ...string) string {
	return fmt.Sprintf(`{"schemaVersion":2,"mediaType":%q,"manifests":[%s]}`, ociIndex, strings.Join(entries, ","))
}
func running() Identity {
	return Identity{Reference: "nginx:latest", Running: true, ConfigID: digest([]byte("running")), Platform: Platform{OS: "linux", Architecture: "amd64"}}
}

func TestPlatformEvidenceAndCache(t *testing.T) {
	c := New()
	nextConfig := digest([]byte("available"))
	child := imageManifest(nextConfig)
	hash := digest([]byte(child))
	old := imageManifest(running().ConfigID)
	oldHash := digest([]byte(old))
	known := platformEntry("linux", "amd64", hash)
	tag := imageIndex(platformEntry("linux", "arm64", digest([]byte("other"))), platformEntry("windows", "amd64", digest([]byte("windows"))), known)
	var calls atomic.Int32
	c.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
		calls.Add(1)
		if r.Method != http.MethodGet || r.URL.Scheme != "https" {
			t.Errorf("unexpected request %v", r.URL)
		}
		if r.URL.Host == "auth.docker.io" && r.URL.Path == "/token" && r.Header.Get("Authorization") == "" && r.URL.Query().Get("scope") == "repository:library/nginx:pull" {
			return response(200, `{"token":"anon"}`), nil
		}
		if r.URL.Host != "registry-1.docker.io" || r.Header.Get("Authorization") != "Bearer anon" {
			t.Errorf("unexpected host/auth %v", r.URL)
		}
		switch r.URL.Path {
		case "/v2/library/nginx/manifests/latest":
			return response(200, tag), nil
		case "/v2/library/nginx/manifests/" + hash:
			return response(200, child), nil
		case "/v2/library/nginx/manifests/" + oldHash:
			return response(200, old), nil
		default:
			t.Errorf("unexpected path %v", r.URL)
			return response(404, ""), nil
		}
	})
	ctx := context.Background()
	id := running()
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got := c.Check(ctx, "host", id)
			if got.Status != "update_available" || got.RegistryID != nextConfig {
				t.Errorf("wrong result %+v", got)
			}
		}()
	}
	wg.Wait()
	id.ConfigID = nextConfig
	if got := c.Check(ctx, "host", id); got.Status != "current" {
		t.Fatalf("stale comparison %+v", got)
	}
	id.ConfigID = ""
	id.ObservedID = digest([]byte(tag))
	id.ManifestID = hash
	if got := c.Check(ctx, "host", id); got.Status != "current" || got.RunningID != nextConfig || got.ObservedID != id.ObservedID {
		t.Fatalf("index treated as config %+v", got)
	}
	if calls.Load() != 3 {
		t.Fatalf("cache made %d requests", calls.Load())
	}
	id.ManifestID = oldHash
	if got := c.Check(ctx, "host", id); got.Status != "update_available" || got.RunningID != running().ConfigID {
		t.Fatalf("immutable running manifest %+v", got)
	}
	if calls.Load() != 5 {
		t.Fatalf("immutable lookup made %d total requests", calls.Load())
	}
	tag = imageIndex(known, known)
	if got := c.Check(ctx, "second host", id); got.Status != "unknown" {
		t.Fatalf("ambiguous %+v", got)
	}
	id.Platform.Architecture = "386"
	if got := c.Check(ctx, "host", id); got.Status != "unknown" {
		t.Fatalf("wrong platform %+v", got)
	}
}
func TestReferencePolicy(t *testing.T) {
	for _, ref := range []string{"localhost:5000/inventory:latest", "10.0.0.2/workload", "ghcr.io/org/../name", "ghcr.io./org/name", "user@ghcr.io/org/name", "my/repo@sha256:abcd", "https://ghcr.io/org/repo", "abcd1234abcd", "busybox:", "ghcr.io/org/foo?tag", "ghcr.io/org/%2e"} {
		if _, ok := parseReference(ref); ok {
			t.Errorf("accepted %q", ref)
		}
	}
	for _, ref := range []string{"busybox", "docker.io/library/busybox:stable", "ghcr.io/doout/runwake:main", "owner/thing:V1.0"} {
		if _, ok := parseReference(ref); !ok {
			t.Errorf("rejected %q", ref)
		}
	}
}
func TestSingleManifestRequiresSamePlatformOrConfig(t *testing.T) {
	id := running()
	id.Reference = "ghcr.io/org/tool:v1"
	blob := `{"os":"linux","architecture":"arm64"}`
	config := digest([]byte(blob))
	manifest := imageManifest(config)
	c := New()
	c.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Scheme != "https" || r.URL.Host != "ghcr.io" {
			t.Fatalf("unexpected destination %v", r.URL)
		}
		switch r.URL.Path {
		case "/token":
			return response(200, `{"token":"test"}`), nil
		case "/v2/org/tool/tags/list":
			return response(200, `{"name":"org/tool","tags":["v1"]}`), nil
		case "/v2/org/tool/manifests/v1":
			return response(200, manifest), nil
		case "/v2/org/tool/blobs/" + config:
			return response(200, blob), nil
		default:
			t.Fatalf("unexpected URL %v", r.URL)
			return nil, nil
		}
	})
	ctx := context.Background()
	if got := c.Check(ctx, "host", id); got.Status != "unknown" {
		t.Fatal(got)
	}
	id.Platform.Architecture = "arm64"
	if got := c.Check(ctx, "host", id); got.Status != "update_available" || got.RegistryHost != "ghcr.io" {
		t.Fatal(got)
	}
	id.ConfigID = config
	if got := c.Check(ctx, "host", id); got.Status != "current" {
		t.Fatal(got)
	}
}

func TestPublicRegistryFailureBounds(t *testing.T) {
	id := running()
	ctx := context.Background()
	for _, code := range []int{http.StatusUnauthorized, http.StatusTemporaryRedirect, http.StatusTooManyRequests, http.StatusOK} {
		c := New()
		calls := 0
		c.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
			calls++
			if r.URL.Host != "auth.docker.io" {
				t.Fatalf("followed untrusted location %v", r.URL)
			}
			body := ""
			if code == 200 {
				body = strings.Repeat("x", 65<<10)
			}
			resp := response(code, body)
			resp.Header.Set("Location", "http://untrusted.invalid/token")
			resp.Header.Set("WWW-Authenticate", `Bearer realm="http://untrusted.invalid/token"`)
			resp.Header.Set("Retry-After", "90")
			return resp, nil
		})
		if got := c.Check(ctx, "host", id); got.Status != "unknown" {
			t.Fatal(got)
		}
		c.Check(ctx, "host", id)
		if calls != 1 {
			t.Fatalf("failed result not cached: %d", calls)
		}
		if code == 429 {
			different := id
			different.Reference = "user/other:tag"
			c.Check(ctx, "host2", different)
			if calls != 1 || time.Until(c.cooldown["registry-1.docker.io"]) < 89*time.Second {
				t.Fatal("shared rate limit ignored")
			}
		}
		for k, e := range c.entries {
			e.at = time.Now().Add(-3 * time.Minute)
			c.entries[k] = e
		}
		clear(c.cooldown)
		c.Check(ctx, "host", id)
		if calls != 2 {
			t.Fatal("expired negative cache not refreshed")
		}
	}
}
func TestCacheSize(t *testing.T) {
	c := New()
	c.client.Transport = transport(func(*http.Request) (*http.Response, error) { return response(403, ""), nil })
	id := running()
	for i := range maxEntries + 8 {
		id.Reference = fmt.Sprintf("image:tag-%d", i)
		c.Check(context.Background(), "host", id)
	}
	if len(c.entries) != maxEntries {
		t.Fatalf("cache size %d", len(c.entries))
	}
}

func TestChildManifestDigestMustMatchIndex(t *testing.T) {
	c := New()
	id := running()
	expected := digest([]byte("expected child"))
	tag := imageIndex(platformEntry("linux", "amd64", expected))
	c.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/token":
			return response(200, `{"token":"anonymous"}`), nil
		case "/v2/library/nginx/manifests/latest":
			return response(200, tag), nil
		case "/v2/library/nginx/manifests/" + expected:
			return response(200, imageManifest(digest([]byte("substituted config")))), nil
		default:
			t.Errorf("unexpected request %s", r.URL)
			return response(404, ""), nil
		}
	})
	if got := c.Check(context.Background(), "host", id); got.Status != "unknown" || got.RegistryID != "" {
		t.Fatal(got)
	}
}

func TestRetryAt(t *testing.T) {
	now := time.Date(2026, 11, 30, 1, 2, 3, 0, time.UTC)
	for _, tc := range []struct {
		value string
		delay time.Duration
	}{
		{"", time.Minute}, {"-1", time.Minute}, {"15", 15 * time.Second}, {now.Add(2 * time.Minute).Format(http.TimeFormat), 2 * time.Minute}, {"90000000000000", 24 * time.Hour},
	} {
		if got := retryAt(tc.value, now).Sub(now); got != tc.delay {
			t.Errorf("Retry-After %q = %v, want %v", tc.value, got, tc.delay)
		}
	}
}
