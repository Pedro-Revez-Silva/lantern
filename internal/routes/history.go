package routes

import (
	"lantern/internal/api"
	"lantern/internal/store"
)

var historyTables = []store.Table{
	{Name: "viewing_sessions", Columns: []string{"id", "profile_id", "title_id", "item_id", "source", "position", "duration", "completed", "started_at", "updated_at"}},
	{Name: "titles", Columns: []string{"id", "name", "age_rating"}},
	{Name: "episodes", Columns: []string{"id", "name", "season", "number"}},
	{Name: "files", Columns: []string{"title_id", "library_id"}},
}

type viewingSession struct {
	ID          any  `json:"id"`
	TitleID     any  `json:"titleId"`
	TitleName   any  `json:"titleName"`
	EpisodeName any  `json:"episodeName"`
	Season      any  `json:"season"`
	Episode     any  `json:"episode"`
	Source      any  `json:"source"`
	Position    any  `json:"position"`
	Duration    any  `json:"duration"`
	Completed   bool `json:"completed"`
	StartedAt   any  `json:"startedAt"`
	UpdatedAt   any  `json:"updatedAt"`
}

func viewingHistory(r *api.Request) (api.Response, error) {
	var sessions []viewingSession
	err := r.Read(func(s *api.Scope) error {
		clause, params, err := s.TitleScopeSQL("t")
		if err != nil {
			return err
		}
		rows, err := s.Query(`SELECT v.id,v.title_id,t.name,e.name,e.season,e.number,v.source,v.position,v.duration,v.completed,v.started_at,v.updated_at FROM viewing_sessions v JOIN titles t ON t.id=v.title_id LEFT JOIN episodes e ON e.id=v.item_id
    WHERE v.profile_id=? AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND `+clause+` ORDER BY v.updated_at DESC,v.rowid DESC LIMIT 100`,
			append([]any{s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit}, params...)...)
		if err != nil {
			return err
		}
		defer rows.Close()
		sessions = []viewingSession{}
		for rows.Next() {
			var id, title, titleName, episodeName, season, number, source, position, duration, completed, started, updated store.Value
			if err := rows.Scan(&id, &title, &titleName, &episodeName, &season, &number, &source, &position, &duration, &completed, &started, &updated); err != nil {
				return err
			}
			sessions = append(sessions, viewingSession{
				ID: id.JS(), TitleID: title.JS(), TitleName: titleName.JS(), EpisodeName: episodeName.JS(),
				Season: season.JS(), Episode: number.JS(), Source: source.JS(), Position: position.JS(), Duration: duration.JS(),
				Completed: completed.Truthy(), StartedAt: started.JS(), UpdatedAt: updated.JS(),
			})
		}
		return rows.Err()
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(sessions), nil
}
