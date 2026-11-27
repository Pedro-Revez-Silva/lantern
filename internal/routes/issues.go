package routes

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"net/http"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/store"
)

var issueTables = []store.Table{
	{Name: "issues", Columns: []string{"id", "profile_id", "title_id", "episode_id", "category", "state", "description", "created_at", "updated_at"}},
	{Name: "issue_comments", Columns: []string{"id", "issue_id", "profile_id", "message", "state", "created_at"}},
	{Name: "notifications", Columns: []string{"id", "profile_id", "title_id", "event_key", "kind", "message", "issue_id"}},
	{Name: "titles", Columns: []string{"id", "name", "age_rating"}},
	{Name: "episodes", Columns: []string{"id", "title_id", "name"}},
	{Name: "files", Columns: []string{"title_id", "library_id"}},
}

var issueCategories = []string{"playback", "audio", "subtitles", "quality", "missing", "other"}

var issueReportFields = []api.Field{
	{Name: "titleId", Check: api.Text(api.Length(0, 100))},
	{Name: "episodeId", Check: api.Text(api.Length(0, 100)), Optional: true},
	{Name: "category", Check: api.OneOf(issueCategories...)},
	{Name: "description", Check: api.Text(api.Trim, api.Length(5, 4000))},
}

var issueCommentFields = []api.Field{
	{Name: "message", Check: api.Text(api.Trim, api.Length(0, 4000)), Optional: true},
	{Name: "state", Check: api.OneOf("open", "in-progress", "resolved", "closed"), Optional: true},
}

type issueComment struct {
	ID      any `json:"id"`
	Author  any `json:"author"`
	Message any `json:"message"`
	State   any `json:"state"`
	At      any `json:"at"`
}

type mediaIssue struct {
	ID          any            `json:"id"`
	TitleID     any            `json:"titleId"`
	TitleName   any            `json:"titleName"`
	EpisodeID   any            `json:"episodeId"`
	EpisodeName any            `json:"episodeName"`
	Category    any            `json:"category"`
	State       any            `json:"state"`
	Description any            `json:"description"`
	CreatedAt   any            `json:"createdAt"`
	UpdatedAt   any            `json:"updatedAt"`
	ReportedBy  any            `json:"reportedBy"`
	Own         bool           `json:"own"`
	Comments    []issueComment `json:"comments"`
}

type issueRecord struct {
	id, profileID, titleID, episodeID, category, state, description, createdAt, updatedAt store.Value
	titleName, ageRating, reporter, household, episodeName                                store.Value
}

func newID() string {
	raw := make([]byte, 16)
	_, _ = rand.Read(raw)
	return hex.EncodeToString(raw)
}

func administrator(s *api.Scope) (bool, error) {
	if !s.Profile.IsManager {
		return false, nil
	}
	var admin store.Value
	err := s.QueryRow("SELECT is_admin FROM accounts WHERE id=?", s.Profile.AccountID).Scan(&admin)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return admin.Truthy(), err
}

func issueRow(s *api.Scope, issueID string) (issueRecord, error) {
	var row issueRecord
	err := s.QueryRow(`SELECT i.id,i.profile_id,i.title_id,i.episode_id,i.category,i.state,i.description,i.created_at,i.updated_at,t.name,t.age_rating,p.name,a.name,e.name FROM issues i JOIN titles t ON t.id=i.title_id JOIN profiles p ON p.id=i.profile_id JOIN accounts a ON a.id=p.account_id LEFT JOIN episodes e ON e.id=i.episode_id WHERE i.id=?`, issueID).
		Scan(&row.id, &row.profileID, &row.titleID, &row.episodeID, &row.category, &row.state, &row.description, &row.createdAt, &row.updatedAt, &row.titleName, &row.ageRating, &row.reporter, &row.household, &row.episodeName)
	return checkedIssue(s, row, err)
}

func issueForComment(s *api.Scope, issueID string) (issueRecord, error) {
	var row issueRecord
	err := s.QueryRow(`SELECT i.id,i.profile_id,i.title_id,i.state,t.age_rating FROM issues i JOIN titles t ON t.id=i.title_id JOIN profiles p ON p.id=i.profile_id JOIN accounts a ON a.id=p.account_id WHERE i.id=?`, issueID).
		Scan(&row.id, &row.profileID, &row.titleID, &row.state, &row.ageRating)
	return checkedIssue(s, row, err)
}

func checkedIssue(s *api.Scope, row issueRecord, err error) (issueRecord, error) {
	unavailable := api.Fail(404, "This report is not available for this profile.")
	if errors.Is(err, sql.ErrNoRows) {
		return issueRecord{}, unavailable
	}
	if err != nil {
		return issueRecord{}, err
	}
	visible, err := s.VisibleRow(row.titleID.JS(), row.id.JS(), row.ageRating)
	if err != nil {
		return issueRecord{}, err
	}
	if visible && !row.own(s) {
		visible, err = administrator(s)
		if err != nil {
			return issueRecord{}, err
		}
	}
	if !visible {
		return issueRecord{}, unavailable
	}
	return row, nil
}

func (row issueRecord) own(s *api.Scope) bool {
	profile, ok := row.profileID.Text()
	return ok && profile == s.Profile.ID
}

func issueBody(s *api.Scope, row issueRecord) mediaIssue {
	reportedBy := row.reporter.JS()
	if !row.own(s) {
		reportedBy = api.JSString(row.reporter.JS()) + " · " + api.JSString(row.household.JS())
	}
	return mediaIssue{
		ID: row.id.JS(), TitleID: row.titleID.JS(), TitleName: row.titleName.JS(), EpisodeID: row.episodeID.JS(),
		EpisodeName: row.episodeName.JS(), Category: row.category.JS(), State: row.state.JS(), Description: row.description.JS(),
		CreatedAt: row.createdAt.JS(), UpdatedAt: row.updatedAt.JS(), ReportedBy: reportedBy, Own: row.own(s), Comments: []issueComment{},
	}
}

func issueDTO(s *api.Scope, row issueRecord) (mediaIssue, error) {
	issue := issueBody(s, row)
	rows, err := s.Query("SELECT c.id,p.name,c.message,c.state,c.created_at FROM issue_comments c JOIN profiles p ON p.id=c.profile_id WHERE c.issue_id=? ORDER BY c.created_at,c.rowid", row.id.JS())
	if err != nil {
		return mediaIssue{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, author, message, state, at store.Value
		if err := rows.Scan(&id, &author, &message, &state, &at); err != nil {
			return mediaIssue{}, err
		}
		issue.Comments = append(issue.Comments, issueComment{ID: id.JS(), Author: author.JS(), Message: message.JS(), State: state.JS(), At: at.JS()})
	}
	return issue, rows.Err()
}

func loadIssue(s *api.Scope, issueID string) (mediaIssue, error) {
	row, err := issueRow(s, issueID)
	if err != nil {
		return mediaIssue{}, err
	}
	return issueDTO(s, row)
}

func mediaIssues(r *api.Request) (api.Response, error) {
	all, _ := r.SearchParam("all")
	var issues []mediaIssue
	err := r.Read(func(s *api.Scope) error {
		everyone := all == "true"
		if everyone {
			if _, err := s.RequireAdministrator(); err != nil {
				return err
			}
		}
		clause, params, err := s.TitleScopeSQL("t")
		if err != nil {
			return err
		}
		rows, err := s.Query("SELECT i.id FROM issues i JOIN titles t ON t.id=i.title_id WHERE (?=1 OR i.profile_id=?) AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND "+clause+" ORDER BY i.updated_at DESC,i.rowid DESC LIMIT 100",
			append([]any{flag(everyone), s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit}, params...)...)
		if err != nil {
			return err
		}
		var ids []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			ids = append(ids, id)
		}
		if err := errors.Join(rows.Err(), rows.Close()); err != nil {
			return err
		}
		issues = []mediaIssue{}
		for _, id := range ids {
			issue, err := loadIssue(s, id)
			if err != nil {
				return err
			}
			issues = append(issues, issue)
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(issues), nil
}

func flag(value bool) int {
	if value {
		return 1
	}
	return 0
}

func notifyAdministrators(w *api.Writing, titleID any, key, message, issueID string) error {
	rows, err := w.Query("SELECT p.id FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.is_manager=1 AND a.is_admin=1 AND p.id<>?", w.Profile.ID)
	if err != nil {
		return err
	}
	var admins []any
	for rows.Next() {
		var id store.Value
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		admins = append(admins, id.JS())
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return err
	}
	for _, admin := range admins {
		if err := notify(w, admin, titleID, key, message, issueID); err != nil {
			return err
		}
	}
	return nil
}

func notify(w *api.Writing, profileID, titleID any, key, message, issueID string) error {
	_, err := w.Exec("INSERT OR IGNORE INTO notifications (id,profile_id,title_id,event_key,kind,message,issue_id) VALUES (?,?,?,?,?,?,?)",
		newID(), profileID, titleID, key, "issue", message, issueID)
	return err
}

func reportIssue(r *api.Request) (api.Response, error) {
	body, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.Shape(body, issueReportFields...)
	if err != nil {
		return api.Response{}, err
	}
	titleID, _ := input.Get("titleId")
	category, _ := input.Get("category")
	description, _ := input.Get("description")
	episodeID, _ := input.Get("episodeId")
	issueID := newID()
	err = r.Write(func(w *api.Writing) error {
		if _, err := w.TitleRow(titleID.(string)); err != nil {
			return err
		}
		episode, _ := episodeID.(string)
		if episode != "" {
			var found any
			err := w.QueryRow("SELECT id FROM episodes WHERE id=? AND title_id=?", episode, titleID).Scan(&found)
			if errors.Is(err, sql.ErrNoRows) {
				return api.Fail(400, "Choose an episode from this series.")
			}
			if err != nil {
				return err
			}
		}
		var today int
		if err := w.QueryRow("SELECT COUNT(*) n FROM issues WHERE profile_id=? AND created_at>datetime('now','-1 day')", w.Profile.ID).Scan(&today); err != nil {
			return err
		}
		if today >= 40 {
			return api.Fail(429, "This profile has reached its daily report limit.")
		}
		var storedEpisode any
		if episode != "" {
			storedEpisode = episode
		}
		if _, err := w.Exec("INSERT INTO issues (id,profile_id,title_id,episode_id,category,description) VALUES (?,?,?,?,?,?)",
			issueID, w.Profile.ID, titleID, storedEpisode, category, description); err != nil {
			return err
		}
		return notifyAdministrators(w, titleID, "issue:"+issueID, "A new media problem was reported.", issueID)
	})
	if err != nil {
		return api.Response{}, err
	}
	return issueResponse(r, issueID, http.StatusCreated)
}

func commentIssue(r *api.Request) (api.Response, error) {
	body, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.Shape(body, issueCommentFields...)
	if err != nil {
		return api.Response{}, err
	}
	messageValue, _ := input.Get("message")
	message, _ := messageValue.(string)
	stateValue, hasState := input.Get("state")
	requested, _ := stateValue.(string)
	issueID := r.Param("issue")
	err = r.Write(func(w *api.Writing) error {
		row, err := issueForComment(&w.Scope, issueID)
		if err != nil {
			return err
		}
		admin, err := administrator(&w.Scope)
		if err != nil {
			return err
		}
		current, _ := row.state.Text()
		if !admin && hasState && requested != current && requested != "closed" && !(requested == "open" && (current == "closed" || current == "resolved")) {
			return api.Fail(403, "Only administrators can set this report status.")
		}
		next := current
		if hasState && requested != "" {
			next = requested
		}
		if message == "" && next == current {
			return api.Fail(400, "Add a comment or change the report status.")
		}
		var replies int
		if err := w.QueryRow("SELECT COUNT(*) n FROM issue_comments WHERE issue_id=?", issueID).Scan(&replies); err != nil {
			return err
		}
		if replies >= 500 {
			return api.Fail(409, "This report has reached its reply limit. Create a follow-up report.")
		}
		event := newID()
		if _, err := w.Exec("INSERT INTO issue_comments (id,issue_id,profile_id,message,state) VALUES (?,?,?,?,?)", event, issueID, w.Profile.ID, message, next); err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE issues SET state=?,updated_at=CURRENT_TIMESTAMP WHERE id=?", next, issueID); err != nil {
			return err
		}
		if !row.own(&w.Scope) {
			text := "An administrator replied to your media report."
			if next != current {
				text = "Your media report is now " + strings.Replace(next, "-", " ", 1) + "."
			}
			if err := notify(w, row.profileID.JS(), row.titleID.JS(), event, text, issueID); err != nil {
				return err
			}
		} else if err := notifyAdministrators(w, row.titleID.JS(), event, "A media report has a new reply.", issueID); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	return issueResponse(r, issueID, http.StatusOK)
}

func issueResponse(r *api.Request, issueID string, status int) (api.Response, error) {
	var issue mediaIssue
	err := r.Read(func(s *api.Scope) error {
		var err error
		issue, err = loadIssue(s, issueID)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.Response{Status: status, Body: issue}, nil
}

func loadIssues(s *api.Scope, ids []string) ([]mediaIssue, error) {
	issues := make([]mediaIssue, 0, len(ids))
	if len(ids) == 0 {
		return issues, nil
	}
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return nil, err
	}
	clause, params, err := s.TitleScopeSQL("t")
	if err != nil {
		return nil, err
	}
	rows, err := s.Query(`SELECT i.id,i.profile_id,i.title_id,i.episode_id,i.category,i.state,i.description,i.created_at,i.updated_at,t.name,t.age_rating,p.name,a.name,e.name,CASE WHEN `+clause+` THEN 1 ELSE 0 END FROM issues i JOIN titles t ON t.id=i.title_id JOIN profiles p ON p.id=i.profile_id JOIN accounts a ON a.id=p.account_id LEFT JOIN episodes e ON e.id=i.episode_id WHERE i.id IN (SELECT value FROM json_each(?))`,
		append(params, string(encoded))...)
	if err != nil {
		return nil, err
	}
	found := map[string]issueRecord{}
	shown := map[string]bool{}
	for rows.Next() {
		var row issueRecord
		var library bool
		if err := rows.Scan(&row.id, &row.profileID, &row.titleID, &row.episodeID, &row.category, &row.state, &row.description, &row.createdAt, &row.updatedAt, &row.titleName, &row.ageRating, &row.reporter, &row.household, &row.episodeName, &library); err != nil {
			rows.Close()
			return nil, err
		}
		id, _ := row.id.Text()
		found[id], shown[id] = row, library && s.AgeAllows(row.ageRating)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return nil, err
	}
	issueIDs := make([]any, 0, len(ids))
	for _, id := range ids {
		issueIDs = append(issueIDs, id)
	}
	hiddenIssues, err := s.HiddenTitles(issueIDs)
	if err != nil {
		return nil, err
	}
	for id := range hiddenIssues {
		shown[id] = false
	}
	var admin *bool
	byIssue := map[string]int{}
	for _, id := range ids {
		row, ok := found[id]
		visible := ok && shown[id]
		if visible && !row.own(s) {
			if admin == nil {
				value, err := administrator(s)
				if err != nil {
					return nil, err
				}
				admin = &value
			}
			visible = *admin
		}
		if !visible {
			return nil, api.Fail(404, "This report is not available for this profile.")
		}
		byIssue[id] = len(issues)
		issues = append(issues, issueBody(s, row))
	}
	comments, err := s.Query("SELECT c.issue_id,c.id,p.name,c.message,c.state,c.created_at FROM issue_comments c JOIN profiles p ON p.id=c.profile_id WHERE c.issue_id IN (SELECT value FROM json_each(?)) ORDER BY c.created_at,c.rowid", string(encoded))
	if err != nil {
		return nil, err
	}
	defer comments.Close()
	for comments.Next() {
		var issue string
		var id, author, message, state, at store.Value
		if err := comments.Scan(&issue, &id, &author, &message, &state, &at); err != nil {
			return nil, err
		}
		i := byIssue[issue]
		issues[i].Comments = append(issues[i].Comments, issueComment{ID: id.JS(), Author: author.JS(), Message: message.JS(), State: state.JS(), At: at.JS()})
	}
	return issues, comments.Err()
}
