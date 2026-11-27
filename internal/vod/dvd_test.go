package vod

import "testing"

func TestDVDMatchesNodesFixturesAndMutations(t *testing.T) {
	compareBitmapCorpus(t, "dvd", 959, func(input []byte, c bitmapCase) (*BitmapTrack, error) {
		return IndexDVD(t.Context(), input, c.Maximum, c.Declared)
	})
}

func FuzzDVDIndexAndAtlas(f *testing.F) {
	for _, data := range loadBitmapCorpus(f, "dvd").Seeds {
		f.Add(data, false)
		f.Add(data[:len(data)/2], true)
	}
	f.Fuzz(func(t *testing.T, data []byte, forced bool) {
		track, err := IndexDVD(t.Context(), data, BitmapIndexBytes, &BitmapSize{Width: 320, Height: 240})
		if err != nil {
			return
		}
		selection := BitmapAll
		if forced {
			selection = BitmapForced
		}
		atlas, err := track.Render(t.Context(), 0, 8, selection)
		if err == nil && atlas != nil && (len(atlas.Pixels) > BitmapChunkPixels*4 || len(atlas.Overlays) > BitmapScreensPerChunk) {
			t.Fatalf("atlas exceeded limits: %d bytes, %d overlays", len(atlas.Pixels), len(atlas.Overlays))
		}
	})
}
