package livetv

import (
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"testing"
)

type fmp4ParityCase struct {
	Name         string
	Presentation bool
	Init         []byte
	Segments     []struct {
		Input      []byte
		Epoch      int64
		Normalized string
		Aligned    string
		Summary    struct {
			VideoPTS, VideoDTS, AudioPTS []int64
		}
	}
}

func readFMP4ParityCases(t testing.TB) []fmp4ParityCase {
	t.Helper()
	file, err := os.Open("testdata/node-provider-fmp4.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	compressed, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer compressed.Close()
	var cases []fmp4ParityCase
	if err := json.NewDecoder(compressed).Decode(&cases); err != nil || len(cases) == 0 {
		t.Fatal(err)
	}
	return cases
}

func TestProviderFMP4MatchesNodeBytesAndClocks(t *testing.T) {
	for _, fixture := range readFMP4ParityCases(t) {
		t.Run(fixture.Name, func(t *testing.T) {
			normalizer := fmp4Normalizer{presentationOrigin: fixture.Presentation}
			init, err := normalizer.admit(fixture.Init)
			if err != nil {
				t.Fatal(err)
			}
			previousEpoch := int64(-1)
			var aligner providerAudioAligner
			for i, segment := range fixture.Segments {
				fragment, err := readFMP4Fragment(segment.Input, init)
				if err != nil {
					t.Fatalf("segment %d: %v", i, err)
				}
				data, summary, err := normalizer.convert(segment.Input, init, fragment, previousEpoch != segment.Epoch, mp4MaxSegmentBytes)
				if err != nil {
					t.Fatalf("normalization of segment %d: %v", i, err)
				}
				previousEpoch = segment.Epoch
				if !slices.Equal(summary.videoPTS, segment.Summary.VideoPTS) ||
					!slices.Equal(summary.videoDTS, segment.Summary.VideoDTS) ||
					!slices.Equal(summary.audioPTS, segment.Summary.AudioPTS) {
					t.Fatalf("normalized timestamps of segment %d differ", i)
				}
				if digest := fmt.Sprintf("%x", sha256.Sum256(data)); digest != segment.Normalized {
					t.Fatalf("normalized segment %d: SHA-256 %s, want %s", i, digest, segment.Normalized)
				}
				aligned, err := aligner.align(data, mp4AudioPID, summary.videoPTS[0], segment.Epoch, init.audio.rate, mp4MaxSegmentBytes)
				if err != nil {
					t.Fatalf("alignment of segment %d: %v", i, err)
				}
				if i > 0 {
					if digest := fmt.Sprintf("%x", sha256.Sum256(aligned)); digest != fixture.Segments[i-1].Aligned {
						t.Fatalf("aligned segment %d: SHA-256 %s, want %s", i-1, digest, fixture.Segments[i-1].Aligned)
					}
				}
			}
		})
	}
}

func TestProviderFMP4RefusesInvalidBoxesAndTransitions(t *testing.T) {
	fixture := readFMP4ParityCases(t)[0]
	var normalizer fmp4Normalizer
	init, err := normalizer.admit(fixture.Init)
	if err != nil {
		t.Fatal(err)
	}
	changed := readFMP4ParityCases(t)[1].Init
	if _, err := normalizer.admit(changed); err != mp4Config {
		t.Fatalf("changed configuration: %v", err)
	}
	for i := 0; i < len(fixture.Init); i++ {
		if _, err := readFMP4Init(fixture.Init[:i]); err == nil {
			t.Fatalf("accepted init truncated at %d", i)
		}
	}
	badReference := slices.Clone(fixture.Init)
	for i := 4; i < len(badReference)-8; i++ {
		if string(badReference[i:i+4]) == "url " {
			badReference[i+7] = 0
		}
	}
	if _, err := readFMP4Init(badReference); err != mp4Reference {
		t.Fatalf("external reference: %v", err)
	}
	first := fixture.Segments[0].Input
	fragment, err := readFMP4Fragment(first, init)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := normalizer.convert(first, init, fragment, true, transportPacket); err != mp4Rate {
		t.Fatalf("output limit: %v", err)
	}
	data, _, err := normalizer.convert(first, init, fragment, true, mp4MaxSegmentBytes)
	if digest := fmt.Sprintf("%x", sha256.Sum256(data)); err != nil || digest != fixture.Segments[0].Normalized {
		t.Fatalf("after rejected conversion: SHA-256 %s, error %v", digest, err)
	}
	if _, _, err := normalizer.convert(first, init, fragment, false, mp4MaxSegmentBytes); err != mp4Timeline {
		t.Fatalf("unlabelled reset: %v", err)
	}
	if _, err := readFMP4Fragment(first[:len(first)-1], init); err != mp4Media {
		t.Fatalf("truncated fragment: %v", err)
	}
}
