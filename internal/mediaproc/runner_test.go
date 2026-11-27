package mediaproc

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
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
		time.Sleep(time.Minute)
	case "grandchild":
		path, _ := os.Executable()
		cmd := exec.Command(path, helperFlag+"sleep")
		_ = cmd.Start()
		fmt.Println(cmd.Process.Pid)
		os.Stdout.Sync()
		time.Sleep(time.Minute)
	case "flood":
		n, _ := strconv.Atoi(args[0])
		os.Stdout.Write(make([]byte, n))
	case "fail":
		return 3
	case "stdin":
		data := make([]byte, 64)
		n, _ := os.Stdin.Read(data)
		os.Stdout.Write(data[:n])
	case "parent":
		r := New(Config{Programs: map[Program]string{FFprobe: args[0]}})
		slot, _ := r.Acquire(context.Background())
		go r.Run(context.Background(), slot, Job{Program: FFprobe, Args: []string{helperFlag + "sleep"}, Timeout: time.Hour})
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

func TestTheArgvIsPassedAsIsBehindTheFormatWhitelist(t *testing.T) {
	r := testRunner(t, 1)
	out, err := run(t, r, context.Background(), Job{Program: FFprobe, Args: []string{helperFlag + "echo", "a b", "$(touch /x)", "-i", "file:/proc/self/fd/3"}})
	if err != nil {
		t.Fatal(err)
	}
	if want := "-format_whitelist\n" + LocalMediaFormats + "\n" + helperFlag + "echo\na b\n$(touch /x)\n-i\nfile:/proc/self/fd/3"; out != want {
		t.Fatalf("argv %q, want %q", out, want)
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
	input, err := os.Create(filepath.Join(t.TempDir(), "input.mkv"))
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	lister := filepath.Join(t.TempDir(), "ffprobe")
	if err := os.WriteFile(lister, []byte("#!/bin/sh\nexec /bin/ls -l /proc/self/fd\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	listing := New(Config{Programs: map[Program]string{FFprobe: lister}})
	defer listing.Close()
	listed, err := run(t, listing, context.Background(), Job{Program: FFprobe, Inputs: []*os.File{input}})
	if err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	for _, line := range strings.Split(listed, "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 11 && fields[len(fields)-2] == "->" {
			fmt.Fprintf(&out, "%s %s\n", fields[len(fields)-3], fields[len(fields)-1])
		}
	}
	var kept []string
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		fd, target, _ := strings.Cut(line, " ")
		if strings.HasPrefix(target, "anon_inode:") || strings.HasSuffix(target, "/fd") && strings.HasPrefix(target, "/proc/") {
			continue
		}
		kept = append(kept, fd+" "+strings.TrimPrefix(target, "pipe:"))
	}
	if len(kept) != 4 || kept[0] != "0 /dev/null" || !strings.HasPrefix(kept[1], "1 [") || kept[2] != "2 /dev/null" || kept[3] != "3 "+input.Name() {
		t.Fatalf("the child holds %q, want only stdin, stdout, stderr and the input", kept)
	}
	env, err := run(t, r, context.Background(), Job{Program: FFprobe, Args: []string{helperFlag + "env"}})
	if err != nil || env != "LIBVA_DRIVER_NAME=iHD" {
		t.Fatalf("environment %q (%v), want only the VAAPI driver choice", env, err)
	}
	cwd, err := run(t, r, context.Background(), Job{Program: FFprobe, Args: []string{helperFlag + "cwd"}})
	if err != nil || cwd != "/" {
		t.Fatalf("working directory %q (%v)", cwd, err)
	}
}

func TestFailuresAnswerNodesMessages(t *testing.T) {
	r := testRunner(t, 2)
	_, err := run(t, r, context.Background(), Job{Program: FFprobe, Args: []string{helperFlag + "fail"}})
	failure(t, err, 503, MessageNotConverted)
	_, err = run(t, r, context.Background(), Job{Program: FFprobe, Args: []string{helperFlag + "sleep"}, Timeout: 200 * time.Millisecond})
	failure(t, err, 503, MessageTooSlow)
	_, err = run(t, r, context.Background(), Job{Program: FFprobe, Args: []string{helperFlag + "flood", "3000000"}})
	failure(t, err, 503, MessageOutputTooLarge)
	target, err := os.Create(filepath.Join(t.TempDir(), "part.ts"))
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	_, err = run(t, r, context.Background(), Job{Program: FFmpeg, Args: []string{helperFlag + "flood", "100000"}, Destination: &Destination{File: target, Maximum: 50000}})
	failure(t, err, 503, MessageSegmentTooBig)
	full, err := os.OpenFile("/dev/full", os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer full.Close()
	_, err = run(t, r, context.Background(), Job{Program: FFmpeg, Args: []string{helperFlag + "flood", "100000"}, Destination: &Destination{File: full, Maximum: 1 << 20}})
	failure(t, err, 503, MessageSegmentNoRoom)
	if out, err := run(t, r, context.Background(), Job{Program: FFmpeg, Args: []string{helperFlag + "stdin"}, Stdin: []byte("atlas bytes")}); err != nil || out != "atlas bytes" {
		t.Fatalf("stdin %q %v", out, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(100*time.Millisecond, cancel)
	_, err = run(t, r, ctx, Job{Program: FFprobe, Args: []string{helperFlag + "sleep"}})
	failure(t, err, 499, MessageCancelled)
	missing := New(Config{Programs: map[Program]string{FFmpeg: "/nonexistent/ffmpeg", FFprobe: "relative/ffprobe"}})
	defer missing.Close()
	_, err = run(t, missing, context.Background(), Job{Program: FFmpeg})
	failure(t, err, 503, "FFmpeg is required for this playback mode.")
	_, err = run(t, missing, context.Background(), Job{Program: FFprobe})
	failure(t, err, 503, "FFprobe is required for this playback mode.")
	if _, err := r.Run(context.Background(), nil, Job{Program: FFprobe}); err == nil {
		t.Fatal("a process ran without a slot")
	}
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
	r.mu.Lock()
	active := r.active
	r.mu.Unlock()
	if active != 0 {
		t.Fatalf("%d slots still counted active", active)
	}
}

func TestNoChildOutlivesCancellationTimeoutOrClose(t *testing.T) {
	r := testRunner(t, 4)
	var group sync.WaitGroup
	for round := range 75 {
		for i := range 4 {
			group.Go(func() {
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				mode := []string{"sleep", "grandchild", "echo", "flood"}[(round+i)%4]
				args := []string{helperFlag + mode}
				if mode == "flood" {
					args = append(args, "5000000")
				}
				time.AfterFunc(time.Duration(5+(round*4+i)%23)*time.Millisecond, cancel)
				_, _ = run(t, r, ctx, Job{Program: FFprobe, Args: args, Timeout: time.Second})
			})
		}
		group.Wait()
	}
	if started := r.Started(); started < 250 {
		t.Fatalf("only %d of 300 jobs started a child", started)
	}
	group.Wait()
	if n := r.Children(); n != 0 {
		t.Fatalf("%d children are still tracked", n)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		var living []int
		for _, pid := range childrenOf(os.Getpid()) {
			if alive(pid) {
				living = append(living, pid)
			}
		}
		if len(living) == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("children of the test process still alive: %v", living)
		}
		time.Sleep(20 * time.Millisecond)
	}
	slot, _ := r.Acquire(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := r.Run(context.Background(), slot, Job{Program: FFprobe, Args: []string{helperFlag + "sleep"}, Timeout: time.Hour})
		done <- err
	}()
	for r.Children() == 0 {
		time.Sleep(time.Millisecond)
	}
	r.Close()
	if err := <-done; err == nil {
		t.Fatal("a child survived Close")
	}
	if n := r.Children(); n != 0 {
		t.Fatalf("%d children after Close", n)
	}
	if _, err := run(t, r, context.Background(), Job{Program: FFprobe, Args: []string{helperFlag + "echo"}}); err == nil {
		t.Fatal("a closed runner started a child")
	}
}

func TestAGrandchildDiesWithItsGroupWhenTheJobIsCancelled(t *testing.T) {
	r := testRunner(t, 1)
	slot, _ := r.Acquire(context.Background())
	defer slot.Release()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		_, _ = r.Run(ctx, slot, Job{Program: FFprobe, Args: []string{helperFlag + "grandchild"}, Timeout: time.Hour})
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

func TestChildrenDieWhenLanterndIsKilled(t *testing.T) {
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
	for deadline := time.Now().Add(5 * time.Second); alive(child); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("child %d survived lanternd being killed", child)
		}
	}
}
