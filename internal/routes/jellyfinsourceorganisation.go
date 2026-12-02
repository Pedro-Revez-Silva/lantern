package routes

import (
	"context"
	"fmt"
	"regexp"
	"strconv"

	"lantern/internal/api"
)

const organisationGroupPage = 100
const organisationMemberPage = 200
const organisationMemberLimit = 1000
const organisationRunMemberLimit = 20000

var organisationMediaType = regexp.MustCompile(`^[A-Za-z]{1,40}$`)

type organisationSourceGroup struct{ id, kind, name, mediaType string }
type organisationSourceMember struct {
	ID         string `json:"id"`
	Type       string `json:"type"`
	Name       string `json:"name"`
	SeriesName string `json:"seriesName"`
	Season     *int64 `json:"season"`
	Episode    *int64 `json:"episode"`
	Key        string `json:"key"`
}
type organisationSourceEntry struct {
	member organisationSourceMember
	entry  string
}

func (c jellyfinMetadataConfig) organisationGroups(ctx context.Context, user string, start int64) (int64, []organisationSourceGroup, error) {
	if !metadataReviewID.MatchString(user) {
		return 0, nil, api.Fail(500, jellyfinMetadataUnreadable)
	}
	reply, err := c.getJSON(ctx, "Items", metadataParameter{"userId", user}, metadataParameter{"Recursive", "true"},
		metadataParameter{"IncludeItemTypes", "BoxSet,Playlist"}, metadataParameter{"SortBy", "SortName"}, metadataParameter{"SortOrder", "Ascending"},
		metadataParameter{"StartIndex", strconv.FormatInt(start, 10)}, metadataParameter{"Limit", strconv.Itoa(organisationGroupPage)},
		metadataParameter{"EnableImages", "false"}, metadataParameter{"EnableUserData", "false"}, metadataParameter{"EnableTotalRecordCount", "true"})
	if err != nil {
		return 0, nil, err
	}
	total, items, err := migrationSourcePage(reply, organisationGroupPage)
	if err != nil {
		return 0, nil, err
	}
	groups := make([]organisationSourceGroup, 0, len(items))
	for _, item := range items {
		group := organisationSourceGroup{id: jellyfinMetadataGUID(metadataField(item, "Id")), name: jellyfinShortText(metadataField(item, "Name"), 200),
			mediaType: jellyfinShortText(metadataField(item, "MediaType"), 20)}
		switch migrationObjectText(item, "Type") {
		case "BoxSet":
			group.kind = "collection"
		case "Playlist":
			group.kind = "playlist"
		}
		if group.id == "" || group.kind == "" {
			return 0, nil, migrationUnreadable()
		}
		if group.name == "" {
			group.name = "Untitled"
		}
		if !organisationMediaType.MatchString(group.mediaType) {
			group.mediaType = "Unknown"
		}
		groups = append(groups, group)
	}
	return total, groups, nil
}

func (c jellyfinMetadataConfig) organisationMembers(ctx context.Context, id, kind, user string, start int64) (int64, []organisationSourceEntry, error) {
	if !metadataReviewID.MatchString(user) || !metadataReviewID.MatchString(id) {
		return 0, nil, api.Fail(500, jellyfinMetadataUnreadable)
	}
	args := []metadataParameter{{"userId", user}, {"StartIndex", strconv.FormatInt(start, 10)}, {"Limit", strconv.Itoa(organisationMemberPage)},
		{"EnableImages", "false"}, {"EnableUserData", "false"}}
	endpoint := "Items"
	if kind == "playlist" {
		endpoint = "Playlists/" + id + "/Items"
	} else {
		args = append(args, metadataParameter{"ParentId", id}, metadataParameter{"EnableTotalRecordCount", "true"})
	}
	reply, err := c.getJSON(ctx, endpoint, args...)
	if err != nil {
		return 0, nil, err
	}
	total, items, err := migrationSourcePage(reply, organisationMemberPage)
	if err != nil {
		return 0, nil, err
	}
	out := make([]organisationSourceEntry, 0, len(items))
	for _, item := range items {
		m := organisationSourceMember{ID: jellyfinMetadataGUID(metadataField(item, "Id")), Type: jellyfinShortText(metadataField(item, "Type"), 40),
			Name: jellyfinShortText(metadataField(item, "Name"), 200), SeriesName: jellyfinShortText(metadataField(item, "SeriesName"), 200),
			Season: migrationInt(metadataField(item, "ParentIndexNumber"), 0, 100000), Episode: migrationInt(metadataField(item, "IndexNumber"), 0, 100000)}
		if m.ID == "" || !organisationMediaType.MatchString(m.Type) {
			return 0, nil, migrationUnreadable()
		}
		var entry string
		if kind == "playlist" {
			entry = jellyfinMetadataGUID(metadataField(item, "PlaylistItemId"))
		}
		out = append(out, organisationSourceEntry{m, entry})
	}
	return total, out, nil
}

func (c jellyfinMetadataConfig) readOrganisationMembers(ctx context.Context, id, kind, user string) (string, []organisationSourceMember, error) {
	var expected int64
	entries := []organisationSourceEntry{}
	for start := int64(0); ; start += organisationMemberPage {
		total, page, err := c.organisationMembers(ctx, id, kind, user, start)
		if known, ok := err.(*api.Error); ok && known.Status == 404 {
			return "gone", nil, nil
		}
		if err != nil {
			return "", nil, err
		}
		if total > organisationMemberLimit {
			return "too-large", nil, nil
		}
		if start > 0 && expected != total {
			return "unstable", nil, nil
		}
		expected = total
		entries = append(entries, page...)
		if int64(len(entries)) >= total || len(page) == 0 {
			break
		}
	}
	if int64(len(entries)) != expected {
		return "unstable", nil, nil
	}
	out := make([]organisationSourceMember, 0, len(entries))
	occurrences := map[string]int{}
	for _, entry := range entries {
		key := entry.member.ID
		if kind == "playlist" && entry.entry != "" {
			key = entry.entry
		}
		occurrences[key]++
		entry.member.Key = fmt.Sprintf("%s:%d", key, occurrences[key])
		out = append(out, entry.member)
	}
	return "read", out, nil
}

func organisationMembersDigest(members []organisationSourceMember) (string, error) {
	rows := make([][3]string, 0, len(members))
	for _, member := range members {
		rows = append(rows, [3]string{member.Key, member.ID, member.Type})
	}
	return metadataDigest(rows)
}
