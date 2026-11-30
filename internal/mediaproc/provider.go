package mediaproc

import (
	"context"
	"strconv"
	"strings"
	"time"
)

const providerProbeInputLimit = (8 << 20) + 65536

func providerProbe(data []byte, fmp4 bool) Job {
	format := "mpegts"
	options := []string{
		"-err_detect", "crccheck+bitstream+buffer", "-probesize", strconv.Itoa(max(32, len(data))),
		"-analyzeduration", "12000000", "-count_frames", "-count_packets", "-show_streams",
		"-show_programs", "-show_data", "-show_frames", "-show_entries", "frame=stream_index,pts",
	}
	if fmp4 {
		format = "mp4"
		options = []string{
			"-enable_drefs", "0", "-ignore_editlist", "0", "-probesize", strconv.Itoa(max(32, len(data))),
			"-show_entries", "stream=index,id,codec_type,codec_name:packet=stream_index,pts,dts,size,flags,data_hash",
			"-show_data_hash", "MD5",
		}
	}
	args := Args("-v", "error", "-max_alloc", "67108864")
	args = append(args, LocalProtocol())
	args = append(args, Args("-f", format)...)
	args = append(args, Args(options...)...)
	args = append(args, Args("-of", "json")...)
	args = append(args, InputAt(0))
	return Job{
		Program: FFprobe, Args: args, Inputs: []Input{{kind: providerSampleInput, atlas: data, spec: format}},
		Timeout: 5 * time.Second, MaxOutput: 1 << 20,
	}
}

func (r *Runner) ProbeProvider(ctx context.Context, data []byte, fmp4 bool, check func() error) (string, error) {
	slot, err := r.Acquire(ctx)
	if err != nil {
		return "", err
	}
	defer slot.Release()
	if err := check(); err != nil {
		return "", err
	}
	diagnostics := &encoderLog{}
	result, err := r.run(ctx, slot, providerProbe(data, fmp4), diagnostics)
	if err == nil && strings.TrimSpace(diagnostics.output.String()) != "" {
		return "", fail(503, MessageNotConverted)
	}
	return result, err
}
