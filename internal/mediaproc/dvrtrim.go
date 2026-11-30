package mediaproc

import (
	"os"
	"strconv"
	"time"
)

const recordingTrimFormats = "mpegts,mov,mp4,m4a,3gp,3g2,mj2"

type RecordingTrimInput struct {
	File   *os.File
	Format string
}

type recordingTrimIO struct {
	inputs    []RecordingTrimInput
	directory *os.File
}

func ProbeRecordingTrim(input RecordingTrimInput, args []string, timeout time.Duration, maximum int) Job {
	return Job{Program: FFprobe, Args: Args(args...), Timeout: timeout, MaxOutput: maximum,
		trim: &recordingTrimIO{inputs: []RecordingTrimInput{input}}}
}

func EncodeRecordingTrim(inputs []RecordingTrimInput, output *os.File, before, after []string, timeout time.Duration) Job {
	args := Args(before...)
	for i := range inputs {
		args = append(args, InputAt(i))
	}
	args = append(args, Args(after...)...)
	return Job{Program: FFmpeg, Args: args, Timeout: timeout, MaxOutput: 32 << 20,
		trim: &recordingTrimIO{inputs: inputs, directory: output}}
}

func renderRecordingTrim(job Job) ([]string, []*os.File, error) {
	trim := job.trim
	if len(trim.inputs) == 0 || len(trim.inputs) > 17 || job.Destination != nil ||
		job.Program == FFprobe && (len(trim.inputs) != 1 || trim.directory != nil) ||
		job.Program == FFmpeg && trim.directory == nil {
		return nil, nil, ErrArgs
	}
	files := make([]*os.File, 0, len(trim.inputs)+1)
	for _, input := range trim.inputs {
		if input.File == nil || input.Format != "mov" && input.Format != "mpegts" {
			return nil, nil, ErrArgs
		}
		info, err := input.File.Stat()
		if err != nil || !info.Mode().IsRegular() {
			return nil, nil, ErrArgs
		}
		files = append(files, input.File)
	}
	argv := []string{"-hide_banner", "-v", "error"}
	addInput := func(i int) {
		argv = append(argv, "-protocol_whitelist", "file", "-format_whitelist", recordingTrimFormats,
			"-f", trim.inputs[i].Format, "-i", "/proc/self/fd/"+strconv.Itoa(3+i))
	}
	seen := 0
	for _, arg := range job.Args {
		if arg.isInput {
			if job.Program != FFmpeg || arg.input != seen || seen >= len(trim.inputs) {
				return nil, nil, ErrArgs
			}
			addInput(seen)
			seen++
		} else if arg.policy != noPolicy || reservedTokens[arg.text] || arg.text == "-hls_segment_filename" {
			return nil, nil, ErrArgs
		} else {
			argv = append(argv, arg.text)
		}
	}
	if job.Program == FFprobe {
		addInput(0)
		return argv, files, nil
	}
	info, err := trim.directory.Stat()
	if err != nil || !info.IsDir() || seen != len(trim.inputs) {
		return nil, nil, ErrArgs
	}
	base := "/proc/self/fd/" + strconv.Itoa(3+len(files))
	argv = append(argv, "-hls_segment_filename", base+"/s%v_%05d.ts", base+"/p%v.m3u8")
	return argv, append(files, trim.directory), nil
}
