package routes

import (
	"errors"
	"net/http"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

func (d *DVRCapture) programmeSearchHTTP(r *api.Request) (api.Response, error) {
	if err := r.RateLimit("programme-search:"+r.Device, 120); err != nil {
		return api.Response{}, err
	}
	if r.HTTP.Method != http.MethodGet {
		return api.Response{}, api.Fail(404, "Unknown programme search endpoint.")
	}
	request, err := parseTVProgrammeRequest(r)
	if err != nil {
		return api.Response{}, err
	}
	if err := d.refreshRuleSource(r); err != nil {
		return api.Response{}, err
	}
	var response any
	err = r.Read(func(s *api.Scope) error {
		model, err := d.nativeProgrammeSearchModel(s)
		if err != nil {
			return err
		}
		response, err = model.programmeSearch(request)
		return err
	})
	return api.JSON(response), err
}

func (d *DVRCapture) nativeProgrammeSearchModel(s *api.Scope) (tvGuideModel, error) {
	l := d.live
	g := l.catalog
	snapshot, err := g.snapshot(s, false)
	if err != nil {
		return tvGuideModel{}, err
	}
	catalogue := g.currentCatalog()
	revision, err := liveCatalogRevision(s)
	if err != nil {
		return tvGuideModel{}, err
	}
	source := &tvProgrammeSource{Loaded: catalogue.revision != "" && catalogue.revision == revision,
		Problem: l.viewers.policyErr != nil || g.selection.problem != ""}
	snapshot.ProgrammeSource = source
	if source.Loaded && !source.Problem {
		for channel, feed := range snapshot.Channels {
			item := catalogue.channels[channel]
			if item.URL == nil {
				return tvGuideModel{}, errTVCatalogChanged
			}
			binding := l.providerSource(item, revision)
			if entry, selected := g.selection.entries[channel]; selected {
				if err := verifyTVProgramme(s, channel, binding.address, entry); err != nil {
					var refusal *api.Error
					if errors.As(err, &refusal) {
						continue
					}
					return tvGuideModel{}, err
				}
			}
			feed.Configuration = l.recordingBinding(item, binding)
			snapshot.Channels[channel] = feed
		}
	}
	return (tvGuideRoutes{queries: l.env}).readModel(s, snapshot)
}

const dvrProgrammeReviewChanged = "This airing changed or has started since you reviewed it. Review the programme again before recording."

type programmeReviewReceipt struct {
	key, nonce, seal, options string
	channel, programme        string
}

func newProgrammeReviewReceipt(channel string, input fields) (*programmeReviewReceipt, error) {
	token, programme := input.text("review"), input.text("programmeId")
	nonce, seal, _ := strings.Cut(token, ".")
	encoded, err := jsjson.Marshal([]any{channel, programme, input.value("paddingBeforeSeconds"),
		input.value("paddingAfterSeconds"), input.value("priority")})
	if err != nil {
		return nil, err
	}
	return &programmeReviewReceipt{
		key: digestText(token), nonce: nonce, seal: seal, channel: channel, programme: programme, options: string(encoded),
	}, nil
}

func (p programmeReviewReceipt) replay(w *api.Writing) (string, error) {
	receipt, err := firstRow(w, `SELECT recording_id FROM tv_programme_review_receipts
		WHERE review=? AND profile_id=? AND options=?`, p.key, w.Profile.ID, p.options)
	if err != nil || receipt == nil {
		return "", err
	}
	recording, err := firstRow(w, "SELECT id FROM dvr_recordings WHERE id=? AND profile_id=?", receipt["recording_id"].JS(), w.Profile.ID)
	if err != nil {
		return "", err
	}
	if recording == nil {
		return "", api.Fail(409, "This confirmation’s recording is no longer available. Review the programme again.")
	}
	return tunerRowText(recording, "id"), nil
}

func (d *DVRCapture) verifyReviewedProgramme(w *api.Writing, p *programmeReviewReceipt) error {
	if !validTVProgrammeID(p.channel, p.programme) {
		return api.Fail(409, dvrProgrammeReviewChanged)
	}
	model, err := d.nativeProgrammeSearchModel(&w.Scope)
	if err != nil {
		return err
	}
	_, facts, err := model.programmeReviewFacts(tvProgrammeRequest{channel: p.channel, programme: p.programme})
	var refusal *api.Error
	if errors.As(err, &refusal) && refusal.Status == 404 || err == nil && digestText(p.nonce+":"+facts) != p.seal {
		return api.Fail(409, dvrProgrammeReviewChanged)
	}
	return err
}

func (p programmeReviewReceipt) remember(w *api.Writing, recording string) error {
	if _, err := w.Exec("DELETE FROM tv_programme_review_receipts WHERE created_at<?", w.Now()-8*86400000); err != nil {
		return err
	}
	_, err := w.Exec("INSERT INTO tv_programme_review_receipts VALUES (?,?,?,?,?)", p.key, w.Profile.ID, p.options, recording, w.Now())
	return err
}
