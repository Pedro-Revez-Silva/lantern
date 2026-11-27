package vod

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"testing"
)

type atlasOutcome struct {
	Width, Height int
	Overlays      []BitmapOverlay
	Digest        string
	Error         string
}

type bitmapOutcome struct {
	Width, Height, Bytes, Forced int
	Screens                      [][2]float64
	Atlas                        []*atlasOutcome
	Error                        string
}

type bitmapCase struct {
	Seed, Size, Maximum, Expected int
	Writes                        [][2]int
	Declared                      *BitmapSize
	Origin                        int64
}

type bitmapCorpus struct {
	Seeds    [][]byte
	Windows  [][2]float64
	Outcomes []bitmapOutcome
	Cases    []bitmapCase
	Palettes [][]byte
}

func loadBitmapCorpus(t testing.TB, format string) bitmapCorpus {
	t.Helper()
	file, err := os.Open("testdata/node-" + format + ".json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var corpus bitmapCorpus
	if err := json.NewDecoder(reader).Decode(&corpus); err != nil {
		t.Fatal(err)
	}
	return corpus
}

func TestPGSMatchesNodesFixturesAndMutations(t *testing.T) {
	compareBitmapCorpus(t, "pgs", 1301, func(input []byte, c bitmapCase) (*BitmapTrack, error) {
		return IndexPGS(t.Context(), input, c.Maximum)
	})
}

func compareBitmapCorpus(t *testing.T, format string, count int, parse func([]byte, bitmapCase) (*BitmapTrack, error)) {
	t.Helper()
	corpus := loadBitmapCorpus(t, format)
	if len(corpus.Cases) != count {
		t.Fatalf("got %d cases", len(corpus.Cases))
	}
	for i, c := range corpus.Cases {
		input := bytes.Clone(corpus.Seeds[c.Seed][:c.Size])
		for _, write := range c.Writes {
			input[write[0]] = byte(write[1])
		}
		track, err := parse(input, c)
		want := corpus.Outcomes[c.Expected]
		if want.Error != "" {
			if err == nil || err.Error() != want.Error {
				t.Fatalf("case %d: %v, Node %s", i, err, want.Error)
			}
			continue
		}
		if err != nil {
			t.Fatalf("case %d: %v, Node accepted", i, err)
		}
		width, height := track.Size()
		if width != want.Width || height != want.Height || track.Bytes() != want.Bytes || track.ForcedObjects() != want.Forced {
			t.Fatalf("case %d: size %dx%d bytes %d forced %d, Node size %dx%d bytes %d forced %d",
				i, width, height, track.Bytes(), track.ForcedObjects(), want.Width, want.Height, want.Bytes, want.Forced)
		}
		screens := make([][2]float64, 0, len(track.screens))
		for _, screen := range track.screens {
			screens = append(screens, [2]float64{screen.at, float64(len(screen.objects))})
		}
		if !slices.Equal(screens, want.Screens) {
			t.Fatalf("case %d: screens %v, Node %v", i, screens, want.Screens)
		}
		for mode, selection := range []BitmapSelection{BitmapAll, BitmapForced} {
			for j, window := range corpus.Windows {
				atlas, err := track.Render(t.Context(), window[0], window[1], selection)
				var outcome *atlasOutcome
				if err != nil {
					outcome = &atlasOutcome{Error: err.Error()}
				} else if atlas != nil {
					digest := sha256.Sum256(atlas.Pixels)
					outcome = &atlasOutcome{Width: atlas.Width, Height: atlas.Height, Overlays: atlas.Overlays, Digest: hex.EncodeToString(digest[:])}
				}
				compareAtlas(t, i, selection, window, outcome, want.Atlas[mode*len(corpus.Windows)+j])
			}
		}
	}
}

func compareAtlas(t *testing.T, i int, selection BitmapSelection, window [2]float64, got, want *atlasOutcome) {
	t.Helper()
	if got == nil && want == nil {
		return
	}
	if got == nil || want == nil || got.Width != want.Width || got.Height != want.Height || got.Digest != want.Digest || got.Error != want.Error || !slices.Equal(got.Overlays, want.Overlays) {
		t.Fatalf("case %d %s %v: atlas %+v, Node %+v", i, selection, window, got, want)
	}
}

func TestPGSParsingAndRenderingAcceptCancellation(t *testing.T) {
	data := loadBitmapCorpus(t, "pgs").Seeds[0]
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := IndexPGS(ctx, data, BitmapIndexBytes); !errors.Is(err, context.Canceled) {
		t.Fatalf("parsing with a cancelled context: %v", err)
	}
	track, err := IndexPGS(t.Context(), data, BitmapIndexBytes)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := track.Render(ctx, 0, 8, BitmapAll); !errors.Is(err, context.Canceled) {
		t.Fatalf("rendering with a cancelled context: %v", err)
	}
}

func FuzzPGSIndexAndAtlas(f *testing.F) {
	for _, data := range loadBitmapCorpus(f, "pgs").Seeds {
		f.Add(data, 0.0, false)
		f.Add(data[:len(data)/2], 8.0, true)
	}
	f.Fuzz(func(t *testing.T, data []byte, start float64, forced bool) {
		track, err := IndexPGS(t.Context(), data, BitmapIndexBytes)
		if err != nil {
			return
		}
		selection := BitmapAll
		if forced {
			selection = BitmapForced
		}
		atlas, err := track.Render(t.Context(), start, 8, selection)
		if err == nil && atlas != nil && (len(atlas.Pixels) > BitmapChunkPixels*4 || len(atlas.Overlays) > BitmapScreensPerChunk) {
			t.Fatalf("atlas exceeded limits: %d bytes, %d overlays", len(atlas.Pixels), len(atlas.Overlays))
		}
	})
}
