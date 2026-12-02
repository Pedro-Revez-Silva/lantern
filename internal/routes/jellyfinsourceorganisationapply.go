package routes

import (
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type organisationApplied struct {
	state, reason, native string
	added                 int
}

func organisationRefused(outcome string) organisationApplied {
	return organisationApplied{state: "refused", reason: organisationOutcomeText[outcome]}
}

func organisationStillTheirs(q recordingQueries, run media.Row, user, profile string) (bool, error) {
	server := scanText(run, "server_id")
	other, err := organisationBoundUser(q, server, profile)
	if err != nil || other != "" && other != user {
		return false, err
	}
	person, err := migrationFirstRow(q, "SELECT decision FROM jellyfin_organisation_people WHERE run_id=? AND source_user_id=?", scanText(run, "id"), user)
	if err != nil || person == nil {
		return false, err
	}
	decision, err := jsjson.Parse(scanText(person, "decision"))
	if err != nil {
		return false, err
	}
	if migrationObjectText(decision, "kind") == "binding" {
		bound, err := migrationExternalTarget(q, server, "user", user)
		return bound == profile, err
	}
	return migrationObjectText(decision, "kind") == "profile" && migrationObjectText(decision, "profileId") == profile, nil
}

func organisationStillProven(q recordingQueries, server string, entry organisationReviewedEntry) (bool, error) {
	kind, target := "episode", organisationText(entry.Native.EpisodeID)
	if target == "" {
		row, err := migrationFirstRow(q, "SELECT kind FROM titles WHERE id=?", entry.Native.TitleID)
		if err != nil || row == nil {
			return false, err
		}
		kind, target = scanText(row, "kind"), entry.Native.TitleID
	}
	bound, err := migrationExternalTarget(q, server, kind, entry.Source)
	return bound == target, err
}

func organisationRecordLink(w *api.Writing, run, access media.Row, kind, profile, native string) error {
	at := w.Now()
	_, err := w.Exec(`INSERT INTO jellyfin_organisation_links (server_id,kind,source_id,profile_id,native_id,source_user_id,run_id,created_at,updated_at)
		VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(server_id,kind,source_id,profile_id) DO UPDATE SET run_id=excluded.run_id,updated_at=excluded.updated_at`,
		scanText(run, "server_id"), kind, scanText(access, "source_id"), profile, native, scanText(access, "source_user_id"), scanText(run, "id"), at, at)
	return err
}

func organisationRecordEntry(w *api.Writing, run, access media.Row, kind, profile string, entry organisationReviewedEntry, native string) error {
	_, err := w.Exec(`INSERT INTO jellyfin_organisation_entries (server_id,kind,source_id,profile_id,entry_key,source_item_id,native_entry,run_id,at)
		VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, scanText(run, "server_id"), kind, scanText(access, "source_id"), profile,
		entry.Key, entry.Source, native, scanText(run, "id"), w.Now())
	return err
}

func applyReviewedOrganisation(w *api.Writing, run, access media.Row, reviewed organisationReviewed) (organisationApplied, error) {
	var out organisationApplied
	kind, server, user := scanText(access, "kind"), scanText(run, "server_id"), scanText(access, "source_user_id")
	profile := organisationText(reviewed.Profile)
	target, err := organisationTargetOf(w, profile)
	if err != nil {
		return out, err
	}
	if target == nil {
		return organisationApplied{state: "target-changed"}, nil
	}
	theirs, err := organisationStillTheirs(w, run, user, profile)
	if err != nil {
		return out, err
	}
	if !theirs {
		return organisationApplied{state: "target-changed"}, nil
	}
	link, err := organisationLinkOf(w, server, kind, scanText(access, "source_id"), profile)
	if err != nil {
		return out, err
	}
	existing := ""
	if link != nil {
		existing = link.id
	}
	if existing != organisationText(reviewed.Link) {
		return organisationApplied{state: "target-changed"}, nil
	}
	attach := []organisationReviewedEntry{}
	for _, entry := range reviewed.Attach {
		proven, err := organisationStillProven(w, server, entry)
		if err != nil {
			return out, err
		}
		if !proven {
			continue
		}
		visible, err := organisationVisible(w, target, entry.Native, kind == "playlist")
		if err != nil {
			return out, err
		}
		if visible {
			attach = append(attach, entry)
		}
	}
	if existing == "" && len(attach) == 0 {
		return organisationRefused("nothing-to-attach"), nil
	}
	if link != nil {
		if link.state == "missing" {
			return organisationApplied{state: "removed-in-lantern"}, nil
		}
		if link.state == "archived" {
			return organisationRefused("archived-in-lantern"), nil
		}
	}
	id := existing
	added := slices.Clone(attach)
	if kind == "collection" && existing != "" {
		added = added[:0]
		for _, entry := range attach {
			included, err := organisationHasEntry(w, kind, existing, entry.Native.TitleID)
			if err != nil {
				return out, err
			}
			if !included {
				added = append(added, entry)
			}
		}
	}
	if existing == "" {
		owned, cap, err := organisationOwnedGroups(w, kind, profile)
		if err != nil {
			return out, err
		}
		if owned >= cap {
			return organisationRefused("profile-limit"), nil
		}
		name := organisationText(reviewed.Name)
		if kind == "collection" {
			candidate, err := organisationCollectionName(w, profile, name, nil)
			if err != nil {
				return out, err
			}
			if candidate == nil || *candidate != name {
				return organisationRefused("name-taken"), nil
			}
		} else if name == "" {
			name = "Untitled"
		}
		id = randomHex(16)
		if kind == "collection" {
			_, err = w.Exec("INSERT INTO collections (id,profile_id,name,description,created_at,updated_at) VALUES (?,?,?,'',?,?)", id, profile, name, w.Now(), w.Now())
		} else {
			_, err = w.Exec("INSERT INTO playlists (id,profile_id,name,description,revision,created_at,updated_at) VALUES (?,?,?,'',1,?,?)", id, profile, name, w.Now(), w.Now())
		}
		if err != nil {
			return out, err
		}
		if err := organisationRecordLink(w, run, access, kind, profile, id); err != nil {
			return out, err
		}
	}
	current, room, err := organisationGroupSize(w, kind, id)
	if err != nil {
		return out, err
	}
	if current+len(added) > room {
		return organisationRefused("too-large-for-lantern"), nil
	}
	if kind == "collection" {
		for _, entry := range added {
			if _, err := w.Exec(`INSERT INTO collection_titles VALUES (?,?,(SELECT COALESCE(MAX(position),0)+1 FROM collection_titles WHERE collection_id=?))`, id, entry.Native.TitleID, id); err != nil {
				return out, err
			}
		}
		for _, entry := range append(attach, reviewed.Represent...) {
			if err := organisationRecordEntry(w, run, access, kind, profile, entry, entry.Native.TitleID); err != nil {
				return out, err
			}
		}
		if len(added) > 0 {
			if _, err := w.Exec("UPDATE collections SET updated_at=? WHERE id=?", w.Now(), id); err != nil {
				return out, err
			}
		}
	} else {
		position, err := organisationCount(w, "SELECT COALESCE(MAX(position),0) FROM playlist_entries WHERE playlist_id=?", id)
		if err != nil {
			return out, err
		}
		for _, entry := range added {
			position++
			key := randomHex(16)
			if _, err := w.Exec("INSERT INTO playlist_entries (id,playlist_id,position,title_id,episode_id,added_at) VALUES (?,?,?,?,?,?)",
				key, id, position, entry.Native.TitleID, entry.Native.EpisodeID, w.Now()); err != nil {
				return out, err
			}
			if err := organisationRecordEntry(w, run, access, kind, profile, entry, key); err != nil {
				return out, err
			}
		}
		if len(added) > 0 {
			if err := touchPlaylist(w, id, w.Now()); err != nil {
				return out, err
			}
		}
	}
	out = organisationApplied{native: id, added: len(added), state: "unchanged"}
	if existing == "" {
		out.state = "created"
	} else if out.added > 0 {
		out.state = "updated"
	}
	return out, nil
}

func (h *jellyfinSourceOrganisation) apply(r *api.Request, config jellyfinMetadataConfig, run media.Row) (migrationPrepared, error) {
	var next media.Row
	id := scanText(run, "id")
	err := h.move.read(r, func(s *api.Scope) error {
		var err error
		next, err = migrationFirstRow(s, `SELECT a.*,g.kind,g.name group_name,g.ref group_ref FROM jellyfin_organisation_access a
			JOIN jellyfin_organisation_groups g ON g.run_id=a.run_id AND g.source_id=a.source_id
			WHERE a.run_id=? AND a.reviewed IS NOT NULL AND a.applied IS NULL
			ORDER BY g.kind,g.name,g.source_id,a.source_user_id LIMIT 1`, id)
		return err
	})
	if err != nil {
		return migrationPrepared{}, err
	}
	if next == nil {
		return migrationSimpleStep("done", emptyDetail{}, true, migrationObject("completed", true)), nil
	}
	reviewed, err := storedOrganisationReview(next)
	if err != nil || reviewed == nil {
		return migrationPrepared{}, err
	}
	group, user := scanText(next, "source_id"), scanText(next, "source_user_id")
	apply := false
	result := organisationApplied{native: organisationText(reviewed.Link)}
	switch reviewed.Outcome {
	case "skip":
		result.state = "skipped"
	case "unchanged":
		result.state = "unchanged"
		apply = len(reviewed.Represent) > 0
	case "create", "update":
		if err := h.pin(r, config, run); err != nil {
			return migrationPrepared{}, err
		}
		state, members, err := config.readOrganisationMembers(r.Context(), group, scanText(next, "kind"), user)
		if err != nil {
			return migrationPrepared{}, err
		}
		digest, err := organisationMembersDigest(members)
		if err != nil {
			return migrationPrepared{}, err
		}
		if state == "read" && digest == scanText(next, "members_digest") {
			apply = true
		} else {
			result = organisationApplied{state: "changed-in-jellyfin"}
		}
	default:
		result.state, result.reason = "refused", organisationOutcomeText[reviewed.Outcome]
	}
	return migrationPrepared{phase: "apply", cursor: migrationObject("last", group+":"+user), write: func(w *api.Writing) (any, error) {
		if apply {
			var err error
			result, err = applyReviewedOrganisation(w, run, next, *reviewed)
			if err != nil {
				return nil, err
			}
		}
		_, err := w.Exec(`UPDATE jellyfin_organisation_access SET applied=?,applied_reason=?,applied_count=?,native_id=?
			WHERE run_id=? AND source_id=? AND source_user_id=? AND applied IS NULL`,
			result.state, migrationPtr(result.reason), result.added, migrationPtr(result.native), id, group, user)
		return migrationObject("group", next["group_ref"].JS(), "applied", result.state), err
	}}, nil
}
