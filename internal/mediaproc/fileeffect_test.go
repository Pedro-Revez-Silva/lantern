package mediaproc

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lantern/internal/frontdoor"
)

func runTestFileEffect(args []string) int {
	action := strings.TrimSuffix(os.Args[1], "-v1")
	permitted, release := args[0], args[1]
	fmt.Printf("{\"contract\":\"lantern.media-%s\",\"version\":1,\"stage\":\"ready\"}\n", action)
	if line, err := bufio.NewReader(os.Stdin).ReadString('\n'); err != nil || line != "go\n" {
		return 1
	}
	if err := os.WriteFile(permitted, nil, 0600); err != nil {
		return 2
	}
	for {
		if _, err := os.Stat(release); err == nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	outcome := "moved"
	if action == "purge" {
		outcome = "purged"
	}
	fmt.Printf("{\"contract\":\"lantern.media-%s\",\"version\":1,\"stage\":\"done\",\"outcome\":%q,\"reason\":\"complete\",\"attempted\":true}\n", action, outcome)
	return 0
}

func fileEffectTestJob(t *testing.T, action FileEffect) (FileEffectJob, string, string) {
	t.Helper()
	dir := t.TempDir()
	lifetime, err := os.Create(filepath.Join(dir, "lifetime"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = lifetime.Close() })
	permitted, release := filepath.Join(dir, "permitted"), filepath.Join(dir, "release")
	return FileEffectJob{
		Helper: self(t), Action: action, Arguments: []string{helperFlag + "file-effect", permitted, release},
		Lifetime: lifetime, Timeout: 10 * time.Second, Authorize: func(context.Context) error { return nil },
	}, permitted, release
}

func waitForFileEffectPermission(t *testing.T, path string) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("helper did not receive permission")
}

func TestPermittedHungFileEffectRespectsServerShutdownGrace(t *testing.T) {
	job, permitted, _ := fileEffectTestJob(t, MoveFile)
	job.Timeout = 15 * time.Second
	runner := New(Config{Slots: 1})
	defer runner.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	result := make(chan error, 1)
	handler := http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		_, err := runner.RunFileEffect(r.Context(), job)
		result <- err
	})
	stopped := make(chan error, 1)
	go func() {
		server := frontdoor.NewServer(handler, slog.New(slog.DiscardHandler))
		stopped <- frontdoor.Serve(ctx, server, listener, frontdoor.ShutdownGrace)
	}()
	go func() {
		response, err := http.Get("http://" + listener.Addr().String())
		if err == nil {
			response.Body.Close()
		}
	}()
	waitForFileEffectPermission(t, permitted)
	start := time.Now()
	stop()
	select {
	case err := <-stopped:
		if err != nil {
			t.Fatalf("server could not finish draining: %v", err)
		}
		if !errors.Is(<-result, ErrEffectUnconfirmed) || runner.Children() != 0 {
			t.Fatal("shutdown did not stop the permitted helper and return an unconfirmed outcome")
		}
	case <-time.After(frontdoor.ShutdownGrace):
		t.Fatal("server exceeded the shutdown grace")
	}
	if elapsed := time.Since(start); elapsed > frontdoor.ShutdownGrace {
		t.Fatalf("server exited in %s, grace is %s", elapsed, frontdoor.ShutdownGrace)
	}
}

func TestCloseLetsPermittedFileEffectReport(t *testing.T) {
	for _, tt := range []struct {
		action        FileEffect
		outcome       string
		cancelRequest bool
	}{
		{MoveFile, "moved", false},
		{PurgeFile, "purged", true},
	} {
		t.Run(string(tt.action), func(t *testing.T) {
			runner := New(Config{Slots: 1})
			defer runner.Close()
			job, permitted, release := fileEffectTestJob(t, tt.action)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			type result struct {
				report FileEffectReport
				err    error
			}
			finished := make(chan result, 1)
			go func() {
				report, err := runner.RunFileEffect(ctx, job)
				finished <- result{report, err}
			}()
			waitForFileEffectPermission(t, permitted)
			if tt.cancelRequest {
				cancel()
			}
			stopped := make(chan struct{})
			go func() {
				runner.Close()
				close(stopped)
			}()
			<-runner.stopping
			select {
			case <-stopped:
				t.Fatal("runner closed before the permitted helper finished")
			case <-time.After(100 * time.Millisecond):
			}
			if _, err := runner.RunFileEffect(t.Context(), job); !errors.Is(err, ErrEffectNotStarted) {
				t.Fatalf("shutdown admitted a new helper: %v", err)
			}
			if err := os.WriteFile(release, nil, 0600); err != nil {
				t.Fatal(err)
			}
			got := <-finished
			<-stopped
			if got.err != nil || got.report != (FileEffectReport{Outcome: tt.outcome, Reason: "complete", Attempted: true}) || runner.Children() != 0 {
				t.Fatalf("permitted helper result: %+v, %v", got.report, got.err)
			}
		})
	}
}

func TestCloseRefusesFileEffectAwaitingAuthorization(t *testing.T) {
	runner := New(Config{Slots: 1})
	defer runner.Close()
	job, permitted, _ := fileEffectTestJob(t, MoveFile)
	authorization := make(chan struct{})
	calls := 0
	job.Authorize = func(ctx context.Context) error {
		calls++
		if calls == 1 {
			return nil
		}
		close(authorization)
		<-ctx.Done()
		return ctx.Err()
	}
	done := make(chan error, 1)
	go func() {
		_, err := runner.RunFileEffect(t.Context(), job)
		done <- err
	}()
	select {
	case <-authorization:
	case err := <-done:
		t.Fatalf("helper exited before authorization: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("helper did not ask for authorization")
	}
	runner.Close()
	if err := <-done; !errors.Is(err, ErrEffectNotStarted) || runner.Children() != 0 {
		t.Fatalf("unpermitted helper result: %v", err)
	}
	if _, err := os.Stat(permitted); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unpermitted helper acted: %v", err)
	}
}

func TestCloseBoundsPermittedFileEffectByItsDeadline(t *testing.T) {
	runner := New(Config{Slots: 1})
	defer runner.Close()
	job, permitted, _ := fileEffectTestJob(t, PurgeFile)
	job.Timeout = 2 * time.Second
	done := make(chan error, 1)
	go func() {
		_, err := runner.RunFileEffect(t.Context(), job)
		done <- err
	}()
	waitForFileEffectPermission(t, permitted)
	runner.Close()
	if err := <-done; !errors.Is(err, ErrEffectUnconfirmed) || runner.Children() != 0 {
		t.Fatalf("timed out helper result: %v", err)
	}
}
