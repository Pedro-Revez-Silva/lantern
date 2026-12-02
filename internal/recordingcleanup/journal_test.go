package recordingcleanup

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/fileeffects"
)

func TestJournalsMatchPinnedNodeBytes(t *testing.T) {
	cases := map[string]JournalFormat{
		"purge": PurgeFormat, "return": ReturnFormat, "return-v2": MultipleReturnFormat,
		"orphan": OrphanFormat, "orphan-purge": OrphanPurgeFormat,
	}
	for name, format := range cases {
		t.Run(name, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("testdata", name+".jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			archive, operation := strings.Repeat("a", 32), strings.Repeat("b", 32)
			dir, err := os.Open(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer dir.Close()

			var writer *Journal
			var prefix []byte
			for i, line := range bytes.Split(bytes.TrimSuffix(data, []byte{'\n'}), []byte{'\n'}) {
				var entry fileeffects.JournalEntry
				if err := json.Unmarshal(line, &entry); err != nil {
					t.Fatal(err)
				}
				payload, err := parsePayload(format, entry.Payload)
				if err != nil {
					t.Fatal(err)
				}
				if i == 0 {
					writer, err = CreateJournal(dir, archive, operation, format, payload, entry.At)
				} else {
					err = writer.Append(payload, entry.At)
				}
				if err != nil {
					t.Fatal(err)
				}
				prefix = append(append(prefix, line...), '\n')
				current, err := fileeffects.ReadStable(dir, operation+".jsonl", 1<<20, true)
				if err != nil || !bytes.Equal(current, prefix) {
					t.Fatalf("record %d differs from Node: %v\n%s\n%s", i+1, err, prefix, current)
				}
				readFormat := format
				if format == MultipleReturnFormat {
					readFormat = ReturnFormat
				}
				state, err := ReadJournal(dir, archive, operation, readFormat)
				if err != nil || state.Records != i+1 || state.Format != format {
					t.Fatalf("cannot read journal prefix %d: %+v %v", i+1, state, err)
				}
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			readFormat := format
			if format == MultipleReturnFormat {
				readFormat = ReturnFormat
			}
			bom := []byte{0xef, 0xbb, 0xbf}
			path := filepath.Join(dir.Name(), operation+".jsonl")
			if err := os.WriteFile(path, append(bom, data...), 0600); err != nil {
				t.Fatal(err)
			}
			marked, err := ReadJournal(dir, archive, operation, readFormat)
			if err != nil || marked.Format != format || marked.Records != len(bytes.Split(bytes.TrimSuffix(data, []byte{'\n'}), []byte{'\n'})) {
				t.Fatalf("complete journal with BOM: %+v, %v", marked, err)
			}
			if err := os.WriteFile(path, bom, 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := ReadJournal(dir, archive, operation, readFormat); !errors.Is(err, errJournal) {
				t.Fatalf("BOM-only journal was accepted: %v", err)
			}
		})
	}
}

func TestJournalRefusesUnsafeFilesAndInvalidRecords(t *testing.T) {
	data, err := os.ReadFile("testdata/orphan-purge.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	archive, operation := strings.Repeat("a", 32), strings.Repeat("b", 32)
	bounds, _ := OrphanPurgeFormat.bounds()
	for name, invalid := range map[string][]byte{
		"truncated":     data[:len(data)-1],
		"bad chain":     bytes.Replace(data, []byte("1700000000123"), []byte("1700000000122"), 1),
		"unknown field": bytes.Replace(data, []byte(`"sequence":1`), []byte(`"extra":1,"sequence":1`), 1),
		"whitespace":    append([]byte(" "), data...),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := parseJournal(invalid, archive, operation, OrphanPurgeFormat, bounds); !errors.Is(err, errJournal) {
				t.Fatalf("invalid journal accepted: %v", err)
			}
		})
	}
	if _, err := parseJournal(data, archive, operation, PurgeFormat, bounds); !errors.Is(err, errJournal) {
		t.Fatalf("wrong format accepted: %v", err)
	}

	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(outside, data, 0o600); err != nil {
		t.Fatal(err)
	}
	for name, link := range map[string]func(string, string) error{"hard link": os.Link, "symlink": os.Symlink} {
		t.Run(name, func(t *testing.T) {
			dir, err := os.Open(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer dir.Close()
			if err := link(outside, filepath.Join(dir.Name(), operation+".jsonl")); err != nil {
				t.Fatal(err)
			}
			if _, err := ReadJournal(dir, archive, operation, OrphanPurgeFormat); err == nil {
				t.Fatal("foreign file accepted as journal")
			}
			if current, err := os.ReadFile(outside); err != nil || !bytes.Equal(current, data) {
				t.Fatalf("outside file changed: %v", err)
			}
		})
	}
}

func TestOrphanPurgeRequiresOrderedIntentsAndReceipts(t *testing.T) {
	dir, err := os.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	archive, operation, source := strings.Repeat("a", 32), strings.Repeat("b", 32), strings.Repeat("c", 32)
	claim := ClaimIdentity{strings.Repeat("1", 32), strings.Repeat("2", 32)}
	identity := fileeffects.Identity{Device: "1", Inode: "2", Size: "3", Mtime: "4", Links: 1}
	items := []JournalItem{
		{strings.Repeat("d", 64), source, strings.Repeat("3", 32), identity},
		{strings.Repeat("e", 64), source, strings.Repeat("4", 32), identity},
	}
	w, err := CreateJournal(dir, archive, operation, OrphanPurgeFormat, OrphanPurgeBegin{"begin", "purge", source, claim, items}, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	for _, invalid := range []any{
		OrphanIntent{"intent", items[1].Hash},
		OrphanReceipt{"receipt", items[0].Hash, "removed"},
		OrphanOutcome{"outcome", []Observation{{items[0].Hash, "removed"}, {items[1].Hash, "unknown"}}},
	} {
		if err := w.Append(invalid, 1); !errors.Is(err, errJournal) {
			t.Fatalf("accepted invalid step %+v: %v", invalid, err)
		}
	}
	state, err := ReadJournal(dir, archive, operation, OrphanPurgeFormat)
	if err != nil || state.Records != 1 {
		t.Fatalf("invalid steps changed the journal: %+v %v", state, err)
	}
}
