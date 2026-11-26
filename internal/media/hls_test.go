package media

import (
	"encoding/json"
	"errors"
	"os"
	"slices"
	"testing"
)

type hlsCase struct {
	Text   string `json:"text"`
	Cap    int    `json:"cap"`
	Top    bool   `json:"top"`
	Result struct {
		Text    *string  `json:"text"`
		Allowed []string `json:"allowed"`
		Status  int      `json:"status"`
		Message string   `json:"message"`
	} `json:"result"`
}

type capCase struct {
	Values  []string `json:"values"`
	Cap     *int     `json:"cap"`
	Status  int      `json:"status"`
	Message string   `json:"message"`
}

func TestCappedPlaylistsMatchNodesCapPlaylist(t *testing.T) {
	raw, err := os.ReadFile("testdata/hls.json")
	if err != nil {
		t.Fatal(err)
	}
	var corpus struct {
		Cases []hlsCase `json:"cases"`
		Caps  []capCase `json:"caps"`
	}
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	kept := 0
	for i, c := range corpus.Cases {
		text, allowed, err := CapPlaylist(c.Text, c.Cap, c.Top, "recording")
		if c.Result.Text == nil {
			var refusal *CapError
			if !errors.As(err, &refusal) || refusal.Status != c.Result.Status || refusal.Message != c.Result.Message {
				t.Fatalf("case %d (cap %d, top %v): got %v, Node answers %d %q\n%q", i, c.Cap, c.Top, err, c.Result.Status, c.Result.Message, c.Text)
			}
			continue
		}
		kept++
		if err != nil {
			t.Fatalf("case %d: got %v, Node keeps\n%q", i, err, c.Text)
		}
		var uris []string
		for uri := range allowed {
			uris = append(uris, uri)
		}
		slices.Sort(uris)
		if text != *c.Result.Text || !slices.Equal(uris, c.Result.Allowed) && !(len(uris) == 0 && len(c.Result.Allowed) == 0) {
			t.Fatalf("case %d: got %q %v, Node gives %q %v", i, text, uris, *c.Result.Text, c.Result.Allowed)
		}
	}
	if kept < 200 || len(corpus.Cases) < 1500 {
		t.Fatalf("the corpus kept %d of %d playlists", kept, len(corpus.Cases))
	}
	for _, c := range corpus.Caps {
		n, capped, ok := RequestedCap(c.Values)
		switch {
		case c.Status != 0:
			if ok {
				t.Fatalf("%q: accepted %d, Node refuses", c.Values, n)
			}
		case c.Cap == nil:
			if !ok || capped {
				t.Fatalf("%q: Node treats it as Auto", c.Values)
			}
		default:
			if !ok || !capped || n != *c.Cap {
				t.Fatalf("%q: got %d %v %v, Node caps at %d", c.Values, n, capped, ok, *c.Cap)
			}
		}
	}
}
