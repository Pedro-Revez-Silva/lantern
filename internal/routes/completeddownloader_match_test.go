package routes

import (
	"math/rand/v2"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"

	"lantern/internal/jsjson"
)

var (
	matchV1 = []string{strings.Repeat("a1", 20), strings.Repeat("b2", 20), strings.Repeat("c3", 20)}
	matchV2 = []string{strings.Repeat("d4", 32), strings.Repeat("e5", 32)}
)

type matchSource interface {
	pick(n int) int
}

type seededMatchSource struct{ rng *rand.Rand }

func (s seededMatchSource) pick(n int) int { return s.rng.IntN(n) }

type fuzzMatchSource struct{ data []byte }

func (s *fuzzMatchSource) pick(n int) int {
	if len(s.data) == 0 {
		return 0
	}
	value := int(s.data[0]) % n
	s.data = s.data[1:]
	return value
}

func choose[T any](source matchSource, values ...T) T {
	return values[source.pick(len(values))]
}

func matchFieldValue(source matchSource) any {
	switch source.pick(12) {
	case 0:
		return nil
	case 1:
		return ""
	case 2:
		return 7.0
	case 3:
		return strings.ToUpper(choose(source, matchV1...))
	case 4:
		return choose(source, matchV1...)[:39]
	case 5:
		return strings.Repeat("g", 40)
	case 6, 7:
		return choose(source, matchV1...)
	case 8:
		return choose(source, matchV2...)[:40]
	case 9, 10:
		return choose(source, matchV2...)
	default:
		return strings.ToUpper(choose(source, matchV2...))
	}
}

func generateMatchCase(source matchSource) (downloadIdentity, []any) {
	identity := downloadIdentity{
		v1:       choose(source, "", matchV1[0], matchV1[1]),
		v2:       choose(source, "", matchV2[0], matchV2[1]),
		claim1:   choose(source, "", "", matchV1[0], matchV1[1], matchV1[2]),
		claim2:   choose(source, "", "", matchV2[0], matchV2[1]),
		complete: source.pick(2) == 1,
	}
	rows := make([]any, source.pick(7))
	for i := range rows {
		switch source.pick(10) {
		case 0:
			rows[i] = nil
		case 1:
			rows[i] = choose(source, matchV1...)
		default:
			row := jsjson.NewObject()
			for _, key := range []string{"hash", "infohash_v1", "infohash_v2"} {
				if key == "hash" || source.pick(3) != 0 {
					row.Set(key, matchFieldValue(source))
				}
			}
			rows[i] = row
		}
	}
	return identity, rows
}

type expectedMatch struct {
	status, id string
}

func matchText(row *jsjson.Object, key string) string {
	value, _ := row.Get(key)
	text, _ := value.(string)
	return strings.ToLower(text)
}

func expectedTorrentMatch(identity downloadIdentity, rows []any) expectedMatch {
	isHex := func(text string, size int) bool {
		return len(text) == size && strings.Trim(text, "0123456789abcdef") == ""
	}
	known := func(value string, candidates ...string) bool {
		return value != "" && slices.Contains(candidates, value)
	}
	contradicted := false
	proven := []string{}
	related := ""
	for _, data := range rows {
		row, ok := data.(*jsjson.Object)
		if !ok {
			continue
		}
		id, v1, v2 := matchText(row, "hash"), matchText(row, "infohash_v1"), matchText(row, "infohash_v2")
		if !isHex(id, 40) || v1 != "" && !isHex(v1, 40) || v2 != "" && !isHex(v2, 64) {
			continue
		}
		prefix := func(hash string) string { return hash[:min(len(hash), 40)] }
		if !known(id, prefix(identity.v2), identity.v1, prefix(identity.claim2), identity.claim1) &&
			!known(v1, identity.v1, identity.claim1) && !known(v2, identity.v2, identity.claim2) {
			continue
		}
		if related == "" {
			related = id
		}
		if v1 == "" && v2 == "" {
			if identity.v1 != "" && id == identity.v1 && !slices.Contains(proven, id) {
				proven = append(proven, id)
			}
			continue
		}
		differs := func(full, reported string) bool { return full != "" && reported != "" && full != reported }
		if differs(identity.v1, v1) || differs(identity.v2, v2) || differs(identity.claim1, v1) || differs(identity.claim2, v2) ||
			identity.complete && identity.v2 == "" && v2 != "" || identity.complete && identity.v1 == "" && v1 != "" {
			contradicted = true
			continue
		}
		if (identity.v1 != "" && v1 == identity.v1 || identity.v2 != "" && v2 == identity.v2) && !slices.Contains(proven, id) {
			proven = append(proven, id)
		}
	}
	switch {
	case contradicted || len(proven) > 1:
		return expectedMatch{status: "conflict"}
	case len(proven) == 1:
		return expectedMatch{status: "verified", id: proven[0]}
	case related != "":
		return expectedMatch{status: "truncated", id: related}
	}
	return expectedMatch{status: "absent"}
}

func upperRows(rows []any) []any {
	out := make([]any, len(rows))
	for i, data := range rows {
		row, ok := data.(*jsjson.Object)
		if !ok {
			out[i] = data
			continue
		}
		copied := jsjson.NewObject()
		for _, key := range row.Keys() {
			value, _ := row.Get(key)
			if text, ok := value.(string); ok {
				value = strings.ToUpper(text)
			}
			copied.Set(key, value)
		}
		out[i] = copied
	}
	return out
}

func checkTorrentMatchInvariants(t *testing.T, identity downloadIdentity, rows []any, replay string) {
	t.Helper()
	got := classifyTorrents(identity, rows)
	want := expectedTorrentMatch(identity, rows)
	if got.status != want.status || (want.status == "verified" || want.status == "truncated") && got.id != want.id {
		t.Fatalf("%s: identity %+v rows %v: got %s %q (%s), want %s %q", replay, identity, rows, got.status, got.id, got.reason, want.status, want.id)
	}
	if (downloadMatchError(got) == nil) != (got.status == "verified") {
		t.Fatalf("%s: %s match reported error %v", replay, got.status, downloadMatchError(got))
	}
	if got.status == "verified" {
		v1, v2 := matchText(got.row, "infohash_v1"), matchText(got.row, "infohash_v2")
		if !(identity.v1 != "" && (v1 == identity.v1 || v1 == "" && v2 == "" && got.id == identity.v1) || identity.v2 != "" && v2 == identity.v2) {
			t.Fatalf("%s: verified %q without a full proven hash: identity %+v row v1 %q v2 %q", replay, got.id, identity, v1, v2)
		}
		if got.learned.v1 != "" && (identity.v1 != "" || got.learned.v1 != v1) || got.learned.v2 != "" && (identity.v2 != "" || got.learned.v2 != v2) {
			t.Fatalf("%s: learned %+v is not the row's hash for a missing identity field", replay, got.learned)
		}
	}
	reversed := slices.Clone(rows)
	slices.Reverse(reversed)
	if other := classifyTorrents(identity, reversed); other.status != got.status || got.status == "verified" && other.id != got.id {
		t.Fatalf("%s: row order changed the match: %s %q, reversed %s %q", replay, got.status, got.id, other.status, other.id)
	}
	if other := classifyTorrents(identity, upperRows(rows)); other.status != got.status || other.id != got.id || other.reason != got.reason {
		t.Fatalf("%s: upper-case downloader hashes changed the match: %+v, upper-case %+v", replay, got, other)
	}
}

func TestDownloaderMatchingVerifiesOnlyOneFullyProvenEntryForSeededInputs(t *testing.T) {
	seed := uint64(20261208)
	if text := os.Getenv("LANTERN_MATCH_SEED"); text != "" {
		parsed, err := strconv.ParseUint(text, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		seed = parsed
	}
	source := seededMatchSource{rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))}
	statuses := map[string]int{}
	for i := range 20000 {
		identity, rows := generateMatchCase(source)
		checkTorrentMatchInvariants(t, identity, rows, "replay with LANTERN_MATCH_SEED="+strconv.FormatUint(seed, 10)+" case "+strconv.Itoa(i))
		statuses[classifyTorrents(identity, rows).status]++
	}
	for _, status := range []string{"absent", "truncated", "verified", "conflict"} {
		if statuses[status] < 500 {
			t.Fatalf("seed %d reached %s only %d times: %v", seed, status, statuses[status], statuses)
		}
	}
}

func TestReleaseClaimsAloneNeverVerifyADownloaderEntry(t *testing.T) {
	identity := downloadIdentity{claim1: matchV1[0], claim2: matchV2[0]}
	for _, row := range []map[string]any{
		{"hash": matchV1[0]},
		{"hash": matchV1[0], "infohash_v1": matchV1[0]},
		{"hash": matchV2[0][:40], "infohash_v2": matchV2[0]},
		{"hash": matchV2[0][:40], "infohash_v1": matchV1[0], "infohash_v2": matchV2[0]},
	} {
		object := jsjson.NewObject()
		for _, key := range []string{"hash", "infohash_v1", "infohash_v2"} {
			if value, ok := row[key]; ok {
				object.Set(key, value)
			}
		}
		if got := classifyTorrents(identity, []any{object}); got.status != "truncated" {
			t.Fatalf("release metadata alone matched %v as %s", row, got.status)
		}
	}
}

func FuzzDownloaderMatching(f *testing.F) {
	f.Add([]byte{})
	f.Add([]byte{1, 1, 0, 0, 0, 2, 2, 6, 0, 2, 2, 9, 0})
	f.Add([]byte{1, 2, 2, 3, 1, 3, 2, 6, 0, 1, 6, 1, 9, 1, 2, 8, 1, 6, 2, 9, 1})
	f.Add([]byte{0, 1, 0, 4, 1, 4, 5, 8, 1, 1, 10, 0, 3, 2, 9, 0})
	f.Fuzz(func(t *testing.T, data []byte) {
		identity, rows := generateMatchCase(&fuzzMatchSource{data: data})
		checkTorrentMatchInvariants(t, identity, rows, "fuzz input")
	})
}
