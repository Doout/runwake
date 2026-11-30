// Package imageregistry reads anonymous public registry metadata on user request.
package imageregistry

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	ociManifest    = "application/vnd.oci.image.manifest.v1+json"
	dockerManifest = "application/vnd.docker.distribution.manifest.v2+json"
	ociIndex       = "application/vnd.oci.image.index.v1+json"
	dockerIndex    = "application/vnd.docker.distribution.manifest.list.v2+json"
	maxEntries     = 256
)

var (
	digestPattern  = regexp.MustCompile("^sha256:[0-9a-f]{64}$")
	repoPattern    = regexp.MustCompile("^[a-z0-9]+(([._]|__|-+)[a-z0-9]+)*(/[a-z0-9]+(([._]|__|-+)[a-z0-9]+)*)*$")
	tagPattern     = regexp.MustCompile("^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$")
	bareID         = regexp.MustCompile("^[a-fA-F0-9]{1,64}$")
	errUnavailable = errors.New("public registry metadata is unavailable for this image")
	errRateLimit   = errors.New("the public registry rate limit was reached")
	errPlatform    = errors.New("the registry did not identify one image for the running platform")
)

type Platform struct {
	OS           string   `json:"os"`
	Architecture string   `json:"architecture"`
	Variant      string   `json:"variant"`
	OSVersion    string   `json:"os.version"`
	OSFeatures   []string `json:"os.features"`
}

func (p Platform) matches(q Platform) bool {
	return p.OS != "" && p.Architecture != "" && p.OS == q.OS && p.Architecture == q.Architecture && p.Variant == q.Variant && p.OSVersion == q.OSVersion && slices.Equal(p.OSFeatures, q.OSFeatures)
}

type Identity struct {
	Reference, ObservedID, ConfigID, ManifestID string
	Platform                                    Platform
	Running                                     bool
}
type Result struct {
	Status          string    `json:"status"`
	Source          string    `json:"source"`
	Detail          string    `json:"detail"`
	CheckedAt       time.Time `json:"checked_at"`
	Reference       string    `json:"reference,omitempty"`
	ObservedID      string    `json:"observed_image_id,omitempty"`
	RunningID       string    `json:"running_id,omitempty"`
	RegistryHost    string    `json:"registry_host,omitempty"`
	RegistryID      string    `json:"registry_id,omitempty"`
	NewerTag        string    `json:"newer_tag,omitempty"`
	NewerTagImageID string    `json:"newer_tag_image_id,omitempty"`
}
type reference struct{ host, repo, tag string }

func SupportsMutableTag(raw string) bool {
	_, ok := parseReference(raw)
	return ok
}

func parseReference(raw string) (reference, bool) {
	if raw == "" || len(raw) > 384 || strings.Contains(raw, "@") || strings.HasPrefix(raw, "sha256:") || bareID.MatchString(raw) {
		return reference{}, false
	}
	r := reference{host: "registry-1.docker.io", tag: "latest"}
	name := raw
	first, rest, slash := strings.Cut(name, "/")
	if slash && (strings.ContainsAny(first, ".:") || first == "localhost") {
		switch first {
		case "ghcr.io":
			r.host = first
		case "lscr.io":
			// LinuxServer documents GHCR as the backend for its vanity domain.
			image, ok := strings.CutPrefix(rest, "linuxserver/")
			if !ok || strings.Contains(image, "/") {
				return reference{}, false
			}
			r.host = "ghcr.io"
		case "index.docker.io", "docker.io", "registry-1.docker.io":
		default:
			return reference{}, false
		}
		name = rest
	}
	if i := strings.LastIndexByte(name, ':'); i > strings.LastIndexByte(name, '/') {
		r.tag = name[i+1:]
		name = name[:i]
	}
	if r.host == "registry-1.docker.io" && !strings.Contains(name, "/") {
		name = "library/" + name
	}
	r.repo = name
	return r, len(name) <= 255 && repoPattern.MatchString(name) && tagPattern.MatchString(r.tag)
}

type descriptor struct {
	MediaType string   `json:"mediaType"`
	Digest    string   `json:"digest"`
	Platform  Platform `json:"platform"`
}
type manifest struct {
	SchemaVersion int          `json:"schemaVersion"`
	MediaType     string       `json:"mediaType"`
	ArtifactType  string       `json:"artifactType"`
	Config        descriptor   `json:"config"`
	Manifests     []descriptor `json:"manifests"`
}
type resolved struct {
	config, manifest string
	platformVerified bool
}
type entry[T any] struct {
	value T
	err   error
	at    time.Time
	ready chan struct{}
}
type cacheKey struct {
	connection string
	ref        reference
	platform   string
}
type Checker struct {
	client   *http.Client
	mu       sync.Mutex
	entries  map[cacheKey]*entry[resolved]
	versions map[reference]*entry[releaseTags]
	cooldown map[string]time.Time
}

func New() *Checker {
	// Do not forward authorization, consult registry-supplied realms, or follow
	// manifest/blob redirects. Registry and token hosts are selected locally.
	return &Checker{
		client:   &http.Client{Timeout: 6 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		entries:  make(map[cacheKey]*entry[resolved]),
		versions: make(map[reference]*entry[releaseTags]),
		cooldown: make(map[string]time.Time),
	}
}
func (c *Checker) Check(ctx context.Context, connection string, id Identity) Result {
	result := Result{Source: "registry", Status: "unknown", CheckedAt: time.Now().UTC(), Reference: id.Reference, ObservedID: id.ObservedID}
	ref, ok := parseReference(id.Reference)
	if !id.Running {
		result.Detail = "The container is not running."
		return result
	}
	if !ok {
		result.Detail = "Registry checks support mutable public Docker Hub and GHCR tags, including LinuxServer's lscr.io aliases."
		return result
	}
	result.RegistryHost = "docker.io"
	if ref.host == "ghcr.io" {
		result.RegistryHost = ref.host
	}
	// The exact-tag comparison takes priority within the request deadline.
	token := sync.OnceValues(func() (string, error) { return c.pullToken(ctx, ref) })
	result = c.compare(ctx, connection, id, ref, result, token)
	if version, ok := parseReleaseTag(ref.tag); ok && ctx.Err() == nil {
		repo := reference{host: ref.host, repo: ref.repo}
		tags, _, err := cachedLookup(ctx, &c.mu, c.versions, repo, func() (releaseTags, error) {
			return c.listReleases(ctx, repo, token)
		})
		result.NewerTag = tags.newer(version)
		if result.NewerTag == "" && errors.Is(err, errTagPageLimit) {
			if next := version.nextMajorAlias(); next != "" {
				ref.tag = next
				if _, _, err := c.lookup(ctx, connection, ref, id.Platform, token); err == nil {
					result.NewerTag = next
				}
			}
		}
		if result.NewerTag != "" && result.RunningID != "" && ctx.Err() == nil {
			ref.tag = result.NewerTag
			if target, _, err := c.lookup(ctx, connection, ref, id.Platform, token); err == nil && target.platformVerified {
				result.NewerTagImageID = target.config
			}
		}
	}
	return result
}

// ResolveUpdate binds a confirmed finding to a freshly read platform manifest.
// Both the repository and the available tag choices come from the live identity.
func (c *Checker) ResolveUpdate(ctx context.Context, connection string, id Identity, tag, config string) (candidate, manifestID string, err error) {
	ref, valid := parseReference(id.Reference)
	if !valid || !id.Running || !digestPattern.MatchString(config) {
		return "", "", errUnavailable
	}
	finding := c.Check(ctx, connection, id)
	candidate = id.Reference
	if tag == ref.tag {
		if finding.Status != "update_available" || finding.RegistryID != config {
			return "", "", errUnavailable
		}
	} else {
		if tag == "" || tag != finding.NewerTag || config != finding.NewerTagImageID {
			return "", "", errUnavailable
		}
		base := id.Reference
		if at := strings.LastIndexByte(base, ':'); at > strings.LastIndexByte(base, '/') {
			base = base[:at]
		}
		candidate = base + ":" + tag
	}
	ref.tag = tag
	target, err := c.fetch(ctx, ref, id.Platform, func() (string, error) { return c.pullToken(ctx, ref) })
	if err != nil {
		return "", "", err
	}
	if !target.platformVerified || target.config != config {
		return "", "", errUnavailable
	}
	return candidate, target.manifest, nil
}

func (c *Checker) compare(ctx context.Context, connection string, id Identity, ref reference, result Result, token func() (string, error)) Result {
	if (!digestPattern.MatchString(id.ConfigID) && !digestPattern.MatchString(id.ManifestID)) || id.Platform.OS == "" || id.Platform.Architecture == "" {
		result.Detail = "Docker did not provide a verifiable running image and platform."
		return result
	}
	if digestPattern.MatchString(id.ConfigID) {
		result.RunningID = id.ConfigID
	}
	target, at, err := c.lookup(ctx, connection, ref, id.Platform, token)
	result.CheckedAt = at
	if err != nil {
		result.Detail = "Could not verify the image because " + err.Error() + "."
		return result
	}
	if result.RunningID == "" {
		if id.ManifestID == target.manifest {
			result.RunningID = target.config
		} else {
			// On a containerd image store inspect.Image may be an index ID. Resolve
			// the running platform manifest by its immutable digest in the same repo.
			ref.tag = id.ManifestID
			old, _, err := c.lookup(ctx, connection, ref, id.Platform, token)
			if err != nil || old.manifest != id.ManifestID {
				result.Detail = "The running image configuration could not be verified."
				return result
			}
			result.RunningID = old.config
		}
	}
	if target.config == result.RunningID {
		result.Status = "current"
		result.Detail = "The registry tag matches the running image."
	} else if target.platformVerified {
		result.Status = "update_available"
		result.Detail = "The registry tag points to a different image for this platform."
	} else {
		result.Detail = "Could not verify the image because " + errPlatform.Error() + "."
		return result
	}
	result.RegistryID = target.config
	return result
}
func (c *Checker) lookup(ctx context.Context, connection string, ref reference, p Platform, token func() (string, error)) (resolved, time.Time, error) {
	platform, _ := json.Marshal(p)
	key := cacheKey{connection, ref, string(platform)}
	return cachedLookup(ctx, &c.mu, c.entries, key, func() (resolved, error) { return c.fetch(ctx, ref, p, token) })
}
func cachedLookup[K comparable, T any](ctx context.Context, mu *sync.Mutex, entries map[K]*entry[T], key K, fetch func() (T, error)) (T, time.Time, error) {
	var zero T
	now := time.Now().UTC()
	mu.Lock()
	cached := entries[key]
	if cached != nil && (cached.ready != nil || now.Sub(cached.at) < cacheDuration(cached.err)) {
		ready := cached.ready
		mu.Unlock()
		if ready != nil {
			select {
			case <-ready:
			case <-ctx.Done():
				return zero, now, errUnavailable
			}
		}
		return cached.value, cached.at, cached.err
	}
	if len(entries) >= maxEntries && cached == nil {
		// Evict a completed result. Active requests must remain coalesced.
		var oldestKey K
		var oldest *entry[T]
		for k, v := range entries {
			if v.ready == nil && (oldest == nil || v.at.Before(oldest.at)) {
				oldestKey = k
				oldest = v
			}
		}
		if oldest == nil {
			mu.Unlock()
			return zero, now, errUnavailable
		}
		delete(entries, oldestKey)
	}
	current := &entry[T]{ready: make(chan struct{})}
	entries[key] = current
	mu.Unlock()
	value, err := fetch()
	mu.Lock()
	current.value = value
	current.err = err
	current.at = time.Now().UTC()
	close(current.ready)
	current.ready = nil
	if ctx.Err() != nil {
		delete(entries, key)
	}
	mu.Unlock()
	return value, current.at, err
}
func cacheDuration(err error) time.Duration {
	if err != nil {
		return 20 * time.Second
	}
	return 2 * time.Minute
}
func (c *Checker) get(ctx context.Context, endpoint, token, accept string, limit int64) ([]byte, http.Header, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, nil, errUnavailable
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if accept != "" {
		req.Header.Set("Accept", accept)
	}
	host := req.URL.Host
	if host == "auth.docker.io" {
		host = "registry-1.docker.io"
	}
	c.mu.Lock()
	limited := time.Now().Before(c.cooldown[host])
	c.mu.Unlock()
	if limited {
		return nil, nil, errRateLimit
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return nil, nil, errUnavailable
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusTooManyRequests {
		until := retryAt(resp.Header.Get("Retry-After"), time.Now())
		c.mu.Lock()
		if until.After(c.cooldown[host]) {
			c.cooldown[host] = until
		}
		c.mu.Unlock()
		return nil, nil, errRateLimit
	}
	if resp.StatusCode != http.StatusOK {
		return nil, nil, errUnavailable
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || int64(len(b)) > limit {
		return nil, nil, errUnavailable
	}
	return b, resp.Header, nil
}
func retryAt(value string, now time.Time) time.Time {
	delay := time.Minute
	if seconds, err := strconv.ParseInt(value, 10, 64); err == nil && seconds >= 0 {
		delay = time.Duration(min(seconds, 86400)) * time.Second
	} else if date, err := http.ParseTime(value); err == nil {
		delay = date.Sub(now)
	}
	return now.Add(max(time.Second, min(24*time.Hour, delay)))
}
func digest(b []byte) string { return fmt.Sprintf("sha256:%x", sha256.Sum256(b)) }
func (c *Checker) pullToken(ctx context.Context, r reference) (string, error) {
	authURL, service := "https://auth.docker.io/token", "registry.docker.io"
	if r.host == "ghcr.io" {
		authURL = "https://ghcr.io/token"
		service = "ghcr.io"
	}
	query := url.Values{"scope": {"repository:" + r.repo + ":pull"}, "service": {service}}
	b, _, err := c.get(ctx, authURL+"?"+query.Encode(), "", "", 64<<10)
	if err != nil {
		return "", err
	}
	var auth struct{ Token string }
	if json.Unmarshal(b, &auth) != nil || auth.Token == "" {
		return "", errUnavailable
	}
	return auth.Token, nil
}
func (c *Checker) fetch(ctx context.Context, r reference, p Platform, pullToken func() (string, error)) (resolved, error) {
	token, err := pullToken()
	if err != nil {
		return resolved{}, err
	}
	base := "https://" + r.host + "/v2/" + r.repo
	fetchManifest := func(pointer string) (manifest, string, error) {
		var m manifest
		b, header, readErr := c.get(ctx, base+"/manifests/"+pointer, token, strings.Join([]string{ociIndex, dockerIndex, ociManifest, dockerManifest}, ","), 2<<20)
		if readErr != nil {
			return m, "", readErr
		}
		hash := digest(b)
		if (digestPattern.MatchString(pointer) && hash != pointer) || json.Unmarshal(b, &m) != nil || m.SchemaVersion != 2 || m.ArtifactType != "" {
			return m, "", errUnavailable
		}
		if m.MediaType == "" {
			m.MediaType, _, _ = mime.ParseMediaType(header.Get("Content-Type"))
		}
		return m, hash, nil
	}
	m, hash, err := fetchManifest(r.tag)
	if err != nil {
		return resolved{}, err
	}
	verified := false
	if m.MediaType == ociIndex || m.MediaType == dockerIndex {
		var selected string
		for _, d := range m.Manifests {
			if !p.matches(d.Platform) {
				continue
			}
			if selected != "" || !digestPattern.MatchString(d.Digest) || (d.MediaType != ociManifest && d.MediaType != dockerManifest) {
				return resolved{}, errPlatform
			}
			selected = d.Digest
		}
		if selected == "" {
			return resolved{}, errPlatform
		}
		m, hash, err = fetchManifest(selected)
		if err != nil {
			return resolved{}, err
		}
		verified = true
	}
	if (m.MediaType != ociManifest && m.MediaType != dockerManifest) || !digestPattern.MatchString(m.Config.Digest) ||
		(m.Config.MediaType != "application/vnd.oci.image.config.v1+json" && m.Config.MediaType != "application/vnd.docker.container.image.v1+json") {
		return resolved{}, errUnavailable
	}
	if !verified && !digestPattern.MatchString(r.tag) {
		// A lone manifest has no platform descriptor. Match the small config blob
		// when served directly; a registry requiring a redirect stays unverified.
		b, _, err := c.get(ctx, base+"/blobs/"+m.Config.Digest, token, "", 1<<20)
		var platform Platform
		verified = err == nil && digest(b) == m.Config.Digest && json.Unmarshal(b, &platform) == nil && p.matches(platform)
	}
	return resolved{config: m.Config.Digest, manifest: hash, platformVerified: verified}, nil
}
