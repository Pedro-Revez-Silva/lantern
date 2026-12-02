package mediaproc

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"syscall"
	"testing"
	"time"

	"lantern/internal/jsjson"
	"lantern/internal/shutdown"
)

func fakeSubtitleOwner(t *testing.T, script string) (*SubtitleOwnerProcess, string) {
	t.Helper()
	root := t.TempDir()
	config, program := filepath.Join(root, "config"), filepath.Join(root, "owner")
	if err := os.WriteFile(config, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(program, []byte("#!/bin/sh\n"+script), 0700); err != nil {
		t.Fatal(err)
	}
	process, err := NewSubtitleOwnerProcess(SubtitleOwnerConfig{Command: program, Config: config})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(process.Close)
	return process, program
}

func subtitleTestRequest(op SubtitleOperation) *jsjson.Object {
	request := jsjson.NewObject()
	request.Set("protocol", float64(1))
	request.Set("op", string(op))
	return request
}

func TestSubtitleCapabilityPinsTheExecutableAndUsesTheWireContract(t *testing.T) {
	process, program := fakeSubtitleOwner(t, `
[ "$1" = requests ] && [ "$2" = -config ] && [ "$4" = capabilities ] || exit 12
IFS= read -r line
[ "$line" = '{"protocol":1,"op":"capabilities"}' ] || exit 13
printf '%s\n' '{"protocol":1,"op":"capabilities","ok":true}'
`)
	if err := os.Rename(program, program+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(program, []byte("#!/bin/sh\nexit 5\n"), 0700); err != nil {
		t.Fatal(err)
	}
	out := process.Call(t.Context(), SubtitleOwnerCall{Operation: SubtitleCapabilities, Request: subtitleTestRequest(SubtitleCapabilities), Timeout: time.Second})
	if !out.Sent || out.Reply == nil || out.Code == nil || *out.Code != 0 {
		t.Fatalf("capabilities outcome %+v", out)
	}
}

func TestSubtitleRunUsesHeldLifetimeAndClosesInputWhenPermitIsWithdrawn(t *testing.T) {
	process, _ := fakeSubtitleOwner(t, `
[ "$4" = run ] && [ -f /proc/self/fd/3 ] || exit 12
IFS= read -r request
printf '%s\n' '{"protocol":1,"event":"permit","seq":1,"step":"read"}'
IFS= read -r permit
[ "$permit" = '{"protocol":1,"permit":1}' ] || exit 13
printf '%s\n' '{"protocol":1,"event":"permit","seq":2,"step":"publish"}'
if IFS= read -r permit; then exit 14; fi
printf '%s\n' '{"protocol":1,"op":"run","ok":false,"refusal":"permit_withdrawn"}'
`)
	lockPath := filepath.Join(t.TempDir(), "locks", "fixture.lock")
	lifetime, err := OpenSubtitleLifetime(lockPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer lifetime.Close()
	identity := lifetime.Identity()
	var seen []SubtitleStep
	out := process.Call(t.Context(), SubtitleOwnerCall{Operation: SubtitleRun, Request: subtitleTestRequest(SubtitleRun), Lifetime: lifetime,
		Permit: func(step SubtitleStep, grant func() bool) bool {
			if other, err := OpenSubtitleLifetime(lockPath, &identity); !errors.Is(err, ErrLifetimeBusy) {
				if other != nil {
					other.Close()
				}
				t.Errorf("lifetime returned %v while a child held it", err)
			}
			seen = append(seen, step)
			return step == SubtitleRead && grant()
		}})
	if !slices.Equal(seen, []SubtitleStep{SubtitleRead, SubtitlePublish}) ||
		!out.Sent || out.EffectPermitted || out.Reply == nil || out.Code == nil || *out.Code != 0 {
		t.Fatalf("steps %v, outcome %+v", seen, out)
	}
	lifetime.Close()
	released, err := OpenSubtitleLifetime(lockPath, &identity)
	if err != nil {
		t.Fatal(err)
	}
	released.Close()
	if err := os.Rename(lockPath, lockPath+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lockPath, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenSubtitleLifetime(lockPath, &identity); !errors.Is(err, ErrLifetimeUnavailable) {
		t.Fatal("accepted replacement lock:", err)
	}
}

func TestSubtitleOwnerRejectsInvalidOrTruncatedReplies(t *testing.T) {
	for _, reply := range []string{
		`{"protocol":1,"op":"status","ok":true,"float":0.5}`,
		`{"protocol":1,"event":"permit","seq":1,"step":"publish"}`,
		`{"protocol":1,"op":"preview","ok":true}`,
	} {
		process, _ := fakeSubtitleOwner(t, "IFS= read -r request\nprintf '%s\\n' '"+reply+"'")
		out := process.Call(t.Context(), SubtitleOwnerCall{Operation: SubtitleStatus, Request: subtitleTestRequest(SubtitleStatus), Timeout: time.Second})
		if !out.Sent || out.Reply != nil {
			t.Fatalf("accepted %s, %+v", reply, out)
		}
	}
	process, _ := fakeSubtitleOwner(t, "IFS= read -r request\nprintf '%s' '{\"protocol\":1,\"op\":\"status\",\"ok\":true}'")
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	out := process.Call(ctx, SubtitleOwnerCall{Operation: SubtitleStatus, Request: subtitleTestRequest(SubtitleStatus), Timeout: time.Second})
	if !out.Sent || out.Reply != nil {
		t.Fatalf("accepted truncated reply: %+v", out)
	}
}

func TestShutdownStopsSubtitleHelperThatKeepsItsPipeOpen(t *testing.T) {
	dir := t.TempDir()
	marker, blocked := filepath.Join(dir, "started"), filepath.Join(dir, "blocked")
	if err := syscall.Mkfifo(blocked, 0600); err != nil {
		t.Fatal(err)
	}
	process, _ := fakeSubtitleOwner(t, "IFS= read -r request\n: > "+strconv.Quote(marker)+"\nIFS= read -r blocked < "+strconv.Quote(blocked)+"\n")
	signal, stop := context.WithCancel(t.Context())
	defer stop()
	const budget = time.Second
	ctx := shutdown.New(signal, budget).Attach(t.Context())
	done := make(chan SubtitleOwnerOutcome, 1)
	go func() {
		done <- process.Call(ctx, SubtitleOwnerCall{Operation: SubtitleStatus, Request: subtitleTestRequest(SubtitleStatus), Timeout: 3 * time.Second})
	}()
	waitForFileEffectPermission(t, marker)
	stop()
	select {
	case out := <-done:
		if !out.Sent || out.Reply != nil || process.runner.Children() != 0 {
			t.Fatalf("subtitle helper did not release its process and pipes: %+v", out)
		}
	case <-time.After(budget):
		t.Fatal("subtitle helper exceeded the shutdown grace")
	}
}
