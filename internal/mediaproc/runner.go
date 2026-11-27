package mediaproc

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type Program string

const (
	FFmpeg  Program = "ffmpeg"
	FFprobe Program = "ffprobe"
)

const (
	LocalMediaFormats = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mpegts,avi"
	QueueLimit        = 16
	DefaultSlots      = 2

	MessageCancelled      = "Playback was cancelled."
	MessageQueueCancelled = "Playback request was cancelled."
	MessageQueueFull      = "The playback encoder queue is full. Retry shortly."
	MessageTooSlow        = "The playback encoder is too slow for this request. Try a lower quality."
	MessageOutputTooLarge = "The media metadata response is too large."
	MessageSegmentTooBig  = "The generated segment exceeded its cache allowance."
	MessageSegmentNoRoom  = "The generated segment could not fit in the playback cache."
	MessageNotConverted   = "This source could not be converted. Choose Original or try another audio track."
	MessageStopping       = "The server is stopping."
)

var passedEnvironment = []string{"LIBVA_DRIVER_NAME", "LIBVA_DRIVERS_PATH", "LIBVA_MESSAGING_LEVEL"}

type Failure struct {
	Status  int
	Message string
}

func (f *Failure) Error() string { return f.Message }

func fail(status int, message string) error { return &Failure{status, message} }

func missingProgram(program Program) error {
	name := "FFmpeg"
	if program == FFprobe {
		name = "FFprobe"
	}
	return fail(503, name+" is required for this playback mode.")
}

type Config struct {
	Slots     int
	Lookup    func(string) (string, bool)
	Programs  map[Program]string
	Directory string
}

type Runner struct {
	programs  map[Program]string
	missing   map[Program]error
	env       []string
	directory string
	limit     int

	mu       sync.Mutex
	active   int
	queue    []*waiter
	children map[*child]bool
	closed   bool

	spawns  chan spawnRequest
	started atomic.Int64
}

type waiter struct {
	ready  chan error
	ctx    context.Context
	handed bool
}

type child struct {
	cmd  *exec.Cmd
	done chan struct{}
}

type spawnRequest struct {
	cmd    *exec.Cmd
	result chan error
}

func New(cfg Config) *Runner {
	lookup := cfg.Lookup
	if lookup == nil {
		lookup = os.LookupEnv
	}
	r := &Runner{programs: map[Program]string{}, missing: map[Program]error{}, directory: cfg.Directory, limit: max(1, min(4, cfg.Slots)), children: map[*child]bool{}, spawns: make(chan spawnRequest)}
	if cfg.Slots == 0 {
		r.limit = DefaultSlots
	}
	if r.directory == "" {
		r.directory = "/"
	}
	for _, name := range passedEnvironment {
		if value, ok := lookup(name); ok {
			r.env = append(r.env, name+"="+value)
		}
	}
	path, _ := lookup("PATH")
	for _, program := range []Program{FFmpeg, FFprobe} {
		resolved, err := resolveProgram(program, cfg.Programs[program], path)
		if err != nil {
			r.missing[program] = err
			continue
		}
		r.programs[program] = resolved
	}
	go r.spawner()
	return r
}

func resolveProgram(program Program, configured, path string) (string, error) {
	candidates := []string{configured}
	if configured == "" {
		candidates = nil
		for _, dir := range filepath.SplitList(path) {
			if filepath.IsAbs(dir) {
				candidates = append(candidates, filepath.Join(dir, string(program)))
			}
		}
	}
	for _, candidate := range candidates {
		if !filepath.IsAbs(candidate) {
			continue
		}
		real, err := filepath.EvalSymlinks(candidate)
		if err != nil {
			continue
		}
		var info syscall.Stat_t
		if syscall.Stat(real, &info) != nil || info.Mode&syscall.S_IFMT != syscall.S_IFREG || info.Mode&0o111 == 0 || info.Mode&0o002 != 0 {
			continue
		}
		return real, nil
	}
	return "", missingProgram(program)
}

func (r *Runner) Program(program Program) (string, error) {
	if err := r.missing[program]; err != nil {
		return "", err
	}
	return r.programs[program], nil
}

func (r *Runner) Limit() int { return r.limit }

func (r *Runner) spawner() {
	runtime.LockOSThread()
	for request := range r.spawns {
		request.result <- request.cmd.Start()
	}
}

type Slot struct {
	runner *Runner
	once   sync.Once
}

func (s *Slot) Release() {
	s.once.Do(s.runner.release)
}

func (r *Runner) Acquire(ctx context.Context) (*Slot, error) {
	r.mu.Lock()
	if ctx.Err() != nil || r.closed {
		r.mu.Unlock()
		return nil, fail(499, MessageQueueCancelled)
	}
	if r.active < r.limit {
		r.active++
		r.mu.Unlock()
		return &Slot{runner: r}, nil
	}
	if len(r.queue) >= QueueLimit {
		r.mu.Unlock()
		return nil, fail(503, MessageQueueFull)
	}
	w := &waiter{ready: make(chan error, 1), ctx: ctx}
	r.queue = append(r.queue, w)
	r.mu.Unlock()
	select {
	case err := <-w.ready:
		if err != nil {
			return nil, err
		}
		return &Slot{runner: r}, nil
	case <-ctx.Done():
		r.mu.Lock()
		if w.handed {
			r.mu.Unlock()
			return &Slot{runner: r}, nil
		}
		for i, queued := range r.queue {
			if queued == w {
				r.queue = append(r.queue[:i], r.queue[i+1:]...)
				break
			}
		}
		r.mu.Unlock()
		return nil, fail(499, MessageQueueCancelled)
	}
}

func (r *Runner) release() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.active--
	for len(r.queue) > 0 {
		next := r.queue[0]
		r.queue = r.queue[1:]
		if next.ctx.Err() != nil {
			next.ready <- fail(499, MessageQueueCancelled)
			continue
		}
		r.active++
		next.handed = true
		next.ready <- nil
		break
	}
}

type Destination struct {
	File    *os.File
	Maximum int64
}

type Job struct {
	Program     Program
	Args        []string
	Whitelisted bool
	Stream      io.Writer
	Inputs      []*os.File
	Stdin       []byte
	Timeout     time.Duration
	MaxOutput   int
	Destination *Destination
}

type cappedBuffer struct {
	data     bytes.Buffer
	limit    int
	overflow func()
	over     bool
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	if b.over {
		return len(p), nil
	}
	b.data.Write(p)
	if b.data.Len() > b.limit {
		b.over = true
		b.overflow()
	}
	return len(p), nil
}

type cappedFile struct {
	file    *os.File
	maximum int64
	written int64
	failure func(error)
}

func (f *cappedFile) Write(p []byte) (int, error) {
	f.written += int64(len(p))
	if f.written > f.maximum {
		f.failure(fail(503, MessageSegmentTooBig))
		return 0, io.ErrShortWrite
	}
	n, err := f.file.Write(p)
	if err != nil {
		f.failure(fail(503, MessageSegmentNoRoom))
	}
	return n, err
}

type failingWriter struct {
	writer  io.Writer
	failure func(error)
}

func (w *failingWriter) Write(p []byte) (int, error) {
	n, err := w.writer.Write(p)
	if err != nil {
		w.failure(err)
	}
	return n, err
}

func whitelistedBeforeInput(args []string) bool {
	allowed := false
	for i, arg := range args {
		if arg == "-format_whitelist" && i+1 < len(args) && args[i+1] == LocalMediaFormats {
			allowed = true
		}
		if arg == "-i" && !allowed {
			return false
		}
	}
	return allowed
}

func (r *Runner) Run(ctx context.Context, slot *Slot, job Job) (string, error) {
	if slot == nil || slot.runner != r {
		return "", errors.New("mediaproc: a process runs only inside a processing slot of its runner")
	}
	if ctx.Err() != nil {
		return "", fail(499, MessageCancelled)
	}
	path, err := r.Program(job.Program)
	if err != nil {
		return "", err
	}
	timeout := job.Timeout
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	maxOutput := job.MaxOutput
	if maxOutput <= 0 {
		maxOutput = 2_000_000
	}
	argv := append([]string{string(job.Program), "-format_whitelist", LocalMediaFormats}, job.Args...)
	if job.Whitelisted {
		if !whitelistedBeforeInput(job.Args) {
			return "", errors.New("mediaproc: the arguments name an input before the local format whitelist")
		}
		argv = append([]string{string(job.Program)}, job.Args...)
	}
	cmd := &exec.Cmd{
		Path:        path,
		Args:        argv,
		Env:         append([]string{}, r.env...),
		Dir:         r.directory,
		ExtraFiles:  job.Inputs,
		SysProcAttr: &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL},
	}
	var failure error
	var failed sync.Once
	var group atomic.Int64
	kill := func() {
		if pid := group.Load(); pid > 0 {
			_ = syscall.Kill(-int(pid), syscall.SIGKILL)
		}
	}
	setFailure := func(err error) {
		failed.Do(func() { failure = err })
		kill()
	}
	output := &cappedBuffer{limit: maxOutput, overflow: func() { setFailure(fail(503, MessageOutputTooLarge)) }}
	switch {
	case job.Stream != nil:
		cmd.Stdout = &failingWriter{writer: job.Stream, failure: setFailure}
	case job.Destination != nil:
		cmd.Stdout = &cappedFile{file: job.Destination.File, maximum: job.Destination.Maximum, failure: setFailure}
	default:
		cmd.Stdout = output
	}
	if job.Stdin != nil {
		cmd.Stdin = bytes.NewReader(job.Stdin)
	}
	running := &child{cmd: cmd, done: make(chan struct{})}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return "", fail(499, MessageStopping)
	}
	result := make(chan error, 1)
	r.spawns <- spawnRequest{cmd: cmd, result: result}
	if err := <-result; err != nil {
		r.mu.Unlock()
		return "", missingProgram(job.Program)
	}
	r.children[running] = true
	r.started.Add(1)
	r.mu.Unlock()
	group.Store(int64(cmd.Process.Pid))
	waited := make(chan error, 1)
	go func() {
		waited <- cmd.Wait()
		close(running.done)
		r.mu.Lock()
		delete(r.children, running)
		r.mu.Unlock()
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	var exit error
	select {
	case exit = <-waited:
	case <-ctx.Done():
		setFailure(fail(499, MessageCancelled))
		exit = <-waited
	case <-timer.C:
		setFailure(fail(503, MessageTooSlow))
		exit = <-waited
	}
	kill()
	if failure != nil {
		return "", failure
	}
	if exit != nil {
		return "", fail(503, MessageNotConverted)
	}
	return output.data.String(), nil
}

func (r *Runner) Close() {
	r.mu.Lock()
	r.closed = true
	queued := r.queue
	r.queue = nil
	var running []*child
	for c := range r.children {
		running = append(running, c)
	}
	r.mu.Unlock()
	for _, w := range queued {
		w.ready <- fail(499, MessageQueueCancelled)
	}
	for _, c := range running {
		_ = syscall.Kill(-c.cmd.Process.Pid, syscall.SIGKILL)
	}
	for _, c := range running {
		<-c.done
	}
}

func (r *Runner) Started() int64 { return r.started.Load() }

func (r *Runner) Children() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.children)
}
