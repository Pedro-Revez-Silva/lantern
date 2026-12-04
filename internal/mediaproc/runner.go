package mediaproc

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

type Program string

const (
	FFmpeg  Program = "ffmpeg"
	FFprobe Program = "ffprobe"
)

const (
	LocalMediaFormats  = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mpegts,avi"
	FilePipe           = "file,pipe"
	QueueLimit         = 16
	DefaultSlots       = 2
	readChunk          = 64 * 1024
	drainBound         = 2 * time.Second
	atlasMaximum       = 256 * 1024 * 1024
	EncoderSampleLimit = 4 * 1024 * 1024

	MessageCancelled      = "Playback was cancelled."
	MessageQueueCancelled = "Playback request was cancelled."
	MessageQueueFull      = "The playback encoder queue is full. Retry shortly."
	MessageTooSlow        = "The playback encoder is too slow for this request. Try a lower quality."
	MessageOutputTooLarge = "The media metadata response is too large."
	MessageLogTooLarge    = "The media diagnostics response is too large."
	MessageSegmentNoRoom  = "The generated segment could not fit in the playback cache."
	MessageNotConverted   = "This source could not be converted. Choose Original or try another audio track."
	MessageStopping       = "The server is stopping."
)

var (
	passedEnvironment = []string{"LIBVA_DRIVER_NAME", "LIBVA_DRIVERS_PATH", "LIBVA_MESSAGING_LEVEL"}
	reservedTokens    = map[string]bool{"-i": true, "-format_whitelist": true, "-protocol_whitelist": true, "pipe:0": true}
	ErrSlot           = errors.New("mediaproc: a process runs only inside a live processing slot of its runner, one job at a time")
	ErrArgs           = errors.New("mediaproc: inputs and their whitelists are written by the runner, never by a builder")
	ErrEncoderMissing = errors.New("mediaproc: the configured encoder is missing")
	missingEncoder    = regexp.MustCompile("(?i)unknown encoder|encoder not found|encoder[^\\r\\n]*not found")
)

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

type inputKind int

const (
	sourceInput inputKind = iota
	atlasInput
	syntheticInput
	encoderSampleInput
	providerSampleInput
)

type Input struct {
	kind  inputKind
	file  *os.File
	atlas []byte
	spec  string
}

func Source(file *os.File) Input { return Input{kind: sourceInput, file: file} }

func Atlas(atlas []byte) Input { return Input{kind: atlasInput, atlas: atlas} }

var syntheticSpecs = map[string]bool{"testsrc2=size=320x240:rate=24:duration=1": true}

func Synthetic(spec string) Input { return Input{kind: syntheticInput, spec: spec} }

func EncoderSample(data []byte) Input { return Input{kind: encoderSampleInput, atlas: data} }

type inputPolicy int

const (
	noPolicy inputPolicy = iota
	formatPolicy
	protocolPolicy
	atlasPolicy
)

type Arg struct {
	text    string
	input   int
	isInput bool
	policy  inputPolicy
}

func Args(tokens ...string) []Arg {
	out := make([]Arg, len(tokens))
	for i, token := range tokens {
		out[i] = Arg{text: token}
	}
	return out
}

func InputAt(index int) Arg { return Arg{input: index, isInput: true} }

func LocalFormat() Arg { return Arg{policy: formatPolicy} }

func LocalProtocol() Arg { return Arg{policy: protocolPolicy} }

func AtlasPolicy() Arg { return Arg{policy: atlasPolicy} }

type Destination struct {
	File    *os.File
	Maximum int64
}

type Job struct {
	Program          Program
	Args             []Arg
	Inputs           []Input
	Timeout          time.Duration
	MaxOutput        int
	Destination      *Destination
	Stream           chan<- []byte
	CheckDiagnostics func([]byte) error
	transport        io.ReadCloser
	liveDir          *os.File
	trim             *recordingTrimIO
}

type Config struct {
	Slots     int
	Lookup    func(string) (string, bool)
	Programs  map[Program]string
	Directory string
	Live      bool
}

type pinned struct {
	file *os.File
	path string
}

type Runner struct {
	programs  map[Program]pinned
	missing   map[Program]error
	env       []string
	directory string
	limit     int

	mu       sync.Mutex
	active   int
	queue    []*waiter
	children int
	closed   bool
	stopping chan struct{}
	jobs     sync.WaitGroup

	spawns      chan spawnRequest
	spawnWorker sync.WaitGroup
	started     atomic.Int64
}

type waiter struct {
	ready  chan error
	ctx    context.Context
	handed bool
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
	maxSlots := 4
	if cfg.Live {
		maxSlots = 16
	}
	r := &Runner{programs: map[Program]pinned{}, missing: map[Program]error{}, directory: cfg.Directory, limit: max(1, min(maxSlots, cfg.Slots)), stopping: make(chan struct{}), spawns: make(chan spawnRequest)}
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
		file, err := pinProgram(program, cfg.Programs[program], path)
		if err != nil {
			r.missing[program] = err
			continue
		}
		r.programs[program] = pinned{file: file, path: "/proc/self/fd/" + strconv.Itoa(int(file.Fd()))}
	}
	r.spawnWorker.Go(r.spawner)
	return r
}

func pinProgram(program Program, configured, path string) (*os.File, error) {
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
		file, err := os.OpenFile(candidate, os.O_RDONLY|syscall.O_CLOEXEC, 0)
		if err != nil {
			continue
		}
		var info syscall.Stat_t
		if syscall.Fstat(int(file.Fd()), &info) != nil || info.Mode&syscall.S_IFMT != syscall.S_IFREG || info.Mode&0o002 != 0 ||
			unix.Access("/proc/self/fd/"+strconv.Itoa(int(file.Fd())), unix.X_OK) != nil {
			file.Close()
			continue
		}
		return file, nil
	}
	return nil, missingProgram(program)
}

func (r *Runner) Available(program Program) error { return r.missing[program] }

func (r *Runner) Limit() int { return r.limit }

func (r *Runner) Load() (active, queued int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.active, len(r.queue)
}

func (r *Runner) spawner() {
	runtime.LockOSThread()
	for request := range r.spawns {
		request.result <- request.cmd.Start()
	}
}

type Slot struct {
	runner   *Runner
	mu       sync.Mutex
	running  bool
	released bool
	freed    bool
}

func (s *Slot) Release() {
	s.mu.Lock()
	s.released = true
	free := !s.running && !s.freed
	if free {
		s.freed = true
	}
	s.mu.Unlock()
	if free {
		s.runner.release()
	}
}

func (s *Slot) begin(r *Runner) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.runner != r || s.released || s.running {
		return false
	}
	s.running = true
	return true
}

func (s *Slot) end() {
	s.mu.Lock()
	s.running = false
	free := s.released && !s.freed
	if free {
		s.freed = true
	}
	s.mu.Unlock()
	if free {
		s.runner.release()
	}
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
			slot := &Slot{runner: r}
			slot.Release()
			return nil, fail(499, MessageQueueCancelled)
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

type failures struct {
	mu  sync.Mutex
	err error
}

func (f *failures) set(err error, override bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if override || f.err == nil {
		f.err = err
	}
}

func (f *failures) get() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.err
}

func (r *Runner) render(job Job) ([]string, []*os.File, []byte, error) {
	if job.trim != nil {
		args, files, err := renderRecordingTrim(job)
		return args, files, nil, err
	}
	if job.transport != nil {
		args, files, err := renderLiveTransport(job)
		return args, files, nil, err
	}
	descriptors := map[*os.File]int{}
	var files []*os.File
	var stdin []byte
	path := func(index int) (string, string, string, error) {
		if index < 0 || index >= len(job.Inputs) {
			return "", "", "", ErrArgs
		}
		in := job.Inputs[index]
		switch in.kind {
		case sourceInput:
			if in.file == nil {
				return "", "", "", ErrArgs
			}
			fd, ok := descriptors[in.file]
			if !ok {
				fd = 3 + len(files)
				descriptors[in.file] = fd
				files = append(files, in.file)
			}
			return "/proc/self/fd/" + strconv.Itoa(fd), LocalMediaFormats, FilePipe, nil
		case atlasInput:
			if stdin != nil || len(in.atlas) == 0 || len(in.atlas) > atlasMaximum {
				return "", "", "", ErrArgs
			}
			stdin = in.atlas
			return "pipe:0", "rawvideo", "pipe", nil
		case syntheticInput:
			if !syntheticSpecs[in.spec] {
				return "", "", "", ErrArgs
			}
			return in.spec, "lavfi", "pipe", nil
		case encoderSampleInput:
			if job.Program != FFprobe || stdin != nil || len(in.atlas) == 0 || len(in.atlas) > EncoderSampleLimit {
				return "", "", "", ErrArgs
			}
			stdin = in.atlas
			return "pipe:0", "mpegts", "pipe", nil
		case providerSampleInput:
			if job.Program != FFprobe || stdin != nil || len(in.atlas) == 0 || len(in.atlas) > providerProbeInputLimit {
				return "", "", "", ErrArgs
			}
			stdin = in.atlas
			return "pipe:0", in.spec, "pipe", nil
		}
		return "", "", "", ErrArgs
	}
	var argv []string
	inputs := 0
	for _, arg := range job.Args {
		if !arg.isInput {
			if reservedTokens[arg.text] {
				return nil, nil, nil, ErrArgs
			}
			continue
		}
		inputs++
	}
	if job.Program == FFprobe {
		if len(job.Inputs) == 1 && job.Inputs[0].kind == providerSampleInput {
			if inputs != 1 {
				return nil, nil, nil, ErrArgs
			}
			for _, arg := range job.Args {
				switch {
				case arg.isInput:
					name, _, _, err := path(arg.input)
					if err != nil {
						return nil, nil, nil, err
					}
					argv = append(argv, "-i", name)
				case arg.policy == protocolPolicy:
					argv = append(argv, "-protocol_whitelist", "pipe")
				case arg.policy == noPolicy:
					argv = append(argv, arg.text)
				default:
					return nil, nil, nil, ErrArgs
				}
			}
			return argv, files, stdin, nil
		}
		if len(job.Inputs) == 1 && job.Inputs[0].kind == encoderSampleInput {
			if inputs != 1 {
				return nil, nil, nil, ErrArgs
			}
			for _, arg := range job.Args {
				if arg.isInput {
					name, formats, protocols, err := path(arg.input)
					if err != nil {
						return nil, nil, nil, err
					}
					argv = append(argv, "-format_whitelist", formats, "-protocol_whitelist", protocols, "-i", name)
				} else if arg.policy == noPolicy {
					argv = append(argv, arg.text)
				} else {
					return nil, nil, nil, ErrArgs
				}
			}
			return argv, files, stdin, nil
		}
		if inputs != 1 || len(job.Args) == 0 || !job.Args[len(job.Args)-1].isInput {
			return nil, nil, nil, ErrArgs
		}
		name, formats, protocols, err := path(job.Args[len(job.Args)-1].input)
		if err != nil || formats != LocalMediaFormats {
			return nil, nil, nil, ErrArgs
		}
		wroteFormat := false
		wroteProtocol := false
		for _, arg := range job.Args[:len(job.Args)-1] {
			switch arg.policy {
			case formatPolicy:
				if wroteFormat {
					return nil, nil, nil, ErrArgs
				}
				wroteFormat = true
				argv = append(argv, "-format_whitelist", formats)
			case protocolPolicy:
				if wroteProtocol {
					return nil, nil, nil, ErrArgs
				}
				wroteProtocol = true
				argv = append(argv, "-protocol_whitelist", protocols)
			case noPolicy:
				argv = append(argv, arg.text)
			default:
				return nil, nil, nil, ErrArgs
			}
		}
		if !wroteFormat {
			argv = slices.Insert(argv, 0, "-format_whitelist", formats)
		}
		if !wroteProtocol {
			argv = slices.Insert(argv, 2, "-protocol_whitelist", protocols)
		}
		return append(argv, name), files, stdin, nil
	}
	var formatted inputPolicy
	var protocolWritten bool
	bound := 0
	for _, arg := range job.Args {
		if !arg.isInput {
			switch arg.policy {
			case formatPolicy:
				if bound != 0 || formatted != noPolicy || protocolWritten {
					return nil, nil, nil, ErrArgs
				}
				formatted = formatPolicy
				argv = append(argv, "-format_whitelist", LocalMediaFormats)
			case protocolPolicy:
				if formatted != formatPolicy || protocolWritten {
					return nil, nil, nil, ErrArgs
				}
				protocolWritten = true
				argv = append(argv, "-protocol_whitelist", FilePipe)
			case atlasPolicy:
				if bound == 0 || formatted != noPolicy || protocolWritten {
					return nil, nil, nil, ErrArgs
				}
				formatted, protocolWritten = atlasPolicy, true
				argv = append(argv, "-format_whitelist", "rawvideo", "-protocol_whitelist", "pipe")
			case noPolicy:
				argv = append(argv, arg.text)
			default:
				return nil, nil, nil, ErrArgs
			}
			continue
		}
		name, formats, protocols, err := path(arg.input)
		if err != nil {
			return nil, nil, nil, err
		}
		if formatted == formatPolicy && formats != LocalMediaFormats || formatted == atlasPolicy && formats != "rawvideo" {
			return nil, nil, nil, ErrArgs
		}
		if formats != "" {
			if formatted == noPolicy {
				argv = append(argv, "-format_whitelist", formats)
			}
			if !protocolWritten {
				argv = append(argv, "-protocol_whitelist", protocols)
			}
		}
		formatted, protocolWritten = noPolicy, false
		bound++
		argv = append(argv, "-i", name)
	}
	if inputs == 0 || formatted != noPolicy || protocolWritten {
		return nil, nil, nil, ErrArgs
	}
	return argv, files, stdin, nil
}

func (r *Runner) Run(ctx context.Context, slot *Slot, job Job) (string, error) {
	if job.CheckDiagnostics != nil {
		return r.run(ctx, slot, job, &encoderLog{limit: 64 * 1024})
	}
	return r.run(ctx, slot, job, nil)
}

type encoderLog struct {
	output   bytes.Buffer
	limit    int
	overflow bool
}

func (log *encoderLog) Write(data []byte) (int, error) {
	limit := log.limit
	if limit == 0 {
		limit = 8192
	}
	available := limit - log.output.Len()
	log.overflow = log.overflow || len(data) > available
	_, _ = log.output.Write(data[:min(len(data), available)])
	return len(data), nil
}

func (r *Runner) RunEncoderCheck(ctx context.Context, slot *Slot, job Job) (string, error) {
	return r.run(ctx, slot, job, &encoderLog{})
}

func (r *Runner) run(ctx context.Context, slot *Slot, job Job, diagnostics *encoderLog) (string, error) {
	if job.Stream != nil {
		defer close(job.Stream)
	}
	if slot == nil || !slot.begin(r) {
		return "", ErrSlot
	}
	defer slot.end()
	timeout := job.Timeout
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	maxOutput := job.MaxOutput
	if maxOutput <= 0 {
		maxOutput = 2_000_000
	}
	if ctx.Err() != nil {
		return "", fail(499, MessageCancelled)
	}
	program, ok := r.programs[job.Program]
	if !ok {
		return "", missingProgram(job.Program)
	}
	argv, files, atlas, err := r.render(job)
	if err != nil {
		return "", err
	}
	reader, writer, err := os.Pipe()
	if err != nil {
		return "", err
	}
	var stdinReader, stdinWriter *os.File
	if atlas != nil || job.transport != nil {
		if stdinReader, stdinWriter, err = os.Pipe(); err != nil {
			reader.Close()
			writer.Close()
			return "", err
		}
	}
	cmd := &exec.Cmd{
		Path:        program.path,
		Args:        append([]string{string(job.Program)}, argv...),
		Env:         append([]string{}, r.env...),
		Dir:         r.directory,
		ExtraFiles:  files,
		Stdout:      writer,
		SysProcAttr: &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL},
	}
	if stdinReader != nil {
		cmd.Stdin = stdinReader
	}
	if diagnostics != nil {
		cmd.Stderr = diagnostics
	}
	cleanupPipes := func() {
		writer.Close()
		if stdinReader != nil {
			stdinReader.Close()
		}
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		cleanupPipes()
		reader.Close()
		if stdinWriter != nil {
			stdinWriter.Close()
		}
		return "", fail(499, MessageStopping)
	}
	if ctx.Err() != nil {
		r.mu.Unlock()
		cleanupPipes()
		reader.Close()
		if stdinWriter != nil {
			stdinWriter.Close()
		}
		return "", fail(499, MessageCancelled)
	}
	r.jobs.Add(1)
	result := make(chan error, 1)
	r.spawns <- spawnRequest{cmd: cmd, result: result}
	startErr := <-result
	if startErr != nil {
		r.mu.Unlock()
		r.jobs.Done()
		cleanupPipes()
		reader.Close()
		if stdinWriter != nil {
			stdinWriter.Close()
		}
		return "", missingProgram(job.Program)
	}
	r.children++
	r.started.Add(1)
	r.mu.Unlock()
	defer r.jobs.Done()
	cleanupPipes()
	pid := cmd.Process.Pid
	var failure failures
	stop := make(chan struct{})
	var stopping sync.Once
	halt := func() { stopping.Do(func() { close(stop) }) }
	abort := func(err error, override bool) {
		failure.set(err, override)
		halt()
		reader.Close()
	}
	defer reader.Close()
	var workers sync.WaitGroup
	defer workers.Wait()
	if stdinWriter != nil {
		workers.Go(func() {
			defer stdinWriter.Close()
			if job.transport != nil {
				_, _ = io.Copy(stdinWriter, job.transport)
			} else {
				_, _ = stdinWriter.Write(atlas)
			}
		})
	}
	output := make(chan error, 1)
	var captured []byte
	workers.Go(func() {
		output <- r.consume(reader, job, maxOutput, diagnostics != nil && job.CheckDiagnostics == nil, &captured, &failure, halt, stop)
	})
	exited := make(chan struct{})
	workers.Go(func() {
		var info unix.Siginfo
		for {
			err := unix.Waitid(unix.P_PID, pid, &info, unix.WEXITED|unix.WNOWAIT, nil)
			if err != syscall.EINTR {
				break
			}
		}
		close(exited)
	})
	select {
	case <-exited:
	case <-ctx.Done():
		abort(fail(499, MessageCancelled), true)
	case <-deadline.C:
		abort(fail(503, MessageTooSlow), false)
	case <-r.stopping:
		abort(fail(499, MessageStopping), false)
	case <-stop:
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	<-exited
	if job.transport != nil {
		_ = job.transport.Close()
	}
	if stdinWriter != nil {
		stdinWriter.Close()
	}
	exit := cmd.Wait()
	r.mu.Lock()
	r.children--
	r.mu.Unlock()
	var drainDeadline <-chan time.Time
	if job.Stream == nil {
		drained := time.NewTimer(drainBound)
		defer drained.Stop()
		drainDeadline = drained.C
	}
	select {
	case err := <-output:
		if err != nil {
			failure.set(fail(503, MessageNotConverted), false)
		}
	case <-ctx.Done():
		abort(fail(499, MessageCancelled), true)
	case <-deadline.C:
		abort(fail(503, MessageTooSlow), false)
	case <-r.stopping:
		abort(fail(499, MessageStopping), false)
	case <-drainDeadline:
		abort(fail(503, MessageTooSlow), false)
	}
	reader.Close()
	if err := failure.get(); err != nil {
		return "", err
	}
	if job.CheckDiagnostics != nil {
		if diagnostics.overflow {
			return "", fail(503, MessageLogTooLarge)
		}
		if err := job.CheckDiagnostics(diagnostics.output.Bytes()); err != nil {
			return "", err
		}
	}
	if exit != nil {
		if diagnostics != nil && job.CheckDiagnostics == nil && missingEncoder.Match(diagnostics.output.Bytes()) {
			return "", ErrEncoderMissing
		}
		return "", fail(503, MessageNotConverted)
	}
	return string(captured), nil
}

func (r *Runner) consume(reader *os.File, job Job, maxOutput int, raw bool, captured *[]byte, failure *failures, halt func(), stop <-chan struct{}) error {
	buffer := make([]byte, readChunk)
	var written int64
	units := 0
	var pending []byte
	full := false
	for {
		n, err := reader.Read(buffer)
		if n > 0 {
			chunk := buffer[:n]
			switch {
			case job.Stream != nil:
				copied := append([]byte(nil), chunk...)
				select {
				case job.Stream <- copied:
				case <-stop:
					return nil
				}
			case job.Destination != nil:
				if full {
					break
				}
				written += int64(n)
				if written > job.Destination.Maximum {
					full = true
					failure.set(fail(503, MessageSegmentNoRoom), false)
					halt()
					break
				}
				if _, err := job.Destination.File.Write(chunk); err != nil {
					full = true
					failure.set(fail(503, MessageSegmentNoRoom), false)
					halt()
				}
			default:
				if full {
					break
				}
				*captured = append(*captured, chunk...)
				if raw {
					units += n
				} else {
					pending = append(pending, chunk...)
					for len(pending) > 0 {
						r, size := utf8.DecodeRune(pending)
						if r == utf8.RuneError && size <= 1 && !utf8.FullRune(pending) {
							break
						}
						if r > 0xFFFF {
							units += 2
						} else {
							units++
						}
						pending = pending[size:]
					}
				}
				if units > maxOutput {
					full = true
					failure.set(fail(503, MessageOutputTooLarge), true)
					halt()
				}
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
	}
}

func (r *Runner) Close() {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	r.closed = true
	close(r.stopping)
	queued := r.queue
	r.queue = nil
	r.mu.Unlock()
	for _, w := range queued {
		w.ready <- fail(499, MessageQueueCancelled)
	}
	r.jobs.Wait()
	close(r.spawns)
	r.spawnWorker.Wait()
	for _, p := range r.programs {
		p.file.Close()
	}
}

func (r *Runner) Preview(job Job) ([]string, error) {
	argv, _, _, err := r.render(job)
	if err != nil {
		return nil, err
	}
	return append([]string{string(job.Program)}, argv...), nil
}

func (r *Runner) Started() int64 { return r.started.Load() }

func (r *Runner) Children() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.children
}
