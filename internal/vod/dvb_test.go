package vod

import (
	"bytes"
	"testing"
)

func TestDVBMatchesNodesFixturesAndMutations(t *testing.T) {
	compareBitmapCorpus(t, "dvb", 1348, func(input []byte, c bitmapCase) (*BitmapTrack, error) {
		return IndexDVB(t.Context(), input, c.Origin, c.Maximum)
	})
}

func TestDVBDefaultCLUTsMatchNodes(t *testing.T) {
	corpus := loadBitmapCorpus(t, "dvb")
	for depth, table := range dvbDefaultCLUTs {
		if !bytes.Equal(table, corpus.Palettes[depth]) {
			t.Fatalf("default %d-bit palette differs", 2<<depth)
		}
	}
}

func FuzzDVBIndexAndAtlas(f *testing.F) {
	corpus := loadBitmapCorpus(f, "dvb")
	for _, data := range corpus.Seeds {
		f.Add(data, int64(0))
		f.Add(data[:len(data)/2], int64(135000))
	}
	f.Add(corpus.Seeds[0], corpus.Cases[0].Origin)
	f.Fuzz(func(t *testing.T, data []byte, origin int64) {
		track, err := IndexDVB(t.Context(), data, origin, BitmapIndexBytes)
		if err != nil {
			return
		}
		atlas, err := track.Render(t.Context(), 0, 8, BitmapAll)
		if err == nil && atlas != nil && (len(atlas.Pixels) > BitmapChunkPixels*4 || len(atlas.Overlays) > BitmapScreensPerChunk) {
			t.Fatalf("atlas exceeded limits: %d bytes, %d overlays", len(atlas.Pixels), len(atlas.Overlays))
		}
	})
}
