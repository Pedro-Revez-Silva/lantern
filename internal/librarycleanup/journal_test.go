package librarycleanup

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/sys/unix"

	"lantern/internal/fileeffects"
)

func journalFixture(t *testing.T) JournalOptions {
	t.Helper()
	root := t.TempDir()
	options := JournalOptions{Root: filepath.Join(root, "recovery"), SourceRoot: filepath.Join(root, "source"),
		Instance: strings.Repeat("a", 32), Library: "library-one", Witness: EmptyHead()}
	for _, path := range []string{options.Root, options.SourceRoot} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	return options
}

func allowJournal() error {
	return nil
}

func openTestJournal(t *testing.T, options JournalOptions) *Journal {
	t.Helper()
	journal, err := OpenJournal(options, allowJournal)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := journal.Close(); err != nil {
			t.Error(err)
		}
	})
	return journal
}

func exampleItem(operation, item string, epoch int64) OperationItem {
	return OperationItem{ItemKey{strings.Repeat(operation, 32), strings.Repeat(item, 32)}, epoch}
}

func TestJournalMatchesTheNodeChainAndContinuesItsRecords(t *testing.T) {
	expected, err := os.ReadFile("testdata/node-journal.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	options := journalFixture(t)
	j := openTestJournal(t, options)
	original, recovery, purge, later := exampleItem("b", "c", 1), exampleItem("d", "e", 2), exampleItem("f", "0", 3), exampleItem("1", "2", 4)
	identity := fileeffects.Identity{Device: "42", Inode: "52", Size: "62", Mtime: "72", Links: 2}
	main := Entry{"main", "film", "folder/Épisode\u2028one.mkv", identity}
	alias := Entry{"alias-0", "other-film", "alias.mkv", identity}
	hold := PurgeEntry{"main", ".hold-" + purge.OperationID + "-main", identity}
	serial := identity
	serial.Links = 1
	after := Intent{OperationItem: later, Action: "quarantine", Entries: []Entry{{"main", "later", "later.mkv", serial}}}
	at := int64(1700000000000)
	head := EmptyHead()
	accept := func(next Head, replayed bool, err error) {
		t.Helper()
		if err != nil || replayed || next.Sequence != head.Sequence+1 {
			t.Fatalf("append %d: %v %v %v", head.Sequence+1, next, replayed, err)
		}
		head = next
		at++
	}
	accept(j.WriteIntent(Intent{OperationItem: original, Action: "quarantine", Entries: []Entry{main, alias}}, head, at, allowJournal))
	committed := head
	accept(j.WriteOutcome(Outcome{original, "staged"}, head, at, allowJournal))
	accept(j.WriteIntent(Intent{OperationItem: recovery, Action: "recover", From: original.ItemKey}, head, at, allowJournal))
	accept(j.WriteOutcome(Outcome{recovery, "partial"}, head, at, allowJournal))
	accept(j.WriteIntent(Intent{OperationItem: purge, Action: "purge", From: original.ItemKey, PurgeEntries: []PurgeEntry{hold}}, head, at, allowJournal))
	accept(j.WriteReceipt(Receipt{purge, "main", "removed"}, head, at, allowJournal))
	accept(j.WriteOutcome(Outcome{purge, "purged"}, head, at, allowJournal))
	full := filepath.Join(options.Root, journalName)
	data, err := os.ReadFile(full)
	rows := bytes.SplitAfter(expected, []byte{'\n'})
	nodePrefix := bytes.Join(rows[:7], nil)
	if err != nil || !bytes.Equal(data, nodePrefix) {
		t.Fatalf("Go journal differs from Node: %v\nGo: %s\nNode: %s", err, data, nodePrefix)
	}
	if err := j.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, nodePrefix, 0600); err != nil {
		t.Fatal(err)
	}
	options.Witness = committed
	restarted := openTestJournal(t, options)
	if next, replayed, err := restarted.WriteOutcome(Outcome{original, "staged"}, committed, at, allowJournal); err != nil || !replayed || next.Sequence != 2 {
		t.Fatal(next, replayed, err)
	}
	if _, _, err := restarted.WriteIntent(after, head, at, allowJournal); !errors.Is(err, ErrAhead) {
		t.Fatal(err)
	}
	if err := restarted.AcceptReconciledHead(committed, allowJournal); !errors.Is(err, ErrReconcileChange) {
		t.Fatal(err)
	}
	if err := restarted.AcceptReconciledHead(head, allowJournal); err != nil {
		t.Fatal(err)
	}
	accept(restarted.WriteIntent(after, head, at, allowJournal))
	data, err = os.ReadFile(full)
	if err != nil || !bytes.Equal(data, expected) {
		t.Fatalf("resumed journal differs from Node: %v\nGo: %s\nNode: %s", err, data, expected)
	}
	items, err := restarted.Items()
	if err != nil || len(items) != 4 || items[2].Outcome.State != "purged" ||
		len(items[2].Removed) != 1 || items[2].Removed[0] != "main" {
		t.Fatal(items, err)
	}
}

func TestJournalKeepsLifetimeOwnershipAndRefusesChangedEvidence(t *testing.T) {
	options := journalFixture(t)
	j := openTestJournal(t, options)
	guard, err := j.EffectLease(allowJournal)
	if err != nil {
		t.Fatal(err)
	}
	if err := j.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenJournal(options, allowJournal); !errors.Is(err, ErrBusy) {
		t.Fatal(err)
	}
	if err := guard.Close(); err != nil {
		t.Fatal(err)
	}
	next := openTestJournal(t, options)
	path := filepath.Join(options.Root, journalName)
	sentinel := filepath.Join(filepath.Dir(options.Root), "unrelated")
	if err := os.WriteFile(sentinel, []byte("unrelated"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(sentinel, path); err != nil {
		t.Fatal(err)
	}
	identity := fileeffects.Identity{Device: "1", Inode: "2", Size: "3", Mtime: "4", Links: 1}
	intent := Intent{OperationItem: exampleItem("b", "c", 1), Action: "quarantine",
		Entries: []Entry{{"main", "film", "film.mkv", identity}}}
	if _, _, err = next.WriteIntent(intent, EmptyHead(), 10, allowJournal); !errors.Is(err, errJournalOwner) {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(sentinel); err != nil || string(data) != "unrelated" {
		t.Fatal(string(data), err)
	}
}

func TestJournalObservationRefusesReplacementAliasesAndSymlinkParents(t *testing.T) {
	options := journalFixture(t)
	j := openTestJournal(t, options)
	folder := filepath.Join(options.SourceRoot, "folder")
	if err := os.Mkdir(folder, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(folder, "movie")
	if err := os.WriteFile(path, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	var stat unix.Stat_t
	if err := unix.Lstat(path, &stat); err != nil {
		t.Fatal(err)
	}
	identity, ok := fileeffects.RegularIdentity(stat)
	if !ok {
		t.Fatal("regular source was refused")
	}
	item := exampleItem("b", "c", 1)
	first := Intent{OperationItem: item, Action: "quarantine", Entries: []Entry{{"main", "movie", "folder/movie", identity}}}
	if _, _, err := j.WriteIntent(first, EmptyHead(), 1, allowJournal); err != nil {
		t.Fatal(err)
	}
	check := func(want Location) {
		t.Helper()
		obs, err := j.Observe(item.ItemKey, allowJournal)
		if err != nil || len(obs) != 1 || obs[0] != (Observation{"main", want, Missing}) {
			t.Fatal(obs, err)
		}
	}
	check(Matches)
	outside := filepath.Join(filepath.Dir(options.SourceRoot), "outside")
	if err := os.Link(path, outside); err != nil {
		t.Fatal(err)
	}
	check(Changed)
	backup := filepath.Join(filepath.Dir(options.SourceRoot), "other-folder")
	if err := os.Rename(folder, backup); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(backup, folder); err != nil {
		t.Fatal(err)
	}
	check(Unsafe)
	if data, err := os.ReadFile(outside); err != nil || string(data) != "original" {
		t.Fatal(string(data), err)
	}
}

func TestJournalRejectsATornOrForgedChainWithoutRewriting(t *testing.T) {
	node, err := os.ReadFile("testdata/node-journal.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	for i, malformed := range [][]byte{node[:len(node)-1], bytes.Replace(node, []byte(`"library":"library-one"`), []byte(`"library":"library-two"`), 1)} {
		t.Run(strconv.Itoa(i), func(t *testing.T) {
			options := journalFixture(t)
			journal := openTestJournal(t, options)
			if err := journal.Close(); err != nil {
				t.Fatal(err)
			}
			log := filepath.Join(options.Root, journalName)
			if err := os.WriteFile(log, malformed, 0600); err != nil {
				t.Fatal(err)
			}
			if j, err := OpenJournal(options, allowJournal); j != nil || err == nil {
				t.Fatal("invalid chain opened", err)
			}
			if data, err := os.ReadFile(log); err != nil || !bytes.Equal(data, malformed) {
				t.Fatal("invalid chain was modified", err)
			}
		})
	}
}
