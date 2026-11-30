package dockerapi

import (
	"context"
	"encoding/json"
	"io"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/Doout/runwake/internal/model"
)

type imagePlatform struct {
	OS           string
	Architecture string
	Variant      string
	OSVersion    string   `json:"os.version"`
	OSFeatures   []string `json:"os.features"`
}

func (p imagePlatform) matches(other imagePlatform) bool {
	return p.OS != "" && p.Architecture != "" && p.OS == other.OS &&
		p.Architecture == other.Architecture && p.Variant == other.Variant &&
		p.OSVersion == other.OSVersion && slices.Equal(p.OSFeatures, other.OSFeatures)
}

type imageDescriptor struct {
	Digest   string
	Platform imagePlatform
}

type localImageInspect struct {
	ID                                   string `json:"Id"`
	OS, Architecture, Variant, OsVersion string
	GraphDriver                          struct{ Name string }
	Manifests                            []struct {
		ID        string
		Kind      string
		Available bool
		ImageData struct{ Platform imagePlatform }
	}
}

type localImages struct {
	tags     map[string]string
	client   *Client
	ctx      context.Context
	inspects sync.Map
}

var digestPattern = regexp.MustCompile("^sha256:[0-9a-f]{64}$")
var bareIDPattern = regexp.MustCompile("^[0-9a-fA-F]{1,64}$")

func isImageDigest(id string) bool { return digestPattern.MatchString(id) }

func localTagKey(ref string) string {
	if ref == "" || strings.ContainsAny(ref, "@<>") || strings.HasPrefix(ref, "sha256:") || bareIDPattern.MatchString(ref) {
		return ""
	}
	host := "docker.io"
	first, rest, hasPath := strings.Cut(ref, "/")
	if hasPath && (strings.ContainsAny(first, ".:") || first == "localhost") {
		host, ref = first, rest
		if host == "index.docker.io" {
			host = "docker.io"
		}
	}
	if host == "docker.io" && !strings.Contains(ref, "/") {
		ref = "library/" + ref
	}
	ref = host + "/" + ref
	if strings.LastIndexByte(ref, ':') <= strings.LastIndexByte(ref, '/') {
		ref += ":latest"
	}
	return ref
}

// Snapshot one host's tags once. A partial list cannot rule out conflicting tag owners.
func (c *Client) localImageEvidence(ctx context.Context) *localImages {
	images := &localImages{client: c, ctx: ctx, tags: map[string]string{}}
	status := readResourceList(ctx, c, "/images/json", nil, false, func(item resourceImage) {
		for _, tag := range item.Tags {
			key := localTagKey(tag)
			if key == "" {
				continue
			}
			id, seen := images.tags[key]
			if seen && id != item.ID {
				images.tags[key] = ""
			} else {
				images.tags[key] = item.ID
			}
		}
	})
	if status != "complete" {
		images.tags = nil
	}
	return images
}

// Only inspect images when the local tag points at a different ID. Replicas
// share the same immutable lookups, including failed ones, for this snapshot.
func (images *localImages) inspect(id string) *localImageInspect {
	load := sync.OnceValue(func() *localImageInspect {
		var value localImageInspect
		query := url.Values{"manifests": {"true"}}
		resp, err := images.client.get(images.ctx, true, "/images/"+id+"/json", query)
		if err != nil {
			return nil
		}
		defer func() { _ = resp.Body.Close() }()
		if err := json.NewDecoder(io.LimitReader(resp.Body, resourceReadLimit)).Decode(&value); err != nil || value.ID != id {
			return nil
		}
		return &value
	})
	actual, _ := images.inspects.LoadOrStore(id, load)
	return actual.(func() *localImageInspect)()
}

func (images *localImages) compare(container ContainerInspect) *model.DockerImageUpdate {
	ref := container.Config.Image
	target := images.tags[localTagKey(ref)]
	if !isImageDigest(container.Image) || !isImageDigest(target) || container.Image == target {
		return nil
	}
	current := container.Image
	available := images.inspect(target)
	if available == nil {
		return nil
	}
	if manifest := container.ImageManifestDescriptor; manifest != nil {
		if !isImageDigest(manifest.Digest) {
			return nil
		}
		current = manifest.Digest
		target = ""
		for _, candidate := range available.Manifests {
			if candidate.Kind != "image" || !manifest.Platform.matches(candidate.ImageData.Platform) {
				continue
			}
			if target != "" || !candidate.Available || !isImageDigest(candidate.ID) {
				return nil
			}
			target = candidate.ID
		}
		if target == "" || target == current {
			return nil
		}
	} else {
		// With the classic image store IDs are config digests. Earlier
		// containerd APIs can return index IDs without platform descriptors.
		old := images.inspect(current)
		if !available.classic() || !old.classic() || available.OS == "" || available.Architecture == "" ||
			available.OS != old.OS || available.Architecture != old.Architecture ||
			available.Variant != old.Variant || available.OsVersion != old.OsVersion {
			return nil
		}
	}
	return &model.DockerImageUpdate{Source: "local_tag", Reference: ref, RunningID: current, AvailableID: target}
}

func (im *localImageInspect) classic() bool {
	if im == nil {
		return false
	}
	switch im.GraphDriver.Name {
	case "overlay2", "aufs", "vfs", "devicemapper", "windowsfilter":
		return true
	}
	return false
}
