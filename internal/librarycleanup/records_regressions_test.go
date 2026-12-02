package librarycleanup

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestJournalRefusesIncompleteBOMOnlyLog(t *testing.T) {
	options := journalFixture(t)
	journal := openTestJournal(t, options)
	if err := journal.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(options.Root, journalName)
	data := []byte{0xef, 0xbb, 0xbf}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	reopened, err := OpenJournal(options, allowJournal)
	if reopened != nil {
		defer reopened.Close()
	}
	preserved, readErr := os.ReadFile(path)
	if readErr != nil || !bytes.Equal(preserved, data) {
		t.Fatalf("journal was changed during open: %x, %v", preserved, readErr)
	}
	if reopened != nil || !errors.Is(err, errIncomplete) {
		t.Fatalf("incomplete nonempty journal must be refused: opened=%t, err=%v", reopened != nil, err)
	}
}

func TestLibraryJournalAcceptsCompleteLogWithBOM(t *testing.T) {
	data, err := os.ReadFile("testdata/node-journal.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	plain, marked := emptyHistory(), emptyHistory()
	const instance, library = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "library-one"
	if err := plain.read(data, instance, library); err != nil {
		t.Fatal(err)
	}
	if err := marked.read(append([]byte{0xef, 0xbb, 0xbf}, data...), instance, library); err != nil || marked.head() != plain.head() {
		t.Fatalf("marked journal head %v, want %v: %v", marked.head(), plain.head(), err)
	}
}
