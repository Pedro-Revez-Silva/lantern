package routes

import (
	"database/sql"
	"errors"
	"net/http"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

const metadataSourceReviewMissing = "This review is not available."

type metadataSourceReviewRow struct {
	id, digest, state, config, serverID, serverName, serverVersion, library, kind, fields, payload string
	start, total, created, expires                                                                 int64
	receipt                                                                                        *string
}

func ownMetadataReview(s *api.Scope, id string) (metadataSourceReviewRow, error) {
	var row metadataSourceReviewRow
	err := s.QueryRow(`SELECT id,digest,state,config_revision,server_id,server_name,server_version,library_id,kind,fields,payload,
		start,total,created_at,expires_at,receipt FROM metadata_source_reviews WHERE id=? AND profile_id=? AND account_id=?`,
		id, s.Profile.ID, s.Profile.AccountID).Scan(&row.id, &row.digest, &row.state, &row.config, &row.serverID, &row.serverName,
		&row.serverVersion, &row.library, &row.kind, &row.fields, &row.payload, &row.start, &row.total, &row.created, &row.expires, &row.receipt)
	if errors.Is(err, sql.ErrNoRows) {
		return row, api.Fail(404, metadataSourceReviewMissing)
	}
	return row, err
}

type metadataReviewArtworkSlot struct {
	State   any     `json:"state"`
	Current any     `json:"current"`
	Preview *string `json:"preview"`
}

type metadataReviewArtwork struct {
	Poster   metadataReviewArtworkSlot `json:"poster"`
	Backdrop metadataReviewArtworkSlot `json:"backdrop"`
}

type metadataSourceReviewItem struct {
	Ref           any                   `json:"ref"`
	Name          any                   `json:"sourceName"`
	Year          any                   `json:"sourceYear"`
	State         any                   `json:"state"`
	Reason        any                   `json:"reason"`
	Title         any                   `json:"title"`
	Changes       any                   `json:"changes"`
	Kept          any                   `json:"kept"`
	Files         int                   `json:"files"`
	OtherEpisodes any                   `json:"otherEpisodes"`
	Identity      any                   `json:"identity"`
	Artwork       metadataReviewArtwork `json:"artwork"`
}

type metadataSourceReviewLibrary struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type metadataSourceReviewCounts struct {
	Ready   int `json:"ready"`
	Current int `json:"current"`
	Refused int `json:"refused"`
}

type metadataSourceReviewDTO struct {
	ID         string                      `json:"id"`
	Digest     string                      `json:"digest"`
	State      string                      `json:"state"`
	Library    metadataSourceReviewLibrary `json:"library"`
	Kind       string                      `json:"kind"`
	Start      int64                       `json:"start"`
	Total      int64                       `json:"total"`
	Fields     *jsjson.Object              `json:"fields"`
	Server     metadataServer              `json:"server"`
	Created    int64                       `json:"createdAt"`
	Expires    int64                       `json:"expiresAt"`
	Counts     metadataSourceReviewCounts  `json:"counts"`
	Items      []metadataSourceReviewItem  `json:"items"`
	Receipt    any                         `json:"receipt"`
	CanConfirm bool                        `json:"canConfirm"`
}

func parseMetadataPlans(value string) ([]any, error) {
	decoded, err := jsjson.Parse(value)
	rows, ok := decoded.([]any)
	if err != nil || !ok {
		return nil, sourceReviewRowError("plans")
	}
	return rows, nil
}

func (h MetadataService) metadataReviewDTO(s *api.Scope, row metadataSourceReviewRow) (metadataSourceReviewDTO, error) {
	out := metadataSourceReviewDTO{
		ID: row.id, Digest: row.digest, State: row.state, Library: metadataSourceReviewLibrary{ID: row.library, Name: row.library},
		Kind: row.kind, Start: row.start, Total: row.total, Fields: jsjson.NewObject(), Server: metadataServer{Name: row.serverName, Version: row.serverVersion},
		Created: row.created, Expires: row.expires, Items: []metadataSourceReviewItem{},
	}
	if out.State == "pending" && row.expires <= s.Now() {
		out.State = "expired"
	}
	fields, err := jsjson.Parse(row.fields)
	if err != nil {
		return out, sourceReviewRowError("fields")
	}
	out.Fields.Set("identity", false)
	jsjson.Spread(out.Fields, fields)
	if row.receipt != nil {
		out.Receipt, err = jsjson.Parse(*row.receipt)
		if err != nil {
			return out, sourceReviewRowError("receipt")
		}
	}
	if config, err := h.sources.jellyfin.configuration(s, h.media); err == nil {
		for _, m := range config.mappings {
			if m.library.ID == row.library && m.library.Name != "" {
				out.Library.Name = m.library.Name
				break
			}
		}
	}
	plans, err := parseMetadataPlans(row.payload)
	if err != nil {
		return out, err
	}
	for _, p := range plans {
		item := metadataSourceReviewItem{
			Ref: metadataField(p, "ref"), Name: metadataField(p, "sourceName"), Year: metadataField(p, "sourceYear"), State: metadataField(p, "state"),
			Reason: metadataField(p, "reason"), Title: metadataField(p, "title"), Changes: metadataField(p, "changes"), Kept: metadataField(p, "kept"),
			Files: lenOfMetadataArray(metadataField(p, "files")), OtherEpisodes: metadataField(p, "otherEpisodes"), Identity: metadataField(p, "identity"),
		}
		switch item.State {
		case "ready":
			out.Counts.Ready++
		case "current":
			out.Counts.Current++
		default:
			out.Counts.Refused++
		}
		result := func(slot string) metadataReviewArtworkSlot {
			art := metadataField(metadataField(p, "art"), slot)
			a := metadataReviewArtworkSlot{State: metadataField(art, "state"), Current: metadataField(art, "current")}
			if out.State == "pending" && a.State == "new" {
				preview := "/api/" + metadataSourcesPath + "/reviews/" + row.id + "/art/" + api.JSString(item.Ref) + "/" + slot
				a.Preview = &preview
			}
			return a
		}
		item.Artwork = metadataReviewArtwork{Poster: result("poster"), Backdrop: result("backdrop")}
		out.Items = append(out.Items, item)
	}
	out.CanConfirm = out.State == "pending" && out.Counts.Ready > 0
	return out, nil
}

func (h MetadataService) metadataSourceReview(r *api.Request, id string) (api.Response, error) {
	var out metadataSourceReviewDTO
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		row, err := ownMetadataReview(s, id)
		if err != nil {
			return err
		}
		out, err = h.metadataReviewDTO(s, row)
		return err
	})
	return presentationResponse(out), err
}

type metadataReviewProposal struct {
	library, kind string
	start         int64
	fields        metadataSourceFields
}

func metadataReviewInput(raw any) (metadataReviewProposal, error) {
	msg := api.Fail(400, "Choose a library, a kind and what to import.")
	object, err := api.StrictShape(raw,
		api.Field{Name: "library", Check: api.Text(api.Length(1, 32))},
		api.Field{Name: "kind", Check: api.OneOf("movie", "series")},
		api.Field{Name: "start", Check: api.Integer(0, 1000000)},
		api.Field{Name: "fields", Check: func(value any) (any, bool) {
			f, err := api.StrictShape(value, api.Field{Name: "artwork", Check: api.Boolean()}, api.Field{Name: "details", Check: api.Boolean()},
				api.Field{Name: "identity", Check: api.Boolean(), Optional: true})
			selected := err == nil && (metadataField(f, "artwork") == true || metadataField(f, "details") == true || metadataField(f, "identity") == true)
			return f, selected
		}},
	)
	if err != nil {
		return metadataReviewProposal{}, msg
	}
	fields := metadataField(object, "fields")
	out := metadataReviewProposal{
		library: metadataField(object, "library").(string), kind: metadataField(object, "kind").(string),
		fields: metadataSourceFields{Artwork: metadataField(fields, "artwork") == true, Details: metadataField(fields, "details") == true},
	}
	out.start, _ = metadataInt(metadataField(object, "start"), 0, 1000000)
	if metadataField(fields, "identity") == true {
		out.fields.Identity = jsjson.Some(true)
	}
	return out, nil
}

func (h MetadataService) metadataSourceCreate(r *api.Request) (api.Response, error) {
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := metadataReviewInput(raw)
	if err != nil {
		return api.Response{}, err
	}
	config, err := h.sourceConfiguration(r)
	if err != nil {
		return api.Response{}, err
	}
	mapping, err := config.mapping(input.library, input.kind)
	if err != nil {
		return api.Response{}, err
	}
	server, err := config.server(r.Context())
	if err != nil {
		return api.Response{}, err
	}
	guard := func(s *api.Scope) error { return h.sourceGuard(s, config.revision) }
	if err := r.Read(guard); err != nil {
		return api.Response{}, err
	}
	page, err := config.page(r.Context(), mapping, server.id, input.kind, input.start)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(guard); err != nil {
		return api.Response{}, err
	}
	if len(page.items) == 0 {
		return api.Response{}, api.Fail(404, "Jellyfin has no items on this page of the library.")
	}
	batch := jellyfinImportBatch{config: config, mapping: mapping, server: server, kind: input.kind, fields: input.fields}
	plans, err := h.planMetadataSource(r, batch, page, input.start)
	if err != nil {
		return api.Response{}, err
	}
	staged, err := h.fetchMetadataArtwork(r, batch, plans)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(guard); err != nil {
		return api.Response{}, err
	}
	for i, p := range plans {
		identity, _ := p.Identity.Get()
		if p.State == "ready" && len(p.Changes) == 0 && p.Art.Poster.State != "new" && p.Art.Backdrop.State != "new" && identity.State != "new" {
			plans[i].State = "current"
		}
	}
	reviewID := randomHex(16)
	digest, err := metadataDigest(struct {
		ReviewID string               `json:"reviewId"`
		Profile  string               `json:"profile"`
		Account  string               `json:"account"`
		Config   string               `json:"config"`
		Server   string               `json:"server"`
		Library  string               `json:"library"`
		Kind     string               `json:"kind"`
		Start    int64                `json:"start"`
		Total    int64                `json:"total"`
		Fields   metadataSourceFields `json:"fields"`
		Plans    []metadataSourcePlan `json:"plans"`
	}{reviewID, r.Profile.ID, r.Profile.AccountID, config.revision, server.id, input.library, input.kind, input.start, page.total, input.fields, plans})
	if err != nil {
		return api.Response{}, err
	}
	rawFields, err := jsjson.Marshal(input.fields)
	if err != nil {
		return api.Response{}, err
	}
	rawPayload, err := jsjson.Marshal(plans)
	if err != nil {
		return api.Response{}, err
	}
	created := r.Now()
	err = r.Write(func(w *api.Writing) error {
		if err := guard(&w.Scope); err != nil {
			return err
		}
		for _, p := range plans {
			if p.Title != nil {
				current, err := metadataNativeFacts(&w.Scope, p.Title.ID, p.Files)
				if err != nil {
					return err
				}
				if p.Native == nil || *p.Native != current {
					return api.Fail(409, jellyfinMetadataChanged)
				}
			}
		}
		if _, err := w.Exec(`DELETE FROM metadata_source_review_art WHERE review_id IN(SELECT id FROM metadata_source_reviews WHERE state<>'pending' OR expires_at<=?)`, created); err != nil {
			return err
		}
		if _, err := w.Exec(`DELETE FROM metadata_source_reviews WHERE state<>'confirmed' AND created_at<? AND id NOT IN(SELECT review_id FROM metadata_source_review_art)`, created-86400000); err != nil {
			return err
		}
		if _, err := w.Exec(`DELETE FROM metadata_source_review_art WHERE review_id IN(SELECT id FROM metadata_source_reviews
			WHERE profile_id=? AND account_id=? AND state='pending')`, w.Profile.ID, w.Profile.AccountID); err != nil {
			return err
		}
		if _, err := w.Exec(`UPDATE metadata_source_reviews SET state='superseded' WHERE profile_id=? AND account_id=? AND state='pending'`, w.Profile.ID, w.Profile.AccountID); err != nil {
			return err
		}
		if _, err := w.Exec(`INSERT INTO metadata_source_reviews(id,digest,profile_id,account_id,config_revision,server_id,server_name,server_version,
			library_id,kind,start,total,fields,payload,state,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)`,
			reviewID, digest, w.Profile.ID, w.Profile.AccountID, config.revision, server.id, server.Name, server.Version, input.library, input.kind, input.start, page.total,
			string(rawFields), string(rawPayload), created, created+15*60000); err != nil {
			return err
		}
		for _, art := range staged {
			image := art.image
			if _, err := w.Exec(`INSERT INTO metadata_source_review_art(review_id,ref,slot,sha256,mime,width,height,bytes) VALUES(?,?,?,?,?,?,?,?)`,
				reviewID, art.ref, art.slot, image.sha, image.mime, image.width, image.height, image.data); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	res, err := h.metadataSourceReview(r, reviewID)
	res.Status = http.StatusCreated
	return res, err
}

func (h MetadataService) metadataSourceDiscard(r *api.Request, id string) (api.Response, error) {
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.StrictShape(raw, api.Field{Name: "digest", Check: api.Text(api.Matches(metadataReviewDigest))})
	if err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		row, err := ownMetadataReview(&w.Scope, id)
		if err != nil {
			return err
		}
		if row.digest != metadataField(input, "digest") {
			return api.Fail(409, "This review changed. Reload it.")
		}
		if row.state == "pending" {
			if _, err := w.Exec("UPDATE metadata_source_reviews SET state='discarded' WHERE id=?", id); err != nil {
				return err
			}
			_, err = w.Exec("DELETE FROM metadata_source_review_art WHERE review_id=?", id)
		}
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return h.metadataSourceReview(r, id)
}

func metadataReviewPending(row metadataSourceReviewRow, now int64) error {
	if row.state == "confirmed" {
		return nil
	}
	if row.state == "restored" {
		return api.Fail(409, "This review was made before a restore. Review again; nothing was changed.")
	}
	if row.state != "pending" {
		return api.Fail(409, "This review is no longer current. Review again; nothing was changed.")
	}
	if row.expires <= now {
		return api.Fail(409, "This review expired. Review again; nothing was changed.")
	}
	return nil
}

func metadataReviewReplay(row metadataSourceReviewRow) (*jsjson.Object, error) {
	if row.receipt == nil {
		return nil, sourceReviewRowError("receipt")
	}
	decoded, err := jsjson.Parse(*row.receipt)
	out, ok := decoded.(*jsjson.Object)
	if err != nil || !ok {
		return nil, sourceReviewRowError("receipt")
	}
	out.Set("duplicate", true)
	return out, nil
}
