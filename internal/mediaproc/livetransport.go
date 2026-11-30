package mediaproc

import (
	"context"
	"io"
	"os"
	"time"
)

func liveTransportProbe(data []byte) Job {
	args := Args("-v", "error", "-max_alloc", "67108864")
	args = append(args, LocalProtocol())
	args = append(args, Args("-f", "mpegts", "-probesize", "1048576", "-analyzeduration", "1000000", "-show_streams",
		"-show_programs", "-show_data", "-of", "json")...)
	args = append(args, InputAt(0))
	return Job{
		Program: FFprobe, Args: args, Inputs: []Input{{kind: providerSampleInput, atlas: data, spec: "mpegts"}},
		Timeout: 5 * time.Second, MaxOutput: 262144,
	}
}

func (r *Runner) ProbeLiveTransport(ctx context.Context, data []byte) (string, error) {
	slot, err := r.Acquire(ctx)
	if err != nil {
		return "", err
	}
	defer slot.Release()
	return r.Run(ctx, slot, liveTransportProbe(data))
}

func LiveTransport(input io.ReadCloser, directory *os.File, before, inputOptions, after []string) Job {
	args := Args(before...)
	args = append(args, LocalProtocol())
	args = append(args, Args(inputOptions...)...)
	args = append(args, InputAt(0))
	args = append(args, Args(after...)...)
	return Job{Program: FFmpeg, Args: args, transport: input, liveDir: directory, Timeout: 365 * 24 * time.Hour}
}

func renderLiveTransport(job Job) ([]string, []*os.File, error) {
	if job.Program != FFmpeg || job.liveDir == nil || job.Stream != nil || job.Destination != nil {
		return nil, nil, ErrArgs
	}
	info, err := job.liveDir.Stat()
	if err != nil || !info.IsDir() {
		return nil, nil, ErrArgs
	}
	var rendered []string
	var protocol, input bool
	for _, arg := range job.Args {
		switch {
		case arg.isInput:
			if arg.input != 0 || input || !protocol {
				return nil, nil, ErrArgs
			}
			input = true
			rendered = append(rendered, "-i", "pipe:0")
		case arg.policy == protocolPolicy:
			if protocol || input {
				return nil, nil, ErrArgs
			}
			protocol = true
			rendered = append(rendered, "-protocol_whitelist", "pipe")
		case arg.policy != noPolicy || reservedTokens[arg.text]:
			return nil, nil, ErrArgs
		default:
			rendered = append(rendered, arg.text)
		}
	}
	if !input {
		return nil, nil, ErrArgs
	}
	rendered = append(rendered, "-hls_segment_filename", "/proc/self/fd/3/seg%v-%09d.ts", "/proc/self/fd/3/stream%v.m3u8")
	return rendered, []*os.File{job.liveDir}, nil
}
