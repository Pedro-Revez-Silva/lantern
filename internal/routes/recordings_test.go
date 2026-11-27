package routes

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"testing"

	"lantern/internal/nodeenv"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

type storeQueries struct{ s *store.Store }

func (q storeQueries) QueryRow(query string, args ...any) store.Row {
	return q.s.QueryRow(context.Background(), query, args...)
}

func (q storeQueries) Query(query string, args ...any) (*sql.Rows, error) {
	return q.s.Query(context.Background(), query, args...)
}

type classificationCase struct {
	Env struct {
		Playlist *string `json:"iptvPlaylist"`
		Guide    *string `json:"iptvGuide"`
	} `json:"env"`
	Statements [][]json.RawMessage `json:"statements"`
	Expected   json.RawMessage     `json:"expected"`
}

func TestRecordingClassificationMatchesNodes(t *testing.T) {
	raw, err := os.ReadFile("testdata/recording-classification.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []classificationCase
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	path := storetest.NewDatabase(t)
	conn, err := storetest.Raw(t, path).Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	s, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	exec := func(query string, args ...any) {
		if _, err := conn.ExecContext(context.Background(), query, args...); err != nil {
			t.Fatalf("%s: %v", query, err)
		}
	}
	exec("PRAGMA synchronous=OFF")
	guided := 0
	for i, c := range cases {
		exec("PRAGMA foreign_keys=OFF")
		for _, table := range []string{"dvr_fragments", "dvr_tracks", "dvr_recordings", "tv_programme_ratings", "tv_programmes", "tv_rating_rules", "tv_channel_mapping", "tv_guide_channels", "tv_channels", "settings", "profiles", "accounts"} {
			exec("DELETE FROM " + table)
		}
		exec("PRAGMA foreign_keys=ON")
		for _, statement := range c.Statements {
			var query string
			var args []any
			if err := json.Unmarshal(statement[0], &query); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(statement[1], &args); err != nil {
				t.Fatal(err)
			}
			exec(query, args...)
		}
		env := nodeenv.Options{}
		if c.Env.Playlist != nil {
			env.TV.Playlist, env.TV.PlaylistDefined = *c.Env.Playlist, true
		}
		if c.Env.Guide != nil {
			env.TV.Guide, env.TV.GuideDefined = *c.Env.Guide, true
			guided++
		}
		q := storeQueries{s}
		row, err := firstRow(q, "SELECT * FROM dvr_recordings WHERE id='r'")
		if err != nil {
			t.Fatal(err)
		}
		age, err := newRecordingEnv(env).classification(q, row)
		if err != nil {
			t.Fatalf("case %d: %v, Node classifies it as %s", i, err, c.Expected)
		}
		got, _ := json.Marshal(age)
		if string(got) != string(c.Expected) {
			t.Fatalf("case %d: got %s, Node classifies it as %s", i, got, c.Expected)
		}
	}
	if len(cases) < 300 || guided < 150 {
		t.Fatalf("%d cases, %d with a guide", len(cases), guided)
	}
}
