package routes

import (
	"lantern/internal/api"
	"lantern/internal/media"
)

type keepTarget struct {
	keepScope
	Name         string `json:"name"`
	TitleID      any    `json:"titleId"`
	EpisodeID    any    `json:"episodeId"`
	EpisodeName  any    `json:"episodeName"`
	Season       any    `json:"season"`
	Number       any    `json:"number"`
	VersionLabel any    `json:"versionLabel"`
	Combined     bool   `json:"combined"`
}

type keepSnapshot struct {
	target      keepTarget
	fingerprint string
	physical    *arrFileProof
}

type keepStatus struct {
	Target                  keepTarget `json:"target"`
	Kept                    bool       `json:"kept"`
	EffectiveKept           bool       `json:"effectiveKept"`
	ProtectedByAnotherScope bool       `json:"protectedByAnotherScope"`
	Revision                int64      `json:"revision"`
	ChangedAt               any        `json:"changedAt"`
	ChangedByYou            bool       `json:"changedByYou"`
}

func (e recordingEnv) keepTarget(s *api.Scope, scope keepScope) (keepSnapshot, error) {
	unavailable := api.Fail(404, "Media protection target unavailable.")
	result := keepSnapshot{target: keepTarget{keepScope: scope}}
	if scope.Kind == "recording" {
		row, err := firstRow(s, "SELECT * FROM dvr_recordings WHERE id=?", scope.ID)
		if err != nil {
			return result, err
		}
		if row == nil {
			return result, unavailable
		}
		rating, err := e.classification(s, row)
		if err != nil {
			return result, err
		}
		if s.Profile.AgeLimit != nil && (rating == nil || !(api.Number(rating) <= api.Number(s.Profile.AgeLimit))) {
			return result, unavailable
		}
		result.target.Name = api.JSString(row["title"].JS())
		result.fingerprint, err = cleanupDigest([]any{row["id"].JS(), row["title"].JS(), row["channel_id"].JS(),
			row["profile_id"].JS(), row["starts_at"].JS(), row["ends_at"].JS()})
		return result, err
	}
	var file, episode media.Row
	var err error
	switch scope.Kind {
	case "file":
		file, err = firstRow(s, "SELECT rowid native_rowid,* FROM files WHERE id=?", scope.ID)
		if err == nil && (file == nil || file["source"].JS() == "demo") {
			return result, unavailable
		}
		if err == nil && file["episode_id"].Truthy() {
			episode, err = firstRow(s, "SELECT * FROM episodes WHERE id=?", file["episode_id"].JS())
		}
	case "episode":
		episode, err = firstRow(s, "SELECT * FROM episodes WHERE id=?", scope.ID)
		if err == nil && episode == nil {
			return result, unavailable
		}
	}
	if err != nil {
		return result, err
	}
	var titleID any = scope.ID
	if scope.Kind == "episode" {
		titleID = episode["title_id"].JS()
	}
	if file != nil {
		titleID = file["title_id"].JS()
	}
	title, err := firstRow(s, "SELECT * FROM titles WHERE id=?", titleID)
	if err != nil {
		return result, err
	}
	if title == nil || title["sample"].Truthy() || !s.AgeAllows(title["age_rating"]) {
		return result, unavailable
	}
	result.target.Name = api.JSString(title["name"].JS())
	result.target.TitleID = title["id"].JS()
	result.target.EpisodeID = episode["id"].JS()
	result.target.EpisodeName = episode["name"].JS()
	result.target.Season = episode["season"].JS()
	result.target.Number = episode["number"].JS()
	var episodeFacts, fileFacts any
	if episode != nil {
		episodeFacts = []any{episode["id"].JS(), episode["title_id"].JS(), episode["season"].JS(), episode["number"].JS(), episode["name"].JS()}
	}
	if file != nil {
		fileFacts, err = result.keepFileFacts(s, file)
		if err != nil {
			return result, err
		}
	}
	result.fingerprint, err = cleanupDigest([]any{result.target, title["kind"].JS(), title["year"].JS(), title["age_rating"].JS(), episodeFacts, fileFacts})
	return result, err
}

func (result *keepSnapshot) keepFileFacts(s *api.Scope, file media.Row) ([]any, error) {
	var labelFacts any
	label, err := orphanOptionalRow(s, "media_version_labels", "SELECT label,edition,note FROM media_version_labels WHERE file_id=?", file["id"].JS())
	if err != nil {
		return nil, err
	}
	if label != nil {
		result.target.VersionLabel = label["label"].JS()
		labelFacts = struct {
			Label   any `json:"label"`
			Edition any `json:"edition"`
			Note    any `json:"note"`
		}{label["label"].JS(), label["edition"].JS(), label["note"].JS()}
	}
	combined, err := orphanOptionalRow(s, "combined_episode_sets", "SELECT 1 FROM combined_episode_sets WHERE file_id=?", file["id"].JS())
	if err != nil {
		return nil, err
	}
	result.target.Combined = combined != nil
	if path, ok := file["path"].Text(); ok {
		if proof, ok := arrCatalogueIdentity(path); ok {
			result.physical = &proof
		}
	}
	return []any{file["native_rowid"].JS(), file["id"].JS(), file["title_id"].JS(), file["episode_id"].JS(),
		file["path"].JS(), file["source"].JS(), file["library_id"].JS(), result.physical, labelFacts}, nil
}

func directKeep(q recordingQueries, scope keepScope) (media.Row, error) {
	return firstRow(q, "SELECT * FROM media_keep_current WHERE scope=? AND scope_id=?", scope.Kind, scope.ID)
}

func (e recordingEnv) readKeep(r *api.Request, scope keepScope) (result keepStatus, err error) {
	err = r.Read(func(s *api.Scope) error {
		if err := keepAdmin(s); err != nil {
			return err
		}
		target, err := e.keepTarget(s, scope)
		if err != nil {
			return err
		}
		result, err = mediaKeepStatus(s, target)
		return err
	})
	return result, err
}

func mediaKeepStatus(s *api.Scope, snapshot keepSnapshot) (keepStatus, error) {
	scope := snapshot.target.keepScope
	row, err := directKeep(s, scope)
	if err != nil {
		return keepStatus{}, err
	}
	kept := row["kept"].JS() == float64(1)
	var inherited, changedByYou bool
	if !kept {
		switch scope.Kind {
		case "file":
			inherited, err = filePermanentlyKept(s, scope.ID, snapshot.physical)
		case "recording":
			_, inherited, err = lifecycleRecordingKeeps(s, scope.ID)
		case "episode":
			inherited, err = keepMarked(s, "title", snapshot.target.TitleID)
		}
		if err != nil {
			return keepStatus{}, err
		}
	}
	if row != nil {
		actor, err := firstRow(s, "SELECT actor_id FROM media_keep_changes WHERE id=?", row["change_id"].JS())
		if err != nil {
			return keepStatus{}, err
		}
		changedByYou = actor["actor_id"].JS() == s.Profile.ID
	}
	revision, _ := cleanupRevision(row["revision"].JS())
	return keepStatus{snapshot.target, kept, kept || inherited, inherited, revision, row["updated_at"].JS(), changedByYou}, nil
}
