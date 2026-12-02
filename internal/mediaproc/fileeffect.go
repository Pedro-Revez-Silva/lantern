package mediaproc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"lantern/internal/shutdown"
)

type FileEffect string

const (
	MoveFile  FileEffect = "move"
	PurgeFile FileEffect = "purge"
)

type FileEffectJob struct {
	Helper    string
	Action    FileEffect
	Arguments []string
	Lifetime  *os.File
	Authorize func(context.Context) error
	Timeout   time.Duration
}

type FileEffectReport struct {
	Outcome   string `json:"outcome"`
	Reason    string `json:"reason"`
	Attempted bool   `json:"attempted"`
}

var (
	ErrEffectNotStarted  = errors.New("The media effect was refused before it started.")
	ErrEffectUnconfirmed = errors.New("The media effect could not be confirmed.")
	errEffectProtocol    = errors.New("invalid media effect protocol")
)

func (r *Runner) RunFileEffect(ctx context.Context, job FileEffectJob) (FileEffectReport, error) {
	out := FileEffectReport{}
	if job.Lifetime == nil || job.Authorize == nil || !filepath.IsAbs(job.Helper) ||
		(job.Action != MoveFile && job.Action != PurgeFile) {
		return out, ErrEffectNotStarted
	}
	const protocolOutputMax = 4096
	timeout := job.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	slot, err := r.Acquire(ctx)
	if err != nil {
		return out, errors.Join(ErrEffectNotStarted, err)
	}
	defer slot.Release()
	if !slot.begin(r) {
		return out, ErrEffectNotStarted
	}
	defer slot.end()
	expires := time.Now().Add(timeout)
	deadline, cancel := context.WithDeadline(ctx, expires)
	defer cancel()
	if err := job.Authorize(deadline); err != nil {
		return out, errors.Join(ErrEffectNotStarted, err)
	}
	helper, err := openFileEffectHelper(job.Helper)
	if err != nil {
		return out, errors.Join(ErrEffectNotStarted, err)
	}
	defer helper.Close()

	input, permission, err := os.Pipe()
	if err != nil {
		return out, errors.Join(ErrEffectNotStarted, err)
	}
	defer input.Close()
	defer permission.Close()
	output, report, err := os.Pipe()
	if err != nil {
		return out, errors.Join(ErrEffectNotStarted, err)
	}
	defer output.Close()
	defer report.Close()
	argv := append([]string{"lantern-media-fs", string(job.Action) + "-v1"}, job.Arguments...)
	cmd := &exec.Cmd{
		Path: "/proc/self/fd/" + strconv.FormatUint(uint64(helper.Fd()), 10),
		Args: argv, Env: []string{"LANG=C", "LC_ALL=C"}, Dir: "/",
		Stdin: input, Stdout: report, ExtraFiles: []*os.File{job.Lifetime},
		SysProcAttr: &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL},
	}
	if err := r.startFileEffect(deadline, cmd); err != nil {
		return out, errors.Join(ErrEffectNotStarted, err)
	}
	defer r.jobs.Done()
	_ = input.Close()
	_ = report.Close()
	pid := cmd.Process.Pid
	finished := make(chan struct{})
	authorized := make(chan struct{})
	var watcher sync.WaitGroup
	watcher.Go(func() {
		r.stopFileEffect(ctx, cancel, expires, pid, output, authorized, finished)
	})
	var sent bool
	out, err = fileEffectExchange(deadline, job, bufio.NewReader(io.LimitReader(output, protocolOutputMax+1)), func() error {
		if err := r.permitFileEffect(deadline, authorized); err != nil {
			return err
		}
		sent = true
		_, err := permission.WriteString("go\n")
		return errors.Join(err, permission.Close())
	})
	if err != nil {
		_ = syscall.Kill(-pid, syscall.SIGKILL)
	}
	_ = permission.Close()
	waitToReapEffect(pid)
	close(finished)
	watcher.Wait()
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	exitErr := cmd.Wait()
	r.mu.Lock()
	r.children--
	r.mu.Unlock()
	if err != nil || exitErr != nil {
		if sent {
			return FileEffectReport{}, errors.Join(ErrEffectUnconfirmed, err, exitErr)
		}
		return FileEffectReport{}, errors.Join(ErrEffectNotStarted, err, exitErr)
	}
	return out, nil
}

func openFileEffectHelper(path string) (*os.File, error) {
	canonical, err := filepath.EvalSymlinks(path)
	if err != nil || canonical != path {
		return nil, ErrEffectNotStarted
	}
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	var held, named unix.Stat_t
	if unix.Fstat(fd, &held) != nil || unix.Lstat(path, &named) != nil || held.Mode&unix.S_IFMT != unix.S_IFREG ||
		held.Mode&unix.S_IXUSR == 0 || held.Dev != named.Dev || held.Ino != named.Ino {
		_ = unix.Close(fd)
		return nil, ErrEffectNotStarted
	}
	if fd == 3 {
		relocated, err := unix.FcntlInt(uintptr(fd), unix.F_DUPFD_CLOEXEC, 4)
		_ = unix.Close(fd)
		if err != nil {
			return nil, err
		}
		fd = relocated
	}
	return os.NewFile(uintptr(fd), path), nil
}

func (r *Runner) startFileEffect(ctx context.Context, cmd *exec.Cmd) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return fail(499, MessageStopping)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	result := make(chan error, 1)
	r.spawns <- spawnRequest{cmd: cmd, result: result}
	if err := <-result; err != nil {
		return err
	}
	r.jobs.Add(1)
	r.children++
	r.started.Add(1)
	return nil
}

func waitToReapEffect(pid int) {
	var info unix.Siginfo
	for {
		err := unix.Waitid(unix.P_PID, pid, &info, unix.WEXITED|unix.WNOWAIT, nil)
		if !errors.Is(err, syscall.EINTR) {
			return
		}
	}
}

func (r *Runner) permitFileEffect(ctx context.Context, authorized chan<- struct{}) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return fail(499, MessageStopping)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case <-shutdown.From(ctx).Done():
		return fail(499, MessageStopping)
	default:
	}
	close(authorized)
	return nil
}

func (r *Runner) stopFileEffect(ctx context.Context, cancel context.CancelFunc, expires time.Time, pid int, output *os.File, authorized, finished <-chan struct{}) {
	grace := shutdown.From(ctx)
	shuttingDown := grace.Done()
	timer := time.NewTimer(time.Until(expires))
	defer timer.Stop()
	timedOut := false
	select {
	case <-finished:
		return
	case <-timer.C:
		timedOut = true
	case <-shuttingDown:
	case <-r.stopping:
	case <-ctx.Done():
	}
	if !timedOut && r.waitForPermittedFileEffect(grace, timer.C, authorized, finished) {
		return
	}
	cancel()
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	_ = output.Close()
}

func (r *Runner) waitForPermittedFileEffect(grace *shutdown.Grace, timeout <-chan time.Time, authorized, finished <-chan struct{}) bool {
	r.mu.Lock()
	var permitted bool
	select {
	case <-authorized:
		permitted = true
	default:
	}
	r.mu.Unlock()
	if !permitted {
		return false
	}
	select {
	case <-finished:
		return true
	case <-timeout:
		return false
	case <-grace.Done():
	}
	cutoff := time.NewTimer(time.Until(grace.HelperDeadline()))
	defer cutoff.Stop()
	select {
	case <-finished:
		return true
	case <-timeout:
	case <-cutoff.C:
	}
	return false
}

func fileEffectExchange(ctx context.Context, job FileEffectJob, reader *bufio.Reader, permit func() error) (FileEffectReport, error) {
	contract := "lantern.media-" + string(job.Action)
	success := "moved"
	if job.Action == PurgeFile {
		success = "purged"
	}
	ready, done := false, false
	var result FileEffectReport
	total := 0
	for {
		line, err := reader.ReadBytes('\n')
		if err == io.EOF && len(line) == 0 && done {
			return result, nil
		}
		total += len(line)
		if err != nil || total > 4096 || done || bytes.IndexFunc(line, func(r rune) bool { return r > 127 }) >= 0 {
			return FileEffectReport{}, errEffectProtocol
		}
		var fields map[string]json.RawMessage
		var header struct {
			Contract string `json:"contract"`
			Version  int    `json:"version"`
			Stage    string `json:"stage"`
		}
		if json.Unmarshal(line, &fields) != nil || json.Unmarshal(line, &header) != nil || header.Contract != contract || header.Version != 1 {
			return FileEffectReport{}, errEffectProtocol
		}
		switch {
		case header.Stage == "ready" && len(fields) == 3 && !ready:
			if err := job.Authorize(ctx); err != nil {
				return FileEffectReport{}, err
			}
			if err := ctx.Err(); err != nil {
				return FileEffectReport{}, err
			}
			if err := permit(); err != nil {
				return FileEffectReport{}, err
			}
			ready = true
		case header.Stage == "done" && len(fields) == 6:
			if json.Unmarshal(line, &result) != nil || !validFileEffectReport(fields, result, job.Action, success, ready) {
				return FileEffectReport{}, errEffectProtocol
			}
			done = true
		default:
			return FileEffectReport{}, errEffectProtocol
		}
	}
}

func validFileEffectReport(fields map[string]json.RawMessage, result FileEffectReport, action FileEffect, success string, ready bool) bool {
	reasons := []string{"complete", "invalid-plan", "unsupported", "occupied", "cross-device-or-mount",
		"io", "source-changed", "cancelled", "sync-failed", "unsafe-storage", "link-count", "hold-retained"}
	attempted := fields["attempted"]
	if (!bytes.Equal(attempted, []byte("true")) && !bytes.Equal(attempted, []byte("false"))) ||
		!slices.Contains(reasons, result.Reason) || (result.Outcome == success) != (result.Reason == "complete") ||
		(result.Outcome == "refused") == result.Attempted || result.Attempted && !ready {
		return false
	}
	return result.Outcome == success || result.Outcome == "refused" || result.Outcome == "uncertain" ||
		(action == PurgeFile && result.Outcome == "held")
}
