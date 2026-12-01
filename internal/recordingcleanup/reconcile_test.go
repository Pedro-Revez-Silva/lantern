package recordingcleanup

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

func TestRecordingCrashFixture(t *testing.T) {
	root := os.Getenv("LANTERN_TEST_RECORDING_CRASH_ROOT")
	if root == "" {
		t.Skip("run through the recording cleanup crash fixture")
	}
	mode, workflow, boundary := os.Getenv("LANTERN_TEST_RECORDING_CRASH_MODE"), os.Getenv("LANTERN_TEST_RECORDING_CRASH_WORKFLOW"), os.Getenv("LANTERN_TEST_RECORDING_CRASH_BOUNDARY")
	archive, operation, source, itemKey := strings.Repeat("a", 32), strings.Repeat("b", 32), strings.Repeat("c", 32), strings.Repeat("d", 32)
	hash := media.ArchiveHash([]byte("exact crash fixture bytes"))
	a, err := LockArchive(root, archive, mode == "write")
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if _, err := a.OpenLayout(mode == "write"); err != nil {
		t.Fatal(err)
	}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	if mode == "read" {
		result := []string{}
		switch workflow {
		case "purge":
			found, err := a.RecoverPurge(operation)
			check(err)
			for _, item := range found {
				result = append(result, item.Observed)
			}
		case "return":
			found, err := a.RecoverReturn(operation)
			check(err)
			for _, item := range found {
				result = append(result, item.Observed)
			}
		case "orphan-purge":
			found, err := a.RecoverOrphanPurge(operation, nil)
			check(err)
			for _, item := range found {
				result = append(result, item.State)
			}
		default:
			t.Fatal("invalid workflow")
		}
		report, err := json.Marshal(result)
		check(err)
		fmt.Printf("RESULT %s\n", report)
		return
	}
	point := func(step string) {
		if step == boundary {
			fmt.Println("READY " + step)
			for {
				time.Sleep(time.Hour)
			}
		}
	}
	seen, err := a.InspectAsset(hash, nil)
	check(err)
	if seen.State != "ok" {
		t.Fatal(seen.State)
	}
	item := JournalItem{hash, operation, itemKey, seen.Identity}
	runner := mediaproc.New(mediaproc.Config{})
	defer runner.Close()
	options := EffectOptions{
		Runner: runner, Helper: os.Getenv("LANTERN_TEST_RECORDING_EFFECT_HELPER"),
		Authorize: func(_ context.Context) error { return nil },
	}
	stage := func() {
		report, err := a.Stage(t.Context(), item, options)
		check(err)
		if report.Outcome != "moved" {
			t.Fatal(report)
		}
	}
	purge := func(hold string) {
		report, err := a.PurgeSlot(t.Context(), item, hold, options)
		check(err)
		if report.Outcome != "purged" {
			t.Fatal(report)
		}
	}
	const at int64 = 1700000000123
	recordings := []string{strings.Repeat("e", 32)}
	switch workflow {
	case "purge":
		w, err := a.CreateJournal(operation, PurgeFormat, PurgeBegin{"begin", "purge", nil, recordings}, at)
		check(err)
		defer w.Close()
		point("journal")
		check(w.Append(PurgeIntent{"intent", 0, []PurgeItem{{item, "asset"}}}, at))
		point("intent")
		stage()
		point("moved")
		purge(item.Item)
		point("reported")
		check(w.Append(BatchReceipt{"receipt", hash, item.Item, "removed"}, at))
		point("receipt")
	case "return":
		item.Owner = source
		stage()
		w, err := a.CreateJournal(operation, ReturnFormat, ReturnBegin{"begin", source, []string{source}, recordings}, at)
		check(err)
		defer w.Close()
		point("journal")
		check(w.Append(ReturnIntent{"intent", 0, []ReturnItem{{item, "move"}}}, at))
		point("intent")
		report, err := a.Return(t.Context(), item, options)
		check(err)
		if report.Outcome != "moved" {
			t.Fatal(report)
		}
		point("moved")
		check(w.Append(BatchReceipt{"receipt", hash, item.Item, "returned"}, at))
		point("receipt")
	case "orphan-purge":
		item.Owner = source
		stage()
		claim := ClaimIdentity{strings.Repeat("1", 32), strings.Repeat("2", 32)}
		w, err := a.CreateJournal(operation, OrphanPurgeFormat, OrphanPurgeBegin{"begin", "purge", source, claim, []JournalItem{item}}, at)
		check(err)
		defer w.Close()
		point("journal")
		check(w.Append(OrphanIntent{"intent", hash}, at))
		point("intent")
		purge(operation)
		point("reported")
		check(w.Append(OrphanReceipt{"receipt", hash, "removed"}, at))
		point("receipt")
		check(w.Append(OrphanOutcome{"outcome", []Observation{{hash, "removed"}}}, at))
		point("outcome")
	}
	t.Fatal("the crash boundary was not reached")
}
