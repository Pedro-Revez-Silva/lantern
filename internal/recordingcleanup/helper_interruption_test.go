package recordingcleanup

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"lantern/internal/media"
)

const helperShutdownGrace = 2 * time.Second

func TestPermittedRecordingHelperKillAndRestart(t *testing.T) {
	cc, err := exec.LookPath("cc")
	if err != nil {
		t.Skip("the native helper requires a C compiler")
	}
	source, err := os.ReadFile("../../src/native/media-fs.c")
	if err != nil {
		t.Fatal(err)
	}
	boundaries := []struct {
		name, statement, observed string
	}{
		{"staged before reporting", "return finish(\"moved\", \"complete\", true);", "staged"},
		{"unlinked before receipt", "if (fstat(source, &s) || (uintmax_t)s.st_nlink != e.links - 1", "unknown"},
	}
	for _, boundary := range boundaries {
		t.Run(boundary.name, func(t *testing.T) {
			for _, signal := range []syscall.Signal{syscall.SIGKILL, syscall.SIGTERM} {
				t.Run(signal.String(), func(t *testing.T) {
					testPermittedRecordingInterruption(t, cc, string(source), boundary.statement, boundary.observed, signal)
				})
			}
		})
	}
}

func testPermittedRecordingInterruption(t *testing.T, cc, source, statement, observed string, signal syscall.Signal) {
	t.Helper()
	root := t.TempDir()
	marker := filepath.Join(root, "checkpoint")
	checkpoint := "FILE *checkpoint = fopen(" + strconv.Quote(marker) + ", \"w\");\n" +
		"    if (!checkpoint || fclose(checkpoint)) return 1;\n" +
		"    for (;;) pause();\n    "
	if strings.Count(source, statement) != 1 {
		t.Fatalf("native helper checkpoint missing or ambiguous: %q", statement)
	}
	instrumented := strings.Replace(source, statement, checkpoint+statement, 1)
	cfile, helper := filepath.Join(root, "helper.c"), filepath.Join(root, "helper")
	if err := os.WriteFile(cfile, []byte(instrumented), 0600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.CommandContext(t.Context(), cc, "-std=c17", "-O2", cfile, "-o", helper).CombinedOutput(); err != nil {
		t.Fatalf("compile helper: %v\n%s", err, out)
	}
	archive := filepath.Join(root, "archive")
	if err := os.MkdirAll(filepath.Join(archive, "assets"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(archive, "staging"), 0700); err != nil {
		t.Fatal(err)
	}
	instance, operation := strings.Repeat("a", 32), strings.Repeat("b", 32)
	if err := os.WriteFile(filepath.Join(archive, ".owner"), []byte(`{"format":"lantern-recordings-v1","id":"`+instance+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	contents := []byte("exact crash fixture bytes")
	published := filepath.Join(archive, "assets", media.ArchiveHash(contents)+".bin")
	if err := os.WriteFile(published, contents, 0600); err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	process := func(ctx context.Context, mode string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, executable, "-test.run", "^TestRecordingCrashFixture$")
		cmd.Env = append(os.Environ(),
			"GORACE=atexit_sleep_ms=0",
			"LANTERN_TEST_RECORDING_CRASH_ROOT="+archive,
			"LANTERN_TEST_RECORDING_CRASH_WORKFLOW=purge",
			"LANTERN_TEST_RECORDING_CRASH_BOUNDARY=",
			"LANTERN_TEST_RECORDING_EFFECT_HELPER="+helper,
			"LANTERN_TEST_RECORDING_CRASH_MODE="+mode)
		return cmd
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	mode := "write"
	if signal == syscall.SIGTERM {
		mode = "shutdown"
	}
	writer := process(ctx, mode)
	var log bytes.Buffer
	writer.Stdout, writer.Stderr = &log, &log
	if err := writer.Start(); err != nil {
		t.Fatal(err)
	}
	waited := false
	defer func() {
		if !waited {
			_ = writer.Process.Kill()
			_ = writer.Wait()
		}
	}()
	for {
		if _, err := os.Stat(marker); err == nil {
			break
		}
		select {
		case <-ctx.Done():
			_ = writer.Wait()
			waited = true
			t.Fatalf("helper did not reach its permitted checkpoint: %s", log.String())
		case <-time.After(5 * time.Millisecond):
		}
	}
	held, err := LockArchive(archive, instance, false)
	if !errors.Is(err, ErrArchiveBusy) {
		if held != nil {
			held.Close()
		}
		t.Fatalf("pending helper did not keep archive ownership: %v", err)
	}
	journal := filepath.Join(archive, "lifecycle", "journal", operation+".jsonl")
	before, err := os.ReadFile(journal)
	if err != nil {
		t.Fatal(err)
	}
	startedShutdown := time.Now()
	if err := writer.Process.Signal(signal); err != nil {
		t.Fatal(err)
	}
	err = writer.Wait()
	waited = true
	if signal == syscall.SIGKILL && err == nil {
		t.Fatal("writer exited successfully after SIGKILL")
	}
	if signal == syscall.SIGTERM {
		if err != nil || !bytes.Contains(log.Bytes(), []byte("UNCONFIRMED")) {
			t.Fatalf("shutdown did not return an unconfirmed outcome: %v\n%s", err, log.String())
		}
		if elapsed := time.Since(startedShutdown); elapsed > helperShutdownGrace {
			t.Fatalf("writer exited in %s, grace is %s", elapsed, helperShutdownGrace)
		}
	}
	for {
		lock, err := LockArchive(archive, instance, false)
		if err == nil {
			lock.Close()
			break
		}
		if !errors.Is(err, ErrArchiveBusy) {
			t.Fatal(err)
		}
		select {
		case <-ctx.Done():
			t.Fatal("permitted helper still holds the archive after SIGKILL")
		case <-time.After(5 * time.Millisecond):
		}
	}
	got, err := process(ctx, "read").CombinedOutput()
	if err != nil || !bytes.Contains(got, []byte("RESULT ["+strconv.Quote(observed)+"]\n")) {
		t.Fatalf("restart observation, want %s: %v\n%s", observed, err, got)
	}
	after, err := os.ReadFile(journal)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatalf("restart changed journal evidence: %v", err)
	}
	if observed == "staged" {
		var retained int
		err := filepath.WalkDir(archive, func(path string, entry os.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			data, err := os.ReadFile(path)
			if bytes.Equal(data, contents) {
				retained++
			}
			return err
		})
		if err != nil || retained != 1 {
			t.Fatalf("archive retained %d byte-identical assets: %v", retained, err)
		}
	}
}
