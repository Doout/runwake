package dockerapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Doout/runwake/internal/model"
)

// Bound each Engine response and the reference rows returned to the browser.
const (
	resourceListLimit      = 5000
	resourceReadLimit      = 16 << 20
	resourceValueLimit     = 512
	resourceTagLimit       = 32
	resourceReferenceLimit = 100
	resourceEdgeLimit      = 30_000
)

type resourceImage struct {
	ID      string   `json:"Id"`
	Tags    []string `json:"RepoTags"`
	Created int64    `json:"Created"`
	Size    *int64   `json:"Size"`
}

type resourceComposeLabels struct {
	Project string `json:"com.docker.compose.project"`
	Service string `json:"com.docker.compose.service"`
	Volume  string `json:"com.docker.compose.volume"`
	Network string `json:"com.docker.compose.network"`
}

type resourceVolume struct {
	Name    string                `json:"Name"`
	Driver  string                `json:"Driver"`
	Scope   string                `json:"Scope"`
	Created string                `json:"CreatedAt"`
	Labels  resourceComposeLabels `json:"Labels"`
}

type resourceNetwork struct {
	ID      string                `json:"Id"`
	Name    string                `json:"Name"`
	Driver  string                `json:"Driver"`
	Scope   string                `json:"Scope"`
	Created string                `json:"Created"`
	Labels  resourceComposeLabels `json:"Labels"`
}

type resourceContainer struct {
	ID      string                `json:"Id"`
	Names   []string              `json:"Names"`
	State   string                `json:"State"`
	ImageID string                `json:"ImageID"`
	Labels  resourceComposeLabels `json:"Labels"`
	Mounts  *[]struct {
		Type string `json:"Type"`
		Name string `json:"Name"`
	} `json:"Mounts"`
	NetworkSettings struct {
		Networks *map[string]struct {
			ID string `json:"NetworkID"`
		} `json:"Networks"`
	} `json:"NetworkSettings"`
}

func (c *Client) ResourceInventory(ctx context.Context, connectionID string) (model.DockerResourceInventory, error) {
	if _, err := c.Negotiate(ctx); err != nil {
		return model.DockerResourceInventory{}, err
	}
	var inventory model.DockerResourceInventory
	var refs resourceReferences
	query := url.Values{"all": {"true"}}
	var wg sync.WaitGroup
	wg.Add(4)
	go func() {
		defer wg.Done()
		inventory.Images = collectResources(ctx, c, "/images/json", query, false, imageResource)
	}()
	go func() {
		defer wg.Done()
		inventory.Volumes = collectResources(ctx, c, "/volumes", nil, true, volumeResource)
	}()
	go func() {
		defer wg.Done()
		inventory.Networks = collectResources(ctx, c, "/networks", nil, false, networkResource)
	}()
	go func() {
		defer wg.Done()
		refs = c.resourceReferences(ctx, query)
	}()
	wg.Wait()

	if inventory.Images.Status == "unavailable" && inventory.Volumes.Status == "unavailable" && inventory.Networks.Status == "unavailable" {
		return model.DockerResourceInventory{}, errors.New("docker resource lists unavailable")
	}
	inventory.ConnectionID = connectionID
	inventory.ObservedAt = time.Now().UTC()
	attachResourceReferences(&inventory.Images, refs.images, refs.imageComplete)
	attachResourceReferences(&inventory.Volumes, refs.volumes, refs.volumeComplete)
	attachResourceReferences(&inventory.Networks, refs.networks, refs.networkComplete)
	return inventory, nil
}

func imageResource(value resourceImage) model.DockerResource {
	tags := make([]string, 0, min(len(value.Tags), resourceTagLimit))
	for _, tag := range value.Tags {
		if tag != "" && tag != "<none>:<none>" {
			tags = append(tags, resourceText(tag))
		}
		if len(tags) == resourceTagLimit {
			break
		}
	}
	slices.Sort(tags)
	tags = slices.Compact(tags)
	name := "Untagged image"
	if len(tags) > 0 {
		name = tags[0]
	}
	created := ""
	if value.Created > 0 && value.Created <= 253402300799 {
		created = time.Unix(value.Created, 0).UTC().Format(time.RFC3339)
	}
	if value.Size != nil && *value.Size < 0 {
		value.Size = nil
	}
	return model.DockerResource{ID: value.ID, Name: name, Tags: tags, CreatedAt: created, SizeBytes: value.Size}
}

func volumeResource(value resourceVolume) model.DockerResource {
	return model.DockerResource{
		ID: value.Name, Name: resourceText(value.Name), Driver: resourceText(value.Driver),
		Scope: resourceText(value.Scope), CreatedAt: resourceDate(value.Created),
		ComposeProject: resourceText(value.Labels.Project), ComposeName: resourceText(value.Labels.Volume),
	}
}

func networkResource(value resourceNetwork) model.DockerResource {
	return model.DockerResource{
		ID: value.ID, Name: resourceText(value.Name), Driver: resourceText(value.Driver),
		Scope: resourceText(value.Scope), CreatedAt: resourceDate(value.Created),
		ComposeProject: resourceText(value.Labels.Project), ComposeName: resourceText(value.Labels.Network),
	}
}

func resourceText(value string) string {
	if len(value) > resourceValueLimit {
		return strings.ToValidUTF8(value[:resourceValueLimit], "")
	}
	return value
}

func resourceDate(value string) string {
	if date, err := time.Parse(time.RFC3339Nano, value); err == nil {
		return date.UTC().Format(time.RFC3339)
	}
	return ""
}

func collectResources[T any](ctx context.Context, c *Client, path string, query url.Values, wrapped bool, convert func(T) model.DockerResource) model.DockerResourceCollection {
	result := model.DockerResourceCollection{Items: []model.DockerResource{}}
	seen := make(map[string]struct{})
	invalidRow := false
	result.Status = readResourceList(ctx, c, path, query, wrapped, func(value T) {
		item := convert(value)
		if item.ID == "" || len(item.ID) > resourceValueLimit {
			invalidRow = true
			return
		}
		if _, exists := seen[item.ID]; exists {
			return
		}
		seen[item.ID] = struct{}{}
		result.Items = append(result.Items, item)
	})
	if result.Status == "complete" && invalidRow {
		result.Status = "partial"
	}
	slices.SortFunc(result.Items, func(a, b model.DockerResource) int {
		if byName := strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); byName != 0 {
			return byName
		}
		return strings.Compare(a.ID, b.ID)
	})
	return result
}

func readResourceList[T any](ctx context.Context, c *Client, path string, query url.Values, wrapped bool, add func(T)) string {
	response, err := c.get(ctx, true, path, query)
	if err != nil {
		return "unavailable"
	}
	defer func() { _ = response.Body.Close() }()
	decoder := json.NewDecoder(io.LimitReader(response.Body, resourceReadLimit))
	if wrapped {
		return readVolumeList(decoder, add)
	}
	return readResourceArray(decoder, false, add)
}

func readVolumeList[T any](decoder *json.Decoder, add func(T)) string {
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return "unavailable"
	}
	status := "unavailable"
	hasWarnings := false
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			break
		}
		if key == "Volumes" {
			status = readResourceArray(decoder, true, add)
			if status != "complete" {
				return status
			}
		} else {
			var value json.RawMessage
			if err := decoder.Decode(&value); err != nil {
				break
			}
			if key == "Warnings" {
				var warnings []json.RawMessage
				hasWarnings = json.Unmarshal(value, &warnings) != nil || len(warnings) > 0
			}
		}
	}
	if token, err := decoder.Token(); status == "complete" && (err != nil || token != json.Delim('}') || hasWarnings) {
		return "partial"
	}
	return status
}

func readResourceArray[T any](decoder *json.Decoder, nullable bool, add func(T)) string {
	token, err := decoder.Token()
	if err == nil && nullable && token == nil {
		return "complete"
	}
	if err != nil || token != json.Delim('[') {
		return "unavailable"
	}
	for count := 0; decoder.More(); count++ {
		if count == resourceListLimit {
			return "partial"
		}
		var value T
		if err := decoder.Decode(&value); err != nil {
			return "partial"
		}
		add(value)
	}
	if token, err := decoder.Token(); err != nil || token != json.Delim(']') {
		return "partial"
	}
	return "complete"
}

type resourceReferenceSet struct {
	count int
	rows  []model.DockerResourceReference
}

type resourceReferences struct {
	images, volumes, networks                      map[string]*resourceReferenceSet
	imageComplete, volumeComplete, networkComplete bool
}

func (c *Client) resourceReferences(ctx context.Context, query url.Values) resourceReferences {
	refs := resourceReferences{
		images:        make(map[string]*resourceReferenceSet),
		volumes:       make(map[string]*resourceReferenceSet),
		networks:      make(map[string]*resourceReferenceSet),
		imageComplete: true, volumeComplete: true, networkComplete: true,
	}
	seen := make(map[string]struct{})
	totalEdges := 0
	status := readResourceList(ctx, c, "/containers/json", query, false, func(value resourceContainer) {
		if value.ID == "" {
			refs.imageComplete, refs.volumeComplete, refs.networkComplete = false, false, false
			return
		}
		if _, exists := seen[value.ID]; exists {
			return
		}
		seen[value.ID] = struct{}{}
		ref := model.DockerResourceReference{
			ID: resourceText(value.ID), State: resourceContainerState(value.State),
			ComposeProject: resourceText(value.Labels.Project), ComposeService: resourceText(value.Labels.Service),
		}
		if len(value.Names) > 0 {
			ref.Name = resourceText(strings.TrimPrefix(value.Names[0], "/"))
		}
		if ref.Name == "" {
			ref.Name = ref.ID
		}
		refs.imageComplete = indexResourceReference(refs.images, value.ImageID, ref, &totalEdges) && refs.imageComplete

		if value.Mounts == nil {
			refs.volumeComplete = false
		} else {
			volumes := make(map[string]struct{})
			for _, mount := range *value.Mounts {
				if mount.Type != "volume" {
					continue
				}
				if _, exists := volumes[mount.Name]; exists {
					continue
				}
				volumes[mount.Name] = struct{}{}
				refs.volumeComplete = indexResourceReference(refs.volumes, mount.Name, ref, &totalEdges) && refs.volumeComplete
			}
		}
		if value.NetworkSettings.Networks == nil {
			refs.networkComplete = false
		} else {
			networks := make(map[string]struct{})
			for _, network := range *value.NetworkSettings.Networks {
				if _, exists := networks[network.ID]; exists {
					continue
				}
				networks[network.ID] = struct{}{}
				refs.networkComplete = indexResourceReference(refs.networks, network.ID, ref, &totalEdges) && refs.networkComplete
			}
		}
	})
	if status != "complete" {
		refs.imageComplete, refs.volumeComplete, refs.networkComplete = false, false, false
	}
	return refs
}

func resourceContainerState(value string) string {
	switch value {
	case "created", "running", "paused", "restarting", "removing", "exited", "dead":
		return value
	default:
		return ""
	}
}

func indexResourceReference(index map[string]*resourceReferenceSet, id string, ref model.DockerResourceReference, totalEdges *int) bool {
	if id == "" || len(id) > resourceValueLimit || *totalEdges >= resourceEdgeLimit {
		return false
	}
	(*totalEdges)++
	set := index[id]
	if set == nil {
		set = &resourceReferenceSet{}
		index[id] = set
	}
	set.count++
	if len(set.rows) < resourceReferenceLimit {
		set.rows = append(set.rows, ref)
	}
	return true
}

func attachResourceReferences(collection *model.DockerResourceCollection, index map[string]*resourceReferenceSet, complete bool) {
	if collection.Status == "complete" && !complete {
		collection.Status = "partial"
	}
	for i := range collection.Items {
		item := &collection.Items[i]
		if refs := index[item.ID]; refs != nil {
			item.Usage = "referenced"
			item.ReferenceCount = refs.count
			item.References = refs.rows
			slices.SortFunc(item.References, func(a, b model.DockerResourceReference) int {
				if byName := strings.Compare(a.Name, b.Name); byName != 0 {
					return byName
				}
				return strings.Compare(a.ID, b.ID)
			})
		} else if complete && (item.Scope == "" || item.Scope == "local") {
			item.Usage = "unused"
		} else {
			item.Usage = "unknown"
		}
	}
}
