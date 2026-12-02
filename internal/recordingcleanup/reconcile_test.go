package recordingcleanup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"testing"
	"time"

	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/shutdown"
)

func TestRecordingCrashFixture(t *testing.T) {
	root := os.Getenv("LANTERN_TEST_RECORDING_CRASH_ROOT")
	if root == "" {
		t.Skip("run through the recording cleanup crash fixture")
	}
	mode, workflow, boundary := os.Getenv("LANTERN_TEST_RECORDING_CRASH_MODE"), os.Getenv("LANTERN_TEST_RECORDING_CRASH_WORKFLOW"), os.Getenv("LANTERN_TEST_RECORDING_CRASH_BOUNDARY")
	archive, operation, source, itemKey := strings.Repeat("a", 32), strings.Repeat("b", 32), strings.Repeat("c", 32), strings.Repeat("d", 32)
	hash := media.ArchiveHash([]byte("exact crash fixture bytes"))
	a, err := LockArchive(root, archive, mode != "read")
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if _, err := a.OpenLayout(mode != "read"); err != nil {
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
	ctx := t.Context()
	if mode == "shutdown" {
		signalCtx, stop := signal.NotifyContext(ctx, syscall.SIGTERM)
		defer stop()
		ctx = shutdown.New(signalCtx, helperShutdownGrace).Attach(ctx)
	}
	interrupted := func(err error) bool {
		t.Helper()
		if mode == "shutdown" && errors.Is(err, mediaproc.ErrEffectUnconfirmed) {
			fmt.Println("UNCONFIRMED")
			return true
		}
		check(err)
		return false
	}
	stage := func() bool {
		report, err := a.Stage(ctx, item, options)
		if interrupted(err) {
			return false
		}
		if report.Outcome != "moved" {
			t.Fatal(report)
		}
		return true
	}
	purge := func(hold string) bool {
		report, err := a.PurgeSlot(ctx, item, hold, options)
		if interrupted(err) {
			return false
		}
		if report.Outcome != "purged" {
			t.Fatal(report)
		}
		return true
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
		if !stage() {
			return
		}
		point("moved")
		if !purge(item.Item) {
			return
		}
		point("reported")
		check(w.Append(BatchReceipt{"receipt", hash, item.Item, "removed"}, at))
		point("receipt")
	case "return":
		item.Owner = source
		if !stage() {
			return
		}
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
		if !stage() {
			return
		}
		claim := ClaimIdentity{strings.Repeat("1", 32), strings.Repeat("2", 32)}
		w, err := a.CreateJournal(operation, OrphanPurgeFormat, OrphanPurgeBegin{"begin", "purge", source, claim, []JournalItem{item}}, at)
		check(err)
		defer w.Close()
		point("journal")
		check(w.Append(OrphanIntent{"intent", hash}, at))
		point("intent")
		if !purge(operation) {
			return
		}
		point("reported")
		check(w.Append(OrphanReceipt{"receipt", hash, "removed"}, at))
		point("receipt")
		check(w.Append(OrphanOutcome{"outcome", []Observation{{hash, "removed"}}}, at))
		point("outcome")
	}
	t.Fatal("the crash boundary was not reached")
}
