package routes

import (
	"errors"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

const (
	metadataReviewChanged     = "This review changed. Reload it before confirming."
	metadataReviewFileChanged = "A reviewed Lantern file changed since the review. Scan the library, then review again; nothing was changed."
	metadataReviewFileWait    = "A reviewed Lantern file changed while confirmation waited. Scan the library, then review again; nothing was changed."
)

type sourceConfirmPlan struct {
	id, itemID, ref   string
	title, apply, art any
	native            string
	identity          *int64
	fields            []string
	files             []metadataSourceFile
}

func confirmMetadataPlans(payload string) ([]sourceConfirmPlan, error) {
	raw, err := parseMetadataPlans(payload)
	if err != nil {
		return nil, err
	}
	plans := []sourceConfirmPlan{}
	for _, v := range raw {
		if metadataField(v, "state") != "ready" {
			continue
		}
		p := sourceConfirmPlan{
			title: metadataField(v, "title"), apply: metadataField(v, "apply"), art: metadataField(v, "art"),
			fields: []string{}, files: []metadataSourceFile{},
		}
		p.id, _ = metadataField(p.title, "id").(string)
		p.itemID, _ = metadataField(v, "jellyfinId").(string)
		p.ref, _ = metadataField(v, "ref").(string)
		p.native, _ = metadataField(v, "native").(string)
		if p.id == "" || !metadataReviewID.MatchString(p.itemID) || !metadataReviewID.MatchString(p.ref) || !metadataReviewDigest.MatchString(p.native) {
			return nil, sourceReviewRowError("ready plan")
		}
		if identity := metadataField(v, "identity"); metadataField(identity, "state") == "new" {
			provider, ok := metadataInt(metadataField(identity, "providerId"), 1, 2147483647)
			if !ok {
				return nil, sourceReviewRowError("provider identity")
			}
			p.identity = &provider
		}
		changes, ok := metadataField(v, "changes").([]any)
		if !ok {
			return nil, sourceReviewRowError("changes")
		}
		for _, d := range changes {
			field, _ := metadataField(d, "field").(string)
			switch field {
			case "name", "year", "overview", "genres":
				p.fields = append(p.fields, field)
			default:
				return nil, sourceReviewRowError("change field")
			}
		}
		files, ok := metadataField(v, "files").([]any)
		if !ok || len(files) == 0 || len(files) > 8 {
			return nil, sourceReviewRowError("files")
		}
		for _, file := range files {
			id, _ := metadataField(file, "fileId").(string)
			path, _ := metadataField(file, "path").(string)
			identity := metadataField(file, "identity")
			dev, _ := metadataField(identity, "device").(string)
			ino, _ := metadataField(identity, "inode").(string)
			size, _ := metadataField(identity, "size").(string)
			mtime, _ := metadataField(identity, "mtime").(string)
			if id == "" || path == "" || dev == "" || ino == "" || size == "" || mtime == "" {
				return nil, sourceReviewRowError("file identity")
			}
			p.files = append(p.files, metadataSourceFile{id, path, metadataSourceFileIdentity{dev, ino, size, mtime}})
		}
		plans = append(plans, p)
	}
	return plans, nil
}

func (h MetadataService) confirmMetadataFiles(s *api.Scope, p sourceConfirmPlan, library, message string) error {
	for _, file := range p.files {
		actual, state, _, err := h.metadataFileIdentity(s, file.Path, library)
		if err != nil {
			return err
		}
		if state != "" || actual != file.Identity {
			return api.Fail(409, message)
		}
	}
	return nil
}

func (h MetadataService) confirmSourcePlan(s *api.Scope, row metadataSourceReviewRow, p sourceConfirmPlan) error {
	if err := h.confirmMetadataFiles(s, p, row.library, metadataReviewFileWait); err != nil {
		return err
	}
	native, err := metadataNativeFacts(s, p.id, p.files)
	if err != nil {
		return err
	}
	if native != p.native {
		return api.Fail(409, "A reviewed Lantern title changed since the review. Review again; nothing was changed.")
	}
	other, err := sourceIdentityConflict(s, row.serverID, p.itemID, p.id, nil)
	if err != nil {
		return err
	}
	if other != "" {
		return api.Fail(409, "Another import linked one of these titles since the review. Review again.")
	}
	name, year := metadataField(p.apply, "name"), metadataField(p.apply, "year")
	if name != nil || year != nil {
		if name == nil {
			name = metadataField(p.title, "name")
		}
		if year == nil {
			year = metadataField(p.title, "year")
		}
		n, ok := metadataInt(year, -metadataSafeInt, metadataSafeInt)
		if !ok {
			return sourceReviewRowError("year")
		}
		same, err := sourceSameName(s, p.id, row.kind, api.JSString(name), n)
		if err != nil {
			return err
		}
		if same {
			return api.Fail(409, "Another Lantern title now has a reviewed name and year. Review again.")
		}
	}
	if p.identity != nil {
		problem, err := sourceIdentityProblem(s, row.serverID, p.itemID, p.id, row.kind, *p.identity)
		if err != nil {
			return err
		}
		if problem != "" {
			return api.Fail(409, "Another import or link matched this TMDB title since the review. Review again; nothing was changed.")
		}
	}
	return nil
}

type metadataImportReceipt struct {
	ReviewID   string               `json:"reviewId"`
	Digest     string               `json:"digest"`
	At         int64                `json:"at"`
	Titles     int                  `json:"titles"`
	Posters    int                  `json:"posters"`
	Backdrops  int                  `json:"backdrops"`
	Details    int                  `json:"details"`
	Identities jsjson.Optional[int] `json:"identities"`
	Duplicate  bool                 `json:"duplicate"`
}

func (h MetadataService) metadataSourceConfirm(r *api.Request, id string) (api.Response, error) {
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.StrictShape(raw, api.Field{Name: "digest", Check: api.Text(api.Matches(metadataReviewDigest))},
		api.Field{Name: "acknowledge", Check: metadataConfirmed})
	if err != nil {
		return api.Response{}, api.Fail(400, "Acknowledge the reviewed changes to confirm them.")
	}
	digest := metadataField(input, "digest").(string)
	validate := func(s *api.Scope) (metadataSourceReviewRow, error) {
		if err := metadataAdministrator(s); err != nil {
			return metadataSourceReviewRow{}, err
		}
		row, err := ownMetadataReview(s, id)
		if err != nil {
			return row, err
		}
		if row.digest != digest {
			return row, api.Fail(409, metadataReviewChanged)
		}
		return row, metadataReviewPending(row, s.Now())
	}
	var initial metadataSourceReviewRow
	if err := r.Read(func(s *api.Scope) error {
		var err error
		initial, err = validate(s)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if initial.state == "confirmed" {
		replay, err := metadataReviewReplay(initial)
		return presentationResponse(replay), err
	}
	plans, err := confirmMetadataPlans(initial.payload)
	if err != nil {
		return api.Response{}, err
	}
	if len(plans) == 0 {
		return api.Response{}, api.Fail(409, "This review has nothing to apply.")
	}
	config, err := h.sourceConfiguration(r)
	if err != nil {
		return api.Response{}, err
	}
	if config.revision != initial.config {
		return api.Response{}, api.Fail(409, jellyfinMetadataStale)
	}
	server, err := config.server(r.Context())
	if err != nil {
		return api.Response{}, err
	}
	guard := func(s *api.Scope) error { return h.sourceGuard(s, config.revision) }
	if err := r.Read(guard); err != nil {
		return api.Response{}, err
	}
	if server.id != initial.serverID {
		return api.Response{}, api.Fail(409, jellyfinMetadataStale)
	}
	err = r.Read(func(s *api.Scope) error {
		if err := guard(s); err != nil {
			return err
		}
		for _, p := range plans {
			if err := h.confirmMetadataFiles(s, p, initial.library, metadataReviewFileChanged); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	var receipt any
	at := r.Now()
	err = r.Write(func(w *api.Writing) error {
		if err := guard(&w.Scope); err != nil {
			return err
		}
		row, err := validate(&w.Scope)
		if err != nil {
			return err
		}
		if row.state == "confirmed" {
			receipt, err = metadataReviewReplay(row)
			return err
		}
		for _, p := range plans {
			if err := h.confirmSourcePlan(&w.Scope, row, p); err != nil {
				return err
			}
		}
		images, err := metadataSourceImages(&w.Scope, id)
		if err != nil {
			return err
		}
		result, err := applySourcePlans(w, row, plans, images, at)
		if err != nil {
			return err
		}
		receipt = result
		encoded, err := jsjson.Marshal(result)
		if err != nil {
			return err
		}
		if _, err := w.Exec(`UPDATE metadata_source_reviews SET state='confirmed',confirmed_at=?,receipt=? WHERE id=?`, at, string(encoded), id); err != nil {
			return err
		}
		_, err = w.Exec("DELETE FROM metadata_source_review_art WHERE review_id=?", id)
		return err
	})
	return presentationResponse(receipt), err
}

type metadataArtKey struct{ ref, slot string }

func metadataSourceImages(s *api.Scope, reviewID string) (map[metadataArtKey]metadataImageFile, error) {
	rows, err := s.Query("SELECT ref,slot,sha256,mime,width,height,bytes FROM metadata_source_review_art WHERE review_id=?", reviewID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	images := map[metadataArtKey]metadataImageFile{}
	unique := map[string]int64{}
	for rows.Next() {
		var key metadataArtKey
		var i metadataImageFile
		if err := rows.Scan(&key.ref, &key.slot, &i.sha, &i.mime, &i.width, &i.height, &i.data); err != nil {
			return nil, err
		}
		if !metadataReviewDigest.MatchString(i.sha) {
			return nil, sourceReviewRowError("artwork hash")
		}
		images[key] = i
		unique[i.sha] = int64(len(i.data))
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	var size int64
	err = s.QueryRow("SELECT COALESCE(SUM(size),0) FROM artwork_blobs").Scan(&size)
	if err != nil {
		return nil, err
	}
	for sha, n := range unique {
		exists, err := catalogueHas(s, "SELECT 1 FROM artwork_blobs WHERE sha256=?", sha)
		if err != nil {
			return nil, err
		}
		if !exists {
			size += n
		}
	}
	if size > 2*1024*1048576 {
		return nil, api.Fail(507, "Lantern’s imported artwork storage is full. Nothing was changed.")
	}
	return images, nil
}

func applySourcePlans(w *api.Writing, row metadataSourceReviewRow, plans []sourceConfirmPlan, images map[metadataArtKey]metadataImageFile, at int64) (metadataImportReceipt, error) {
	receipt := metadataImportReceipt{ReviewID: row.id, Digest: row.digest, At: at, Titles: len(plans)}
	identityCount := 0
	rawFields, err := jsjson.Parse(row.fields)
	if err != nil {
		return receipt, sourceReviewRowError("fields")
	}
	for _, p := range plans {
		changeID := randomHex(16)
		before, err := singleMetadataRow(&w.Scope, "name year overview genres poster backdrop",
			"SELECT name,year,overview,genres,poster,backdrop FROM titles WHERE id=?", p.id)
		if err != nil {
			return receipt, err
		}
		if before == nil {
			return receipt, api.Fail(409, jellyfinMetadataChanged)
		}
		after := jsjson.NewObject()
		jsjson.Spread(after, before)
		for _, field := range []string{"name", "year", "overview", "genres"} {
			if value := metadataField(p.apply, field); value != nil {
				if field == "genres" {
					encoded, err := jsjson.Marshal(value)
					if err != nil {
						return receipt, err
					}
					value = string(encoded)
				}
				after.Set(field, value)
			}
		}
		fields := p.fields
		if len(fields) > 0 {
			receipt.Details++
		}
		for _, slot := range metadataSourceSlots {
			planned := metadataField(p.art, slot)
			if metadataField(planned, "state") != "new" {
				continue
			}
			image, ok := images[metadataArtKey{p.ref, slot}]
			if !ok || image.sha != metadataField(planned, "sha256") {
				return receipt, api.Fail(409, "This review’s images are no longer available. Review again.")
			}
			url, err := publishMetadataArtwork(w, p.id, slot, row.serverID, p.itemID, changeID, at, image)
			if err != nil {
				return receipt, err
			}
			after.Set(slot, url)
			fields = append(fields, slot)
			if slot == "poster" {
				receipt.Posters++
			} else {
				receipt.Backdrops++
			}
		}
		if len(fields) > 0 {
			if _, err := w.Exec("UPDATE titles SET name=?,year=?,overview=?,genres=?,poster=?,backdrop=? WHERE id=?",
				metadataField(after, "name"), metadataField(after, "year"), metadataField(after, "overview"), metadataField(after, "genres"), metadataField(after, "poster"), metadataField(after, "backdrop"), p.id); err != nil {
				return receipt, err
			}
		}
		if p.identity != nil {
			if _, err := w.Exec(`INSERT INTO metadata_source_identities(source,server_id,item_id,kind,provider,provider_id,title_id,review_id,change_id,actor_id,at)
				VALUES('jellyfin',?,?,?,'tmdb',?,?,?,?,?,?)`, row.serverID, p.itemID, row.kind, *p.identity, p.id, row.id, changeID, w.Profile.ID, at); err != nil {
				return receipt, err
			}
			fields = append(fields, "identity")
			identityCount++
		}
		linked, err := sourceLink(&w.Scope, row.serverID, p.itemID)
		if err != nil {
			return receipt, err
		}
		if linked == "" {
			if _, err := w.Exec(`INSERT INTO metadata_source_links(source,server_id,item_id,kind,title_id,library_id,change_id,at)
				VALUES('jellyfin',?,?,?,?,?,?,?)`, row.serverID, p.itemID, row.kind, p.id, row.library, changeID, at); err != nil {
				return receipt, err
			}
		}
		raw, err := jsjson.Marshal([]any{fields, before, after})
		if err != nil {
			return receipt, err
		}
		parsed, err := jsjson.Parse(string(raw))
		if err != nil {
			return receipt, err
		}
		values, ok := parsed.([]any)
		if !ok || len(values) != 3 {
			return receipt, errors.New("invalid source change record")
		}
		args := []any{changeID, row.id, p.id, row.serverID, p.itemID, w.Profile.ID, w.Profile.AccountID}
		for _, v := range values {
			document, err := jsjson.Marshal(v)
			if err != nil {
				return receipt, err
			}
			args = append(args, string(document))
		}
		args = append(args, at)
		if _, err := w.Exec(`INSERT INTO metadata_source_changes(id,review_id,title_id,source,server_id,item_id,actor_id,actor_account_id,fields,before,after,at)
			VALUES(?,?,?,'jellyfin',?,?,?,?,?,?,?,?)`, args...); err != nil {
			return receipt, err
		}
	}
	if metadataField(rawFields, "identity") == true {
		receipt.Identities = jsjson.Some(identityCount)
	}
	return receipt, nil
}
