package frontdoor

import (
	"net/http"
	"time"
)

const writeSlice = 8 << 10

type progressWriter struct {
	http.ResponseWriter
	control         *http.ResponseController
	timeout         time.Duration
	body            *guardedBody
	oversizeMessage string
	wroteHeader     bool
	replaced        bodyOutcome
	stalled         bool
}

func newProgressWriter(w http.ResponseWriter, control *http.ResponseController, timeout time.Duration) *progressWriter {
	return &progressWriter{ResponseWriter: w, control: control, timeout: timeout}
}

func (w *progressWriter) extend() {
	_ = w.control.SetWriteDeadline(time.Now().Add(w.timeout))
}

func (w *progressWriter) WriteHeader(status int) {
	if w.wroteHeader {
		return
	}
	if status >= 100 && status < 200 && status != http.StatusSwitchingProtocols {
		w.extend()
		w.ResponseWriter.WriteHeader(status)
		return
	}
	w.wroteHeader = true
	if outcome, _ := w.body.state(); outcome != bodyHealthy {
		w.replace(outcome)
		return
	}
	w.extend()
	w.ResponseWriter.WriteHeader(status)
}

func (w *progressWriter) bodyMessage(outcome bodyOutcome) string {
	if outcome == bodyTooLarge && w.oversizeMessage != "" {
		return w.oversizeMessage
	}
	return outcome.message()
}

func (w *progressWriter) replace(outcome bodyOutcome) {
	w.replaced = outcome
	header := w.ResponseWriter.Header()
	for name := range header {
		delete(header, name)
	}
	header.Set("Connection", "close")
	w.extend()
	writeError(w.ResponseWriter, outcome.status(), w.bodyMessage(outcome))
	_ = w.control.Flush()
}

func (w *progressWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	if w.replaced != bodyHealthy {
		return len(p), nil
	}
	written := 0
	for written < len(p) {
		end := min(written+writeSlice, len(p))
		w.extend()
		n, err := w.ResponseWriter.Write(p[written:end])
		written += n
		if err != nil {
			w.stalled = w.stalled || isTimeout(err)
			return written, err
		}
	}
	return written, nil
}

func (w *progressWriter) FlushError() error {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	if w.replaced != bodyHealthy {
		return nil
	}
	w.extend()
	err := w.control.Flush()
	w.stalled = w.stalled || isTimeout(err)
	return err
}

func (w *progressWriter) Flush() {
	_ = w.FlushError()
}

func (w *progressWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}
