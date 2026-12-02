package routes

import (
	"slices"
	"testing"

	"lantern/internal/jsjson"
)

func TestJellyfinMigrationSourceItemSnapshotKeepsNodeFieldOrder(t *testing.T) {
	value, err := jsjson.Parse(`{"Id":"BBBB-BBBBBBBBBBBBBBBBBBBBBBBBBBBB","Type":"Episode","Name":"Title","ServerId":"ffffffffffffffffffffffffffffffff","SeriesId":"cccccccccccccccccccccccccccccccc","ProductionYear":2025,"Genres":["Drama","Drama"],"ProviderIds":{"TvDb":"742997","TmDB":"2147483648"},"People":[{"Name":"Actor","Type":"Actor"}],"MediaSources":[{"MediaStreams":[{"Type":"Subtitle","Index":1,"Codec":"SRT","IsExternal":true,"Path":"/films/title.pt-BR.srt"}]}]}`)
	if err != nil {
		t.Fatal(err)
	}
	item := normalizeMigrationSourceItem(value, "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee")
	got, err := migrationJSON(item)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","type":"Episode","name":"Title","originalTitle":"","year":2025,"premiere":null,"endDate":null,"overview":"","tagline":"","genres":["Drama"],"studios":[],"countries":[],"officialRating":"","communityRating":null,"criticRating":null,"status":"","people":[{"name":"Actor","role":"","type":"Actor","id":null,"image":null}],"providerIds":{"tvdb":"742997"},"path":null,"seriesId":"cccccccccccccccccccccccccccccccc","seasonId":null,"seriesName":"","season":null,"episode":null,"episodeEnd":null,"displayOrder":"","runtimeTicks":null,"poster":null,"backdrop":null,"mediaSourceId":null,"mediaSources":1,"subtitles":[{"index":1,"codec":"srt","language":"","title":"","external":true,"path":"/films/title.pt-BR.srt","forced":false}],"valid":false}`
	if got != want {
		t.Fatalf("snapshot = %s", got)
	}
	stored, err := stagedMigrationItem(got)
	if err != nil {
		t.Fatal(err)
	}
	code, ok := stored.ProviderIDs.TVDB.Get()
	if !ok || code != "742997" || !slices.Equal(stored.Genres, []string{"Drama"}) ||
		migrationSubtitleLanguage(stored.Subtitles[0]) != "pt-BR" {
		t.Fatal("snapshot did not round trip")
	}
}
func TestJellyfinMigrationKeepsSevenDigitSourceTimestamps(t *testing.T) {
	value, err := jsjson.Parse(`{"Id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","Type":"Movie","Name":"Title","PremiereDate":"2024-12-01T22:43:51.1234567Z","EndDate":"2025-01-02T03:04:05.9876543Z"}`)
	if err != nil {
		t.Fatal(err)
	}
	item := normalizeMigrationSourceItem(value, "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee")
	snapshot, err := migrationJSON(item)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := jsjson.Parse(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	for field, want := range map[string]string{
		"premiere": "2024-12-01T22:43:51.123Z",
		"endDate":  "2025-01-02T03:04:05.987Z",
	} {
		if got := metadataField(decoded, field); got != want {
			t.Errorf("%s = %v, want %s", field, got, want)
		}
	}
	if got := migrationISOTime("2026-02-01T22:43:51.1234567Z"); got == nil || *got != "2026-02-01T22:43:51.123Z" {
		t.Errorf("source activity timestamp = %v, want 2026-02-01T22:43:51.123Z", got)
	}
}
func TestJellyfinMigrationKeepsBibliographicCaptionLanguageCodes(t *testing.T) {
	for _, test := range []struct{ source, canonical string }{
		{"fre", "fr"},
		{"ger", "de"},
		{"chi", "zh"},
		{"mol", "mol"},
	} {
		t.Run(test.source, func(t *testing.T) {
			got := migrationSubtitleLanguage(migrationSourceSubtitle{Language: test.source})
			if got != test.canonical {
				t.Errorf("caption language = %q, want %q", got, test.canonical)
			}
		})
	}
}
