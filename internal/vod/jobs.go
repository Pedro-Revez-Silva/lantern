package vod

import (
	"errors"

	"lantern/internal/mediaproc"
)

var ErrTokens = errors.New("vod: the builder tokens name an input or whitelist outside the shapes Node writes")

func FFmpegArgs(tokens []string) ([]mediaproc.Arg, error) {
	var out []mediaproc.Arg
	for i := 0; i < len(tokens); i++ {
		switch {
		case i+3 < len(tokens) && tokens[i] == "-protocol_whitelist" && tokens[i+1] == mediaproc.FilePipe && tokens[i+2] == "-i" && tokens[i+3] == SourceInput:
			out = append(out, mediaproc.InputAt(0))
			i += 3
		case i+1 < len(tokens) && tokens[i] == "-format_whitelist" && tokens[i+1] == mediaproc.LocalMediaFormats:
			i++
		case tokens[i] == "-i" || tokens[i] == "-format_whitelist" || tokens[i] == "-protocol_whitelist" || tokens[i] == SourceInput:
			return nil, ErrTokens
		default:
			out = append(out, mediaproc.Args(tokens[i])...)
		}
	}
	return out, nil
}

func FFprobeArgs(tokens []string) ([]mediaproc.Arg, error) {
	var out []mediaproc.Arg
	for i := 0; i < len(tokens); i++ {
		switch {
		case i+1 < len(tokens) && tokens[i] == "-protocol_whitelist" && tokens[i+1] == mediaproc.FilePipe:
			i++
		case tokens[i] == "-i" || tokens[i] == "-format_whitelist" || tokens[i] == "-protocol_whitelist" || tokens[i] == SourceInput:
			return nil, ErrTokens
		default:
			out = append(out, mediaproc.Args(tokens[i])...)
		}
	}
	return append(out, mediaproc.InputAt(0)), nil
}

func Normalised(argv []string) []string {
	var out []string
	for i := 0; i < len(argv); i++ {
		if (argv[i] == "-format_whitelist" || argv[i] == "-protocol_whitelist") && i+1 < len(argv) {
			i++
			continue
		}
		out = append(out, argv[i])
	}
	return out
}
