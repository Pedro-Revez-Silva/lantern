package catalogue

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"testing"

	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
)

func TestNameKeysOfLongMarkRunsMatchNode(t *testing.T) {
	file, err := os.Open("../jsunicode/testdata/node-long-sequences.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	unzipped, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		Cases []struct {
			Kind  string   `json:"kind"`
			Input []uint16 `json:"input"`
			Name  []uint16 `json:"name"`
		} `json:"cases"`
	}
	if err := json.NewDecoder(unzipped).Decode(&data); err != nil {
		t.Fatal(err)
	}
	checked := 0
	for i, c := range data.Cases {
		input := jsstring.FromUnits(c.Input)
		if jsunicode.Deferred(input) {
			continue
		}
		checked++
		if got, want := NameKey(input), jsstring.FromUnits(c.Name); got != want {
			t.Errorf("case %d (%s, %d units): name key differs from Node", i, c.Kind, len(c.Input))
		}
	}
	if checked < 3000 {
		t.Fatalf("only %d cases checked", checked)
	}
}
