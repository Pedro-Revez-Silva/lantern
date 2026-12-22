package mediaproc

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

const helperFlag = "--lantern-helper="

func TestMain(m *testing.M) {
	for i, arg := range os.Args {
		if strings.HasPrefix(arg, helperFlag) {
			os.Exit(helper(strings.TrimPrefix(arg, helperFlag), os.Args[i+1:]))
		}
	}
	os.Exit(m.Run())
}

func helper(mode string, args []string) int {
	switch mode {
	case "file-effect":
		return runTestFileEffect(args)
	case "echo":
		fmt.Print(strings.Join(os.Args[1:], "\n"))
	case "fds":
		entries, _ := os.ReadDir("/proc/self/fd")
		for _, entry := range entries {
			target, _ := os.Readlink("/proc/self/fd/" + entry.Name())
			fmt.Printf("%s %s\n", entry.Name(), target)
		}
	case "env":
		fmt.Print(strings.Join(os.Environ(), "\n"))
	case "cwd":
		dir, _ := os.Getwd()
		fmt.Print(dir)
	case "sleep":
		if len(args) > 0 && args[0] != "" {
			tmp := args[0] + ".tmp"
			if err := os.WriteFile(tmp, []byte(strconv.Itoa(os.Getpid())), 0o600); err == nil {
				_ = os.Rename(tmp, args[0])
			}
		}
		time.Sleep(time.Minute)
	case "grandchild":
		path, _ := os.Executable()
		childArgs := []string{helperFlag + "sleep"}
		if len(args) > 0 && args[0] != "" && !strings.HasPrefix(args[0], "/proc/") {
			childArgs = append(childArgs, args[0])
		}
		cmd := exec.Command(path, childArgs...)
		_ = cmd.Start()
		fmt.Println(cmd.Process.Pid)
		os.Stdout.Sync()
		time.Sleep(time.Minute)
	case "orphan-holder":
		path, _ := os.Executable()
		cmd := exec.Command(path, helperFlag+"sleep")
		cmd.Stdout = os.Stdout
		_ = cmd.Start()
		fmt.Println(cmd.Process.Pid)
		return 0
	case "flood":
		n, _ := strconv.Atoi(args[0])
		os.Stdout.Write(make([]byte, n))
	case "diagnostics":
		n, _ := strconv.Atoi(args[0])
		_, _ = os.Stderr.WriteString(strings.Repeat("x", n))
		fmt.Print("media output")
	case "units":
		n, _ := strconv.Atoi(args[0])
		os.Stdout.WriteString(strings.Repeat("é", n))
	case "fail":
		return 3
	case "stdin":
		data := make([]byte, 64)
		n, _ := os.Stdin.Read(data)
		os.Stdout.Write(data[:n])
	case "version":
		fmt.Print("first")
	case "parent":
		r := New(Config{Programs: map[Program]string{FFprobe: args[0]}})
		input, _ := os.Open(args[0])
		slot, _ := r.Acquire(context.Background())
		go r.Run(context.Background(), slot, Job{Program: FFprobe, Args: append(Args(helperFlag+"sleep"), InputAt(0)), Inputs: []Input{Source(input)}, Timeout: time.Hour})
		time.Sleep(time.Hour)
	case "grandparent":
		r := New(Config{Programs: map[Program]string{FFprobe: args[0]}})
		input, _ := os.Open(args[0])
		slot, _ := r.Acquire(context.Background())
		jobArgs := Args(helperFlag + "grandchild")
		if len(args) > 1 && args[1] != "" {
			jobArgs = Args(helperFlag+"grandchild", args[1])
		}
		go r.Run(context.Background(), slot, Job{Program: FFprobe, Args: append(jobArgs, InputAt(0)), Inputs: []Input{Source(input)}, Timeout: time.Hour})
		time.Sleep(time.Hour)
	}
	return 0
}

func self(t *testing.T) string {
	t.Helper()
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func testRunner(t *testing.T, slots int) *Runner {
	t.Helper()
	r := New(Config{Slots: slots, Programs: map[Program]string{FFprobe: self(t), FFmpeg: self(t)}, Lookup: func(name string) (string, bool) {
		switch name {
		case "LIBVA_DRIVER_NAME":
			return "iHD", true
		case "SECRET_TOKEN", "FFREPORT":
			return "should-not-pass", true
		}
		return "", false
	}})
	t.Cleanup(r.Close)
	return r
}

func inputFile(t *testing.T) *os.File {
	t.Helper()
	file, err := os.Create(filepath.Join(t.TempDir(), "input.mkv"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { file.Close() })
	return file
}

func probeJob(t *testing.T, mode string, extra ...string) Job {
	return Job{Program: FFprobe, Args: append(Args(append([]string{helperFlag + mode}, extra...)...), InputAt(0)), Inputs: []Input{Source(inputFile(t))}}
}

func run(t *testing.T, r *Runner, ctx context.Context, job Job) (string, error) {
	t.Helper()
	slot, err := r.Acquire(ctx)
	if err != nil {
		return "", err
	}
	defer slot.Release()
	return r.Run(ctx, slot, job)
}

func failure(t *testing.T, err error, status int, message string) {
	t.Helper()
	var known *Failure
	if !errors.As(err, &known) || known.Status != status || known.Message != message {
		t.Fatalf("got %v, want %d %q", err, status, message)
	}
}

func alive(pid int) bool {
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return false
	}
	fields := strings.Fields(string(raw[strings.LastIndexByte(string(raw), ')')+1:]))
	return len(fields) > 0 && fields[0] != "Z"
}

func present(pid int) bool {
	_, err := os.Stat("/proc/" + strconv.Itoa(pid))
	return err == nil
}

func childrenOf(pid int) []int {
	var found []int
	entries, _ := os.ReadDir("/proc")
	for _, entry := range entries {
		id, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		raw, err := os.ReadFile("/proc/" + entry.Name() + "/stat")
		if err != nil {
			continue
		}
		fields := strings.Fields(string(raw[strings.LastIndexByte(string(raw), ')')+1:]))
		if len(fields) > 1 && fields[1] == strconv.Itoa(pid) {
			found = append(found, id)
		}
	}
	return found
}

func TestTheRunnerWritesEveryInputWithItsOwnWhitelist(t *testing.T) {
	r := testRunner(t, 1)
	source, other := inputFile(t), inputFile(t)
	job := Job{Program: FFmpeg, Args: append(append(Args("-ss", "0"), InputAt(0), InputAt(1)), append(Args("-ss", "8"), InputAt(0))...), Inputs: []Input{Source(source), Source(other)}}
	argv, err := r.Preview(job)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"ffmpeg", "-ss", "0", "-format_whitelist", LocalMediaFormats, "-protocol_whitelist", FilePipe, "-i", "/proc/self/fd/3", "-format_whitelist", LocalMediaFormats, "-protocol_whitelist", FilePipe, "-i", "/proc/self/fd/4", "-ss", "8", "-format_whitelist", LocalMediaFormats, "-protocol_whitelist", FilePipe, "-i", "/proc/self/fd/3"}
	if !slices.Equal(argv, want) {
		t.Fatalf("argv %q\nwant %q", argv, want)
	}
	atlas := Job{Program: FFmpeg, Args: append(Args("-f", "rawvideo"), InputAt(0), InputAt(1)), Inputs: []Input{Source(source), Atlas([]byte("rgba"))}}
	argv, err = r.Preview(atlas)
	if err != nil || !slices.Equal(argv[len(argv)-6:], []string{"-format_whitelist", "rawvideo", "-protocol_whitelist", "pipe", "-i", "pipe:0"}) {
		t.Fatalf("the caption atlas input: %q %v", argv, err)
	}
	probe := Job{Program: FFprobe, Args: append(Args("-v", "error", "-of", "json"), InputAt(0)), Inputs: []Input{Source(source)}}
	if argv, err := r.Preview(probe); err != nil || !slices.Equal(argv, []string{"ffprobe", "-format_whitelist", LocalMediaFormats, "-protocol_whitelist", FilePipe, "-v", "error", "-of", "json", "/proc/self/fd/3"}) {
		t.Fatalf("ffprobe argv %q %v", argv, err)
	}
	for _, bad := range []Job{
		{Program: FFmpeg, Args: append(Args("-i", "/etc/passwd"), InputAt(0)), Inputs: []Input{Source(source)}},
		{Program: FFmpeg, Args: append(Args("-protocol_whitelist", "file,http"), InputAt(0)), Inputs: []Input{Source(source)}},
		{Program: FFmpeg, Args: append(Args("-format_whitelist", "lavfi"), InputAt(0)), Inputs: []Input{Source(source)}},
		{Program: FFmpeg, Args: Args("-f", "mpegts", "pipe:1")},
		{Program: FFmpeg, Args: []Arg{InputAt(2)}, Inputs: []Input{Source(source)}},
		{Program: FFmpeg, Args: []Arg{InputAt(0)}, Inputs: []Input{Synthetic("movie=/etc/passwd")}},
		{Program: FFmpeg, Args: []Arg{InputAt(0)}, Inputs: []Input{Atlas(nil)}},
		{Program: FFprobe, Args: append([]Arg{InputAt(0)}, Args("-v", "error")...), Inputs: []Input{Source(source)}},
	} {
		if _, err := r.Preview(bad); !errors.Is(err, ErrArgs) {
			t.Errorf("%+v was rendered: %v", bad.Args, err)
		}
	}
}

func TestTheChildGetsOnlyTheEnvironmentAndDescriptorsItIsGiven(t *testing.T) {
	r := testRunner(t, 1)
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "open.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec("CREATE TABLE t (x)"); err != nil {
		t.Fatal(err)
	}
	unrelated, err := os.Open(self(t))
	if err != nil {
		t.Fatal(err)
	}
	defer unrelated.Close()
	job := probeJob(t, "fds")
	out, err := run(t, r, context.Background(), job)
	if err != nil {
		t.Fatal(err)
	}
	var kept []string
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		fd, target, _ := strings.Cut(line, " ")
		if strings.HasPrefix(target, "anon_inode:") || strings.HasPrefix(target, "/sys/fs/cgroup/") || (strings.HasPrefix(target, "/proc/") && strings.HasSuffix(target, "/fd")) || target == "" {
			continue
		}
		kept = append(kept, fd+" "+target)
	}
	if len(kept) != 4 || kept[0] != "0 /dev/null" || !strings.HasPrefix(kept[1], "1 pipe:[") || kept[2] != "2 /dev/null" || kept[3] != "3 "+job.Inputs[0].file.Name() {
		t.Fatalf("the child holds %q, want only stdin, stdout, stderr and the input", kept)
	}
	env, err := run(t, r, context.Background(), probeJob(t, "env"))
	if err != nil || env != "LIBVA_DRIVER_NAME=iHD" {
		t.Fatalf("environment %q (%v), want only the VAAPI driver choice", env, err)
	}
	cwd, err := run(t, r, context.Background(), probeJob(t, "cwd"))
	if err != nil || cwd != "/" {
		t.Fatalf("working directory %q (%v)", cwd, err)
	}
}

func TestFailuresAnswerNodesMessages(t *testing.T) {
	r := testRunner(t, 2)
	_, err := run(t, r, context.Background(), probeJob(t, "fail"))
	failure(t, err, 503, MessageNotConverted)
	slow := probeJob(t, "sleep")
	slow.Timeout = 200 * time.Millisecond
	_, err = run(t, r, context.Background(), slow)
	failure(t, err, 503, MessageTooSlow)
	_, err = run(t, r, context.Background(), probeJob(t, "flood", "3000000"))
	failure(t, err, 503, MessageOutputTooLarge)
	units := probeJob(t, "units", "1500000")
	if _, err := run(t, r, context.Background(), units); err != nil {
		t.Fatalf("3,000,000 bytes of two-byte characters are 1,500,000 UTF-16 units, under Node's cap: %v", err)
	}
	over := probeJob(t, "units", "2000001")
	_, err = run(t, r, context.Background(), over)
	failure(t, err, 503, MessageOutputTooLarge)
	target, err := os.Create(filepath.Join(t.TempDir(), "part.ts"))
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	overflow := Job{Program: FFmpeg, Args: append(Args(helperFlag+"flood", "100000"), InputAt(0)), Inputs: []Input{Source(inputFile(t))}, Destination: &Destination{File: target, Maximum: 50000}}
	_, err = run(t, r, context.Background(), overflow)
	failure(t, err, 503, MessageSegmentNoRoom)
	full, err := os.OpenFile("/dev/full", os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer full.Close()
	disk := Job{Program: FFmpeg, Args: append(Args(helperFlag+"flood", "100000"), InputAt(0)), Inputs: []Input{Source(inputFile(t))}, Destination: &Destination{File: full, Maximum: 1 << 20}}
	_, err = run(t, r, context.Background(), disk)
	failure(t, err, 503, MessageSegmentNoRoom)
	stdin := Job{Program: FFmpeg, Args: append(Args(helperFlag+"stdin"), InputAt(0)), Inputs: []Input{Atlas([]byte("atlas bytes"))}}
	if out, err := run(t, r, context.Background(), stdin); err != nil || out != "atlas bytes" {
		t.Fatalf("stdin %q %v", out, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(100*time.Millisecond, cancel)
	_, err = run(t, r, ctx, probeJob(t, "sleep"))
	failure(t, err, 499, MessageCancelled)
	both := probeJob(t, "sleep")
	both.Timeout = 50 * time.Millisecond
	ctx, cancel = context.WithCancel(context.Background())
	time.AfterFunc(40*time.Millisecond, cancel)
	_, err = run(t, r, ctx, both)
	var known *Failure
	if !errors.As(err, &known) || (known.Message != MessageCancelled && known.Message != MessageTooSlow) {
		t.Fatalf("a timeout racing an abort: %v", err)
	}
	missing := New(Config{Programs: map[Program]string{FFmpeg: "/nonexistent/ffmpeg", FFprobe: "relative/ffprobe"}})
	defer missing.Close()
	failure(t, missing.Available(FFmpeg), 503, "FFmpeg is required for this playback mode.")
	_, err = run(t, missing, context.Background(), Job{Program: FFprobe, Args: []Arg{InputAt(0)}, Inputs: []Input{Source(inputFile(t))}})
	failure(t, err, 503, "FFprobe is required for this playback mode.")
}

func TestRunnerChecksDiagnosticsAtTheByteLimit(t *testing.T) {
	const limit = 64 * 1024
	runner := testRunner(t, 1)
	for _, size := range []int{limit - 1, limit, limit + 1} {
		t.Run(strconv.Itoa(size), func(t *testing.T) {
			job := probeJob(t, "diagnostics", strconv.Itoa(size))
			checked := false
			job.CheckDiagnostics = func(data []byte) error {
				checked = true
				if string(data) != strings.Repeat("x", size) {
					t.Fatalf("diagnostic handler received %d bytes, want %d", len(data), size)
				}
				return nil
			}
			out, err := run(t, runner, t.Context(), job)
			if size > limit {
				failure(t, err, 503, MessageLogTooLarge)
				if checked || out != "" {
					t.Fatalf("an oversized log reached the checker or published output: checked=%t, out=%q", checked, out)
				}
			} else if err != nil || !checked || out != "media output" {
				t.Fatalf("in-budget log lost the check or media output: checked=%t, out=%q, err=%v", checked, out, err)
			}
		})
	}
}

func TestFailurePrecedenceFollowsNodesAssignments(t *testing.T) {
	timeout, abort, overflow, pipeline := fail(503, MessageTooSlow), fail(499, MessageCancelled), fail(503, MessageOutputTooLarge), fail(503, MessageSegmentNoRoom)
	for _, c := range []struct {
		steps []struct {
			err      error
			override bool
		}
		want error
	}{
		{[]struct {
			err      error
			override bool
		}{{timeout, false}, {abort, true}}, abort},
		{[]struct {
			err      error
			override bool
		}{{overflow, true}, {timeout, false}}, overflow},
		{[]struct {
			err      error
			override bool
		}{{pipeline, false}, {timeout, false}}, pipeline},
		{[]struct {
			err      error
			override bool
		}{{pipeline, false}, {abort, true}}, abort},
	} {
		var f failures
		for _, step := range c.steps {
			f.set(step.err, step.override)
		}
		if f.get() != c.want {
			t.Errorf("%v: %v, want %v", c.steps, f.get(), c.want)
		}
	}
}

func TestASlotRunsOneJobAtATimeAndNothingAfterItsRelease(t *testing.T) {
	r := testRunner(t, 1)
	slot, err := r.Acquire(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := r.Run(context.Background(), slot, probeJob(t, "echo")); err != nil {
			t.Fatalf("sequential jobs on one live slot: %v", err)
		}
	}
	started := make(chan struct{})
	finished := make(chan error, 1)
	go func() {
		close(started)
		_, err := r.Run(context.Background(), slot, probeJob(t, "sleep"))
		finished <- err
	}()
	<-started
	for r.Children() == 0 {
		time.Sleep(time.Millisecond)
	}
	if _, err := r.Run(context.Background(), slot, probeJob(t, "echo")); !errors.Is(err, ErrSlot) {
		t.Fatalf("an overlapping job on one slot: %v", err)
	}
	slot.Release()
	r.mu.Lock()
	active := r.active
	r.mu.Unlock()
	if active != 1 {
		t.Fatalf("the slot was freed while its job still ran: %d active", active)
	}
	r.Close()
	<-finished
	if _, err := r.Run(context.Background(), slot, probeJob(t, "echo")); !errors.Is(err, ErrSlot) {
		t.Fatalf("a job on a released slot: %v", err)
	}
	other := testRunner(t, 1)
	foreign, _ := other.Acquire(context.Background())
	if _, err := r.Run(context.Background(), foreign, probeJob(t, "echo")); !errors.Is(err, ErrSlot) {
		t.Fatalf("a slot of another runner: %v", err)
	}
	foreign.Release()
}

func TestSlotsQueueInOrderUpToNodesLimit(t *testing.T) {
	r := testRunner(t, 2)
	held := []*Slot{}
	for range 2 {
		slot, err := r.Acquire(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, slot)
	}
	var order []int
	var mu sync.Mutex
	var group sync.WaitGroup
	for i := range QueueLimit {
		group.Add(1)
		go func() {
			defer group.Done()
			slot, err := r.Acquire(context.Background())
			if err != nil {
				t.Error(err)
				return
			}
			mu.Lock()
			order = append(order, i)
			mu.Unlock()
			slot.Release()
		}()
		for {
			r.mu.Lock()
			queued := len(r.queue)
			r.mu.Unlock()
			if queued == i+1 {
				break
			}
			time.Sleep(time.Millisecond)
		}
	}
	_, err := r.Acquire(context.Background())
	failure(t, err, 503, MessageQueueFull)
	held[0].Release()
	group.Wait()
	held[1].Release()
	if !slices.IsSorted(order) || len(order) != QueueLimit {
		t.Fatalf("slots were handed out in %v", order)
	}
}

func TestAStalledConsumerCannotHoldTheSlotOrBlockClose(t *testing.T) {
	r := testRunner(t, 1)
	slot, _ := r.Acquire(context.Background())
	stream := make(chan []byte)
	job := probeJob(t, "flood", "50000000")
	job.Stream = stream
	job.Timeout = 300 * time.Millisecond
	began := time.Now()
	done := make(chan error, 1)
	go func() {
		_, err := r.Run(context.Background(), slot, job)
		done <- err
	}()
	<-stream
	select {
	case err := <-done:
		failure(t, err, 503, MessageTooSlow)
	case <-time.After(5 * time.Second):
		t.Fatal("a consumer that stopped reading held the job past its timeout")
	}
	if elapsed := time.Since(began); elapsed > 3*time.Second {
		t.Fatalf("the job took %v", elapsed)
	}
	slot.Release()
	if _, open := <-stream; open {
		for range stream {
		}
	}
	next, err := r.Acquire(context.Background())
	if err != nil {
		t.Fatalf("the slot was not returned: %v", err)
	}
	next.Release()
	closed := make(chan struct{})
	go func() {
		r.Close()
		close(closed)
	}()
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("Close waited on a consumer")
	}
}

func TestADescendantHoldingOutputDoesNotStretchTheJob(t *testing.T) {
	r := testRunner(t, 1)
	began := time.Now()
	out, err := run(t, r, context.Background(), probeJob(t, "orphan-holder"))
	if err != nil {
		t.Fatalf("%v", err)
	}
	if elapsed := time.Since(began); elapsed > 3*time.Second {
		t.Fatalf("a descendant holding stdout stretched the job to %v", elapsed)
	}
	pid, _ := strconv.Atoi(strings.TrimSpace(out))
	for deadline := time.Now().Add(5 * time.Second); pid > 0 && alive(pid); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("descendant %d of an exited job survived the group kill", pid)
		}
	}
}

func TestThePinnedProgramIsTheOneExecutedUntilRestart(t *testing.T) {
	dir := t.TempDir()
	program := filepath.Join(dir, "ffprobe")
	source, err := os.ReadFile(self(t))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(program, source, 0o700); err != nil {
		t.Fatal(err)
	}
	r := New(Config{Programs: map[Program]string{FFprobe: program}})
	defer r.Close()
	if out, err := run(t, r, context.Background(), probeJob(t, "version")); err != nil || out != "first" {
		t.Fatalf("%q %v", out, err)
	}
	if err := os.WriteFile(program+".next", []byte("#!/bin/sh\necho replaced\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(program+".next", program); err != nil {
		t.Fatal(err)
	}
	if out, err := run(t, r, context.Background(), probeJob(t, "version")); err != nil || out != "first" {
		t.Fatalf("a replaced program ran before restart: %q %v", out, err)
	}
	if err := os.Chmod(program, 0o600); err != nil {
		t.Fatal(err)
	}
	if r.Available(FFprobe) != nil {
		t.Fatal("availability changed without a restart")
	}
	if err := os.WriteFile(filepath.Join(dir, "plain"), source, 0o600); err != nil {
		t.Fatal(err)
	}
	unexecutable := New(Config{Programs: map[Program]string{FFprobe: filepath.Join(dir, "plain")}})
	defer unexecutable.Close()
	failure(t, unexecutable.Available(FFprobe), 503, "FFprobe is required for this playback mode.")
}

func TestNoChildOrWorkerOutlivesCancellationTimeoutOrClose(t *testing.T) {
	before := runtime.NumGoroutine()
	r := New(Config{Slots: 4, Programs: map[Program]string{FFprobe: self(t), FFmpeg: self(t)}})
	var group sync.WaitGroup
	for round := 0; round < 75 || r.Started() < 250 && round < 600; round++ {
		for i := range 4 {
			group.Go(func() {
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				mode := []string{"sleep", "grandchild", "echo", "flood"}[(round+i)%4]
				var job Job
				if mode == "flood" {
					job = probeJob(t, mode, "5000000")
				} else {
					job = probeJob(t, mode)
				}
				job.Timeout = time.Second
				time.AfterFunc(time.Duration(5+(round*4+i)%23)*time.Millisecond, cancel)
				_, _ = run(t, r, ctx, job)
			})
		}
		group.Wait()
	}
	if started := r.Started(); started < 250 {
		t.Fatalf("only %d of 2400 jobs started a child", started)
	}
	if n := r.Children(); n != 0 {
		t.Fatalf("%d children are still tracked", n)
	}
	for deadline := time.Now().Add(5 * time.Second); len(childrenOf(os.Getpid())) > 0; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("children of the test process still present (zombies count): %v", childrenOf(os.Getpid()))
		}
	}
	slot, _ := r.Acquire(context.Background())
	done := make(chan error, 1)
	go func() { _, err := r.Run(context.Background(), slot, probeJob(t, "sleep")); done <- err }()
	for r.Children() == 0 {
		time.Sleep(time.Millisecond)
	}
	r.Close()
	if err := <-done; err == nil {
		t.Fatal("a child survived Close")
	}
	if _, err := run(t, r, context.Background(), probeJob(t, "echo")); err == nil {
		t.Fatal("a closed runner started a child")
	}
	for deadline := time.Now().Add(2 * time.Second); runtime.NumGoroutine() > before+2; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%d goroutines after Close, %d before New", runtime.NumGoroutine(), before)
		}
	}
}

func TestAGrandchildDiesWithItsGroupWhenTheJobIsCancelled(t *testing.T) {
	r := testRunner(t, 1)
	slot, _ := r.Acquire(context.Background())
	defer slot.Release()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		job := probeJob(t, "grandchild")
		job.Timeout = time.Hour
		_, _ = r.Run(ctx, slot, job)
		close(done)
	}()
	var grandchild int
	deadline := time.Now().Add(10 * time.Second)
	for grandchild == 0 && time.Now().Before(deadline) {
		for _, c := range childrenOf(os.Getpid()) {
			if grand := childrenOf(c); len(grand) > 0 {
				grandchild = grand[0]
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	if grandchild == 0 {
		t.Fatal("the helper never started its grandchild")
	}
	cancel()
	<-done
	for deadline := time.Now().Add(5 * time.Second); alive(grandchild); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("grandchild %d survived its group's kill", grandchild)
		}
	}
}

func TestADirectChildDiesWhenLanterndIsKilled(t *testing.T) {
	parent := exec.Command(self(t), helperFlag+"parent", self(t))
	if err := parent.Start(); err != nil {
		t.Fatal(err)
	}
	var child int
	deadline := time.Now().Add(10 * time.Second)
	for child == 0 && time.Now().Before(deadline) {
		if found := childrenOf(parent.Process.Pid); len(found) > 0 {
			child = found[0]
		}
		time.Sleep(5 * time.Millisecond)
	}
	if child == 0 {
		parent.Process.Kill()
		t.Fatal("the parent never started its child")
	}
	if err := parent.Process.Signal(syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	_ = parent.Wait()
	for deadline := time.Now().Add(5 * time.Second); present(child) && alive(child); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("child %d survived lanternd being killed", child)
		}
	}
}

func TestADescendantOfAKilledLanterndIsNotGuaranteedToDie(t *testing.T) {
	readyPath := filepath.Join(t.TempDir(), "grandchild.pid")
	parent := exec.Command(self(t), helperFlag+"grandparent", self(t), readyPath)
	if err := parent.Start(); err != nil {
		t.Fatal(err)
	}
	var child, grandchild int
	for deadline := time.Now().Add(10 * time.Second); (child == 0 || grandchild == 0) && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		if raw, err := os.ReadFile(readyPath); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(raw))); err == nil && pid > 0 {
				grandchild = pid
			}
		}
		if found := childrenOf(parent.Process.Pid); len(found) > 0 {
			child = found[0]
		}
	}
	if child == 0 || grandchild == 0 {
		parent.Process.Kill()
		t.Fatal("the job never started its descendant")
	}
	t.Cleanup(func() { syscall.Kill(grandchild, syscall.SIGKILL) })
	if err := parent.Process.Signal(syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	_ = parent.Wait()
	for deadline := time.Now().Add(5 * time.Second); present(child) && alive(child); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("the direct child %d survived lanternd being killed", child)
		}
	}
	time.Sleep(200 * time.Millisecond)
	if !alive(grandchild) {
		t.Fatal("the descendant died with lanternd; the runner now guarantees more than its tests state")
	}
}

func TestSuccessfulChildExitPreservesUnreadStreamBytes(t *testing.T) {
	r := testRunner(t, 1)
	slot, err := r.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer slot.Release()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stream := make(chan []byte)
	job := probeJob(t, "flood", "4096")
	job.Stream = stream
	job.Timeout = 5 * time.Second
	done := make(chan error, 1)
	go func() {
		_, err := r.Run(ctx, slot, job)
		done <- err
	}()

	select {
	case err := <-done:
		t.Fatalf("runner returned %v before delivering any output", err)
	case <-time.After(1500 * time.Millisecond):
	}
	size := 0
	for chunk := range stream {
		size += len(chunk)
	}
	if err := <-done; err != nil || size != 4096 {
		t.Fatalf("read %d of 4096 output bytes, err=%v", size, err)
	}
}

func TestAStreamStillTimesOutIfItsChildExitsBeforeTheConsumerReads(t *testing.T) {
	r := testRunner(t, 1)
	slot, err := r.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer slot.Release()
	stream := make(chan []byte)
	job := probeJob(t, "flood", "4096")
	job.Stream = stream
	job.Timeout = 2 * time.Second
	_, err = r.Run(t.Context(), slot, job)
	failure(t, err, 503, MessageTooSlow)
}

func TestCombinedProbeKeepsNodeArgumentOrderWithAnOpenDescriptor(t *testing.T) {
	source, err := os.Open(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	runner := &Runner{}
	args := append(Args("-v", "error"), LocalProtocol(), LocalFormat())
	args = append(args, Args("-show_streams", "-show_format", "-of", "json")...)
	args = append(args, InputAt(0))
	argv, files, _, err := runner.render(Job{Program: FFprobe, Args: args, Inputs: []Input{Source(source)}})
	expected := []string{"-v", "error", "-protocol_whitelist", FilePipe, "-format_whitelist", LocalMediaFormats,
		"-show_streams", "-show_format", "-of", "json", "/proc/self/fd/3"}
	if err != nil || !slices.Equal(argv, expected) || !slices.Equal(files, []*os.File{source}) {
		t.Fatalf("arguments: %q, descriptors: %v, error: %v", argv, files, err)
	}
}
