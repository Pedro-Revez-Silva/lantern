package mediaproc

import (
	"bufio"
	"context"
	"errors"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/shutdown"
)

type SubtitleOperation string

const (
	SubtitleCapabilities SubtitleOperation = "capabilities"
	SubtitlePreview      SubtitleOperation = "preview"
	SubtitleRun          SubtitleOperation = "run"
	SubtitleStatus       SubtitleOperation = "status"
	SubtitleCancel       SubtitleOperation = "cancel"
)

type SubtitleStep string

const (
	SubtitleRead    SubtitleStep = "read"
	SubtitlePublish SubtitleStep = "publish"
	SubtitlePaid    SubtitleStep = "paid"
)

type SubtitleOwnerConfig struct {
	Command     string
	Config      string
	Environment []string
}

type SubtitleOwnerCall struct {
	Operation SubtitleOperation
	Request   *jsjson.Object
	Lifetime  *SubtitleLifetime
	Permit    func(SubtitleStep, func() bool) bool
	Timeout   time.Duration
}

type SubtitleOwnerOutcome struct {
	Reply           *jsjson.Object
	Sent            bool
	EffectPermitted bool
	Code            *int
}

type SubtitleOwnerProcess struct {
	config  SubtitleOwnerConfig
	program *os.File
	runner  *Runner
	env     []string
}

const maxSubtitleOwnerLine = 65536
const maxSubtitleOwnerOutput = 1 << 20

var subtitleEnvName = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)

func subtitleOwnerFile(path string, executable bool) bool {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || !filepath.IsAbs(path) || resolved != path {
		return false
	}
	file, err := os.Lstat(path)
	return err == nil && file.Mode().IsRegular() && (!executable || file.Mode().Perm()&0100 != 0)
}

func ValidSubtitleOwnerConfig(config SubtitleOwnerConfig) bool {
	if !subtitleOwnerFile(config.Command, true) || !subtitleOwnerFile(config.Config, false) {
		return false
	}
	for _, name := range config.Environment {
		if !subtitleEnvName.MatchString(name) {
			return false
		}
	}
	return true
}

func NewSubtitleOwnerProcess(config SubtitleOwnerConfig) (*SubtitleOwnerProcess, error) {
	if !ValidSubtitleOwnerConfig(config) {
		return nil, errors.New("invalid subtitle owner configuration")
	}
	command, err := pinProgram("subtitler", config.Command, "")
	if err != nil {
		return nil, err
	}
	environment := jsjson.NewObject()
	environment.Set("LANG", "C.UTF-8")
	environment.Set("LC_ALL", "C.UTF-8")
	if path := os.Getenv("PATH"); path != "" {
		environment.Set("PATH", path)
	}
	for _, name := range config.Environment {
		if value, ok := os.LookupEnv(name); ok {
			environment.Set(name, value)
		}
	}
	env := make([]string, 0, environment.Len())
	for _, name := range environment.Keys() {
		value, _ := environment.Get(name)
		env = append(env, name+"="+value.(string))
	}
	runner := &Runner{stopping: make(chan struct{}), spawns: make(chan spawnRequest)}
	runner.spawnWorker.Go(runner.spawner)
	return &SubtitleOwnerProcess{config: config, program: command, runner: runner, env: env}, nil
}

func (p *SubtitleOwnerProcess) Close() {
	p.runner.Close()
	p.program.Close()
}

func validSubtitleCall(call SubtitleOwnerCall) bool {
	switch call.Operation {
	case SubtitleCapabilities, SubtitleStatus, SubtitleCancel:
		if call.Lifetime != nil {
			return false
		}
	case SubtitleRun, SubtitlePreview:
		if call.Lifetime == nil || call.Lifetime.Verify() != nil {
			return false
		}
	default:
		return false
	}
	if call.Request == nil {
		return false
	}
	op, _ := call.Request.Get("op")
	protocol, _ := call.Request.Get("protocol")
	return op == string(call.Operation) && protocol == float64(1)
}

func (p *SubtitleOwnerProcess) Call(ctx context.Context, call SubtitleOwnerCall) SubtitleOwnerOutcome {
	if !validSubtitleCall(call) || !subtitleOwnerFile(p.config.Config, false) {
		return SubtitleOwnerOutcome{}
	}
	request, err := jsjson.Marshal(call.Request)
	if err != nil || len(request) > maxSubtitleOwnerLine {
		return SubtitleOwnerOutcome{}
	}
	return p.call(ctx, call, request)
}

func (p *SubtitleOwnerProcess) call(ctx context.Context, call SubtitleOwnerCall, request []byte) SubtitleOwnerOutcome {
	var result SubtitleOwnerOutcome
	stdin, input, err := os.Pipe()
	if err != nil {
		return result
	}
	defer input.Close()
	stdout, output, err := os.Pipe()
	if err != nil {
		stdin.Close()
		return result
	}
	defer stdout.Close()
	var fd3 *os.File
	if call.Lifetime != nil {
		fd3 = call.Lifetime.file
	}
	cmd := &exec.Cmd{
		Path: "/proc/self/fd/4",
		Args: []string{p.config.Command, "requests", "-config", p.config.Config, string(call.Operation)},
		Env:  p.env, Stdin: stdin, Stdout: output, ExtraFiles: []*os.File{fd3, p.program},
		SysProcAttr: &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL},
	}
	spawned := p.spawn(ctx, cmd)
	stdin.Close()
	output.Close()
	if !spawned {
		return result
	}
	defer p.runner.jobs.Done()
	defer func() {
		p.runner.mu.Lock()
		p.runner.children--
		p.runner.mu.Unlock()
	}()
	var sent, broken, inputOpen atomic.Bool
	inputOpen.Store(true)
	endInput := func() {
		if inputOpen.Swap(false) {
			input.Close()
		}
	}
	stopping := make(chan struct{})
	kill := func() {
		broken.Store(true)
		endInput()
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = stdout.Close()
	}
	finishedWriting := make(chan struct{})
	var workers sync.WaitGroup
	grace := shutdown.From(ctx)
	workers.Go(func() {
		select {
		case <-ctx.Done():
			endInput()
		case <-p.runner.stopping:
			endInput()
		case <-grace.Done():
			endInput()
		case <-stopping:
		}
	})
	if grace != nil {
		workers.Go(func() {
			select {
			case <-stopping:
				return
			case <-grace.Done():
			}
			timer := time.NewTimer(time.Until(grace.HelperDeadline()))
			defer timer.Stop()
			select {
			case <-stopping:
			case <-timer.C:
				kill()
			}
		})
	}
	workers.Go(func() {
		defer close(finishedWriting)
		request = append(request, '\n')
		if _, err := input.Write(request); err == nil {
			sent.Store(true)
		} else {
			endInput()
		}
		if call.Operation != SubtitleRun {
			endInput()
		}
	})
	var timeout *time.Timer
	var timedOut chan struct{}
	if call.Timeout > 0 && call.Operation != SubtitleRun {
		timedOut = make(chan struct{})
		timeout = time.AfterFunc(call.Timeout, func() {
			defer close(timedOut)
			kill()
		})
	}
	result.Reply, result.EffectPermitted = subtitleReplies(ctx, stdout, input, call, &inputOpen, finishedWriting, endInput)
	endInput()
	waitToReapEffect(cmd.Process.Pid)
	close(stopping)
	if timeout != nil && !timeout.Stop() {
		<-timedOut
	}
	workers.Wait()
	_ = cmd.Wait()
	result.Sent = sent.Load()
	if broken.Load() {
		result.Reply = nil
	}
	if code := cmd.ProcessState.ExitCode(); code >= 0 {
		result.Code = &code
	}
	return result
}

func (p *SubtitleOwnerProcess) spawn(ctx context.Context, cmd *exec.Cmd) bool {
	r := p.runner
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || ctx.Err() != nil {
		return false
	}
	select {
	case <-shutdown.From(ctx).Done():
		return false
	default:
	}
	result := make(chan error, 1)
	r.spawns <- spawnRequest{cmd, result}
	if <-result != nil {
		return false
	}
	r.jobs.Add(1)
	r.children++
	r.started.Add(1)
	return true
}

func subtitleReplies(ctx context.Context, stdout io.Reader, input io.Writer, call SubtitleOwnerCall, inputOpen *atomic.Bool,
	initial <-chan struct{}, endInput func()) (*jsjson.Object, bool) {
	reader := bufio.NewReaderSize(stdout, maxSubtitleOwnerLine+1)
	var reply *jsjson.Object
	effectPermitted, broken := false, false
	used, seq := 0, 0
	for {
		line, err := reader.ReadSlice('\n')
		if len(line) == 0 && errors.Is(err, io.EOF) {
			break
		}
		used += len(line)
		if broken || err != nil || used > maxSubtitleOwnerOutput || len(line) > maxSubtitleOwnerLine+1 {
			broken = true
			endInput()
			if err != nil && err != bufio.ErrBufferFull {
				break
			}
			continue
		}
		data, parseErr := jsjson.Parse(jsstring.Decode(line))
		object, ok := data.(*jsjson.Object)
		if parseErr != nil || !ok || !strictSubtitleJSON(object, 0) || subtitleField(object, "protocol") != float64(1) {
			broken = true
			endInput()
			continue
		}
		if subtitleField(object, "event") == "permit" {
			step, _ := subtitleField(object, "step").(string)
			seq++
			if call.Operation != SubtitleRun || reply != nil || object.Len() != 4 || subtitleField(object, "seq") != float64(seq) ||
				(step != string(SubtitleRead) && step != string(SubtitlePublish) && step != string(SubtitlePaid)) {
				broken = true
				endInput()
				continue
			}
			<-initial
			granted := false
			grant := func() bool {
				if granted || ctx.Err() != nil || !inputOpen.Load() {
					return false
				}
				_, err := io.WriteString(input, `{"protocol":1,"permit":`+strconv.Itoa(seq)+"}\n")
				granted = err == nil
				return granted
			}
			if !permitSubtitleStep(call.Permit, SubtitleStep(step), grant) || !granted {
				endInput()
			}
			effectPermitted = effectPermitted || granted && step != string(SubtitleRead)
			continue
		}
		_, boolean := subtitleField(object, "ok").(bool)
		if reply != nil || subtitleField(object, "op") != string(call.Operation) || !boolean {
			broken = true
		} else {
			reply = object
		}
		endInput()
	}
	if broken {
		reply = nil
	}
	return reply, effectPermitted
}

func permitSubtitleStep(permit func(SubtitleStep, func() bool) bool, step SubtitleStep, grant func() bool) (allowed bool) {
	if permit == nil {
		return false
	}
	defer func() {
		if recover() != nil {
			allowed = false
		}
	}()
	return permit(step, grant)
}

func subtitleField(object *jsjson.Object, key string) any {
	value, _ := object.Get(key)
	return value
}

func strictSubtitleJSON(value any, depth int) bool {
	if depth > 8 {
		return false
	}
	switch node := value.(type) {
	case nil, string, bool:
		return true
	case float64:
		return math.Abs(node) <= 1<<53-1 && math.Trunc(node) == node
	case []any:
		if len(node) > 256 {
			return false
		}
		for _, item := range node {
			if !strictSubtitleJSON(item, depth+1) {
				return false
			}
		}
		return true
	case *jsjson.Object:
		if node.Len() > 64 {
			return false
		}
		for _, key := range node.Keys() {
			if !strictSubtitleJSON(subtitleField(node, key), depth+1) {
				return false
			}
		}
		return true
	default:
		return false
	}
}
