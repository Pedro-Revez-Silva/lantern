package livetv

import (
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"testing"

	"lantern/internal/api"
)

func TestSelectedProgrammeFilterMatchesNode(t *testing.T) {
	file, err := os.Open("testdata/node-programme-filter.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var fixture struct {
		Input, Changed []byte
		Expected       string
	}
	if err := json.NewDecoder(reader).Decode(&fixture); err != nil {
		t.Fatal(err)
	}
	for _, size := range []int{997, 65536, len(fixture.Input)} {
		filter := NewProgrammeFilter(7)
		hash := sha256.New()
		for i := 0; i < len(fixture.Input); i += size {
			out, err := filter.Push(fixture.Input[i:min(i+size, len(fixture.Input))])
			if err != nil {
				t.Fatal(size, err)
			}
			hash.Write(out)
		}
		if err := filter.RequireLocked(); err != nil || hex.EncodeToString(hash.Sum(nil)) != fixture.Expected {
			t.Fatal(size, err, hex.EncodeToString(hash.Sum(nil)), fixture.Expected)
		}
		var changed error
		for i := 0; i < len(fixture.Changed); i += size {
			_, changed = filter.Push(fixture.Changed[i:min(i+size, len(fixture.Changed))])
			if changed != nil {
				break
			}
		}
		var failure *api.Error
		if !errors.As(changed, &failure) || failure.Status != 502 || failure.Message != programmeChanged {
			t.Fatal(size, changed)
		}
		if out, err := filter.Push(fixture.Input); len(out) != 0 || err != changed {
			t.Fatal(size, len(out), err)
		}
	}
}
