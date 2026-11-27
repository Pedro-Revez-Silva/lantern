package vod

import (
	"errors"

	"lantern/internal/mediaproc"
)

var ErrTokens = errors.New("vod: the builder tokens name an input or whitelist outside the shapes Node writes")

func FFmpegArgs(tokens []string) ([]mediaproc.Arg, error) {
	var out []mediaproc.Arg
	hasFormat := false
	atlasPending := false
	for i := 0; i < len(tokens); i++ {
		switch {
		case atlasPending && i+1 < len(tokens) && tokens[i] == "-i" && tokens[i+1] == bitmapInput:
			out = append(out, mediaproc.InputAt(1))
			atlasPending = false
			i++
		case i+3 < len(tokens) && tokens[i] == "-format_whitelist" && tokens[i+1] == "rawvideo" && tokens[i+2] == "-protocol_whitelist" && tokens[i+3] == "pipe":
			if atlasPending {
				return nil, ErrTokens
			}
			out = append(out, mediaproc.AtlasPolicy())
			atlasPending = true
			i += 3
		case i+4 < len(tokens) && tokens[i] == "-protocol_whitelist" && tokens[i+1] == mediaproc.FilePipe && tokens[i+2] == "-copyts" && tokens[i+3] == "-i" && tokens[i+4] == SourceInput:
			out = append(out, mediaproc.LocalProtocol())
			out = append(out, mediaproc.Args("-copyts")...)
			out = append(out, mediaproc.InputAt(0))
			i += 4
		case i+3 < len(tokens) && tokens[i] == "-protocol_whitelist" && tokens[i+1] == mediaproc.FilePipe && tokens[i+2] == "-i" && tokens[i+3] == SourceInput:
			out = append(out, mediaproc.InputAt(0))
			i += 3
		case i+1 < len(tokens) && tokens[i] == "-format_whitelist" && tokens[i+1] == mediaproc.LocalMediaFormats:
			out = append(out, mediaproc.LocalFormat())
			hasFormat = true
			i++
		case tokens[i] == "-i" || tokens[i] == "-format_whitelist" || tokens[i] == "-protocol_whitelist" || tokens[i] == SourceInput || tokens[i] == bitmapInput:
			return nil, ErrTokens
		default:
			out = append(out, mediaproc.Args(tokens[i])...)
		}
	}
	if atlasPending {
		return nil, ErrTokens
	}
	if !hasFormat {
		out = append([]mediaproc.Arg{mediaproc.LocalFormat()}, out...)
	}
	return out, nil
}

func FFprobeArgs(tokens []string) ([]mediaproc.Arg, error) {
	var out []mediaproc.Arg
	for i := 0; i < len(tokens); i++ {
		switch {
		case i+1 < len(tokens) && tokens[i] == "-protocol_whitelist" && tokens[i+1] == mediaproc.FilePipe:
			out = append(out, mediaproc.LocalProtocol())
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
	out := make([]string, 0, len(argv))
	seenInput := false
	for i := 0; i < len(argv); i++ {
		if argv[i] == "-i" {
			seenInput = true
		}
		if seenInput && argv[i] == "-format_whitelist" && i+1 < len(argv) && argv[i+1] == mediaproc.LocalMediaFormats {
			i++
			continue
		}
		out = append(out, argv[i])
	}
	return out
}
