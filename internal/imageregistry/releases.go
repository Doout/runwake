package imageregistry

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

const (
	tagPageSize = 1000
	maxTagPages = 6
)

// Compare tags in the publisher's own naming series. For example, v2 may
// already point at v2.9.0, but a published v3 is a distinct major alias.
var releasePattern = regexp.MustCompile(`^v?(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){0,2}$`)

type releaseTag struct {
	name  string
	parts []string
}

func parseReleaseTag(tag string) (releaseTag, bool) {
	if len(tag) > 128 || !releasePattern.MatchString(tag) {
		return releaseTag{}, false
	}
	return releaseTag{name: tag, parts: strings.Split(strings.TrimPrefix(tag, "v"), ".")}, true
}

type tagSeries struct {
	prefixed   bool
	precision  int
	majorWidth int
}

func (r releaseTag) series() tagSeries {
	// Numeric release aliases often coexist with calendar snapshots and build
	// numbers (e.g. alpine:3.19 and alpine:20260805). Keep long leading
	// components in a distinct series with the same width.
	width := len(r.parts[0])
	if width < 4 {
		width = 0
	}
	return tagSeries{prefixed: strings.HasPrefix(r.name, "v"), precision: len(r.parts), majorWidth: width}
}

// Compare only shared components. A major alias may already point at any
// minor or patch release in that major, so extra components alone are inconclusive.
func (r releaseTag) compareShared(other releaseTag) int {
	for i := range min(len(r.parts), len(other.parts)) {
		a, b := r.parts[i], other.parts[i]
		if n := cmp.Compare(len(a), len(b)); n != 0 {
			return n
		}
		if n := strings.Compare(a, b); n != 0 {
			return n
		}
	}
	return 0
}

type releaseTags map[tagSeries]releaseTag

func (tags releaseTags) observe(name string) {
	tag, ok := parseReleaseTag(name)
	if !ok {
		return
	}
	key := tag.series()
	if previous, exists := tags[key]; !exists || tag.compareShared(previous) > 0 {
		tags[key] = tag
	}
}

func (tags releaseTags) newer(current releaseTag) string {
	var best releaseTag
	currentSeries := current.series()
	for series, tag := range tags {
		if series.prefixed != currentSeries.prefixed || series.majorWidth != currentSeries.majorWidth || tag.compareShared(current) <= 0 {
			continue
		}
		// Between aliases of the same release line, display the most specific tag.
		order := tag.compareShared(best)
		if order > 0 || (order == 0 && len(tag.parts) > len(best.parts)) {
			best = tag
		}
	}
	return best.name
}

var errTagPageLimit = errors.New("tag page limit reached")

// Large repositories may exhaust the scan before reaching their major aliases.
// Try one conventional next-major alias and return it only after resolving it.
func (r releaseTag) nextMajorAlias() string {
	if len(r.parts) != 1 {
		return ""
	}
	major, err := strconv.ParseUint(r.parts[0], 10, 63)
	if err != nil {
		return ""
	}
	next := strings.TrimSuffix(r.name, r.parts[0]) + strconv.FormatUint(major+1, 10)
	candidate, ok := parseReleaseTag(next)
	if !ok || candidate.series() != r.series() {
		return ""
	}
	return next
}

var nextPageLink = regexp.MustCompile(`^<([^<>]+)>\s*;\s*rel=("next"|next)$`)

func (c *Checker) listReleases(ctx context.Context, repo reference, pullToken func() (string, error)) (releaseTags, error) {
	token, err := pullToken()
	if err != nil {
		return nil, err
	}
	base := url.URL{Scheme: "https", Host: repo.host, Path: "/v2/" + repo.repo + "/tags/list"}
	query := url.Values{"n": {strconv.Itoa(tagPageSize)}}
	best := make(releaseTags)
	for range maxTagPages {
		base.RawQuery = query.Encode()
		body, header, err := c.get(ctx, base.String(), token, "application/json", 256<<10)
		if err != nil {
			return best, err
		}
		var page struct {
			Name string
			Tags []string
		}
		if json.Unmarshal(body, &page) != nil || page.Name != repo.repo || page.Tags == nil || len(page.Tags) > tagPageSize {
			return best, errUnavailable
		}
		for _, name := range page.Tags {
			best.observe(name)
		}
		var next string
		if link := header.Get("Link"); link != "" {
			match := nextPageLink.FindStringSubmatch(link)
			if match == nil {
				return best, errUnavailable
			}
			target, err := base.Parse(match[1])
			if err != nil || target.Scheme != base.Scheme || target.Host != base.Host || target.EscapedPath() != base.EscapedPath() || target.User != nil {
				return best, errUnavailable
			}
			next = target.Query().Get("last")
		} else if len(page.Tags) == tagPageSize {
			next = page.Tags[len(page.Tags)-1]
		} else {
			return best, nil
		}
		// Rebuild the next request locally so only this cursor reaches the registry.
		if next == "" || len(next) > 512 || next == query.Get("last") {
			return best, errUnavailable
		}
		query.Set("last", next)
	}
	return best, errTagPageLimit
}
