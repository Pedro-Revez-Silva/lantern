package httpbody

import (
	"bufio"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"errors"
	"io"
	"net/http"
	"strings"
)

const AcceptEncoding = "gzip, deflate"

var (
	ErrOversize = errors.New("HTTP response body exceeds its size limit")
	ErrEncoding = errors.New("unsupported HTTP response encoding")
)

func Read(response *http.Response, limit int64) ([]byte, error) {
	return ReadEncoded(response.Body, response.Header, limit)
}

func ReadEncoded(reader io.Reader, headers http.Header, limit int64) ([]byte, error) {
	encodings := strings.Split(strings.Join(headers.Values("Content-Encoding"), ","), ",")
	for i := len(encodings) - 1; i >= 0; i-- {
		var decoder io.ReadCloser
		var err error
		switch strings.ToLower(strings.TrimSpace(encodings[i])) {
		case "", "identity":
			continue
		case "gzip", "x-gzip":
			decoder, err = gzip.NewReader(reader)
		case "deflate":
			buffered := bufio.NewReader(reader)
			prefix, readErr := buffered.Peek(1)
			if readErr != nil {
				return nil, readErr
			}
			if prefix[0]&0x0f == 8 {
				decoder, err = zlib.NewReader(buffered)
			} else {
				decoder = flate.NewReader(buffered)
			}
		default:
			return nil, ErrEncoding
		}
		if err != nil {
			return nil, err
		}
		defer decoder.Close()
		reader = decoder
	}
	data, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if int64(len(data)) > limit {
		return nil, ErrOversize
	}
	return data, err
}
