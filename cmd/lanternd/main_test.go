package main

import (
	"bytes"
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"lantern/internal/frontdoor"
	"lantern/internal/shutdown"
)

func TestServerShutdownBoundsCleanupThatIgnoresCancellation(t *testing.T) {
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	grace := shutdown.New(ctx, 200*time.Millisecond)
	defer grace.Start()
	started, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	done := make(chan error, 1)
	go func() {
		done <- waitForServer(grace.Attach(ctx), func(ctx context.Context) error {
			<-ctx.Done()
			close(started)
			<-release
			return nil
		})
	}()
	stop()
	<-started
	select {
	case err := <-done:
		if !errors.Is(err, frontdoor.ErrShutdownForced) {
			t.Fatalf("shutdown result: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("shutdown waited for stalled cleanup")
	}
}

func TestMain(m *testing.M) {
	if os.Getenv("LANTERND_TEST_RUN_MAIN") == "1" {
		os.Args = append([]string{"lanternd"}, strings.Fields(os.Getenv("LANTERND_TEST_ARGS"))...)
		main()
		return
	}
	os.Exit(m.Run())
}

func runLanternd(t *testing.T, address string, args ...string) (int, string, string) {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	command := exec.Command(self)
	command.Env = []string{"LANTERND_TEST_RUN_MAIN=1", "LANTERND_TEST_ARGS=" + strings.Join(args, " "), "LANTERN_LISTEN=" + address, "LANTERN_NATIVE_ROUTES=none", "HOME=" + t.TempDir(), "PATH=/usr/bin:/bin"}
	var out, problems bytes.Buffer
	command.Stdout, command.Stderr = &out, &problems
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- command.Wait() }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		listening := false
		if conn, err := net.Dial("tcp", address); err == nil {
			conn.Close()
			listening = true
		}
		command.Process.Kill()
		<-done
		t.Fatalf("lanternd %v kept running (listening: %v)", args, listening)
	}
	return command.ProcessState.ExitCode(), out.String(), problems.String()
}

func TestLanterndRefusesArgumentsItDoesNotUnderstandWithoutListening(t *testing.T) {
	address := "127.0.0.1:47897"
	for _, args := range [][]string{{"--halp"}, {"serve"}, {"-v"}, {"--help", "--version"}, {"--listen=127.0.0.1:47898"}} {
		code, out, problems := runLanternd(t, address, args...)
		if code != 2 || out != "" || !strings.Contains(problems, "unexpected argument") || !strings.Contains(problems, "Usage: lanternd") {
			t.Fatalf("%v: exit %d, stdout %q, stderr %q", args, code, out, problems)
		}
		if conn, err := net.Dial("tcp", address); err == nil {
			conn.Close()
			t.Fatalf("%v: something is listening on %s", args, address)
		}
	}
}

func TestHelpAndVersionPrintAndExit(t *testing.T) {
	for _, flag := range []string{"-h", "--help"} {
		code, out, problems := runLanternd(t, "127.0.0.1:47897", flag)
		if code != 0 || !strings.HasPrefix(out, "Usage: lanternd") || problems != "" {
			t.Fatalf("%s: exit %d, stdout %q, stderr %q", flag, code, out, problems)
		}
	}
	code, out, problems := runLanternd(t, "127.0.0.1:47897", "--version")
	if code != 0 || !strings.HasPrefix(out, "lanternd ") || !strings.Contains(out, "go1.") || problems != "" {
		t.Fatalf("--version: exit %d, stdout %q, stderr %q", code, out, problems)
	}
}
