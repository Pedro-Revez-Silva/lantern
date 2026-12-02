package fileeffects

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"
)

var (
	ErrJournal         = errors.New("file effects: invalid journal")
	ErrIncomplete      = errors.New("file effects: incomplete journal line")
	ErrJournalLimit    = errors.New("file effects: journal bound exceeded")
	ErrJournalEncoding = errors.New("file effects: journal is not UTF-8")
	idPattern          = regexp.MustCompile(`^[a-f0-9]{32}$`)
	hashPattern        = regexp.MustCompile(`^[a-f0-9]{64}$`)
	zeroHash           = strings.Repeat("0", 64)
)

func ValidID(value string) bool {
	return idPattern.MatchString(value)
}

func ValidHash(value string) bool {
	return hashPattern.MatchString(value)
}

type Limits struct {
	Bytes   int64
	Line    int
	Records int
}

type EntryBody struct {
	Format    string          `json:"format"`
	Sequence  int             `json:"sequence"`
	Previous  string          `json:"previous"`
	Archive   string          `json:"archive"`
	Operation string          `json:"operation"`
	At        int64           `json:"at"`
	Payload   json.RawMessage `json:"payload"`
}

type JournalEntry struct {
	EntryBody
	Hash string `json:"hash"`
}

func EncodeJSON(value any) ([]byte, error) {
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(out.Bytes(), []byte{'\n'}), nil
}

func Digest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func EmptyHash() string {
	return zeroHash
}

func WalkJournal(data []byte, bounds Limits, parse func(int, []byte) error) error {
	if int64(len(data)) > bounds.Bytes {
		return ErrJournalLimit
	}
	if len(data) != 0 && data[len(data)-1] != '\n' {
		return ErrIncomplete
	}
	data = bytes.TrimPrefix(data, []byte{0xef, 0xbb, 0xbf})
	for sequence := 1; len(data) != 0; sequence++ {
		line, remaining, _ := bytes.Cut(data, []byte{'\n'})
		data = remaining
		if sequence > bounds.Records || len(line)+1 > bounds.Line {
			return ErrJournalLimit
		}
		if !utf8.Valid(line) {
			return ErrJournalEncoding
		}
		if err := parse(sequence, line); err != nil {
			return err
		}
	}
	return nil
}

func ParseJournal(data []byte, archive, operation string, bounds Limits, parsePayload func(string, json.RawMessage) ([]byte, error), observe func(JournalEntry) error) error {
	if !ValidID(archive) || !ValidID(operation) || len(data) == 0 {
		return ErrJournal
	}
	previous, format := zeroHash, ""
	err := WalkJournal(data, bounds, func(sequence int, line []byte) error {
		var entry JournalEntry
		if err := json.Unmarshal(line, &entry); err != nil {
			return ErrJournal
		}
		if entry.Archive != archive || entry.Operation != operation || entry.Sequence != sequence || entry.Previous != previous ||
			entry.At < 0 || entry.At > 9007199254740991 || (sequence != 1 && entry.Format != format) {
			return ErrJournal
		}
		canonical, err := parsePayload(entry.Format, entry.Payload)
		if err != nil {
			return err
		}
		entry.Payload = canonical
		body, err := EncodeJSON(entry.EntryBody)
		if err != nil || Digest(body) != entry.Hash {
			return ErrJournal
		}
		encoded, err := EncodeJSON(entry)
		if err != nil || !bytes.Equal(encoded, line) {
			return ErrJournal
		}
		if err := observe(entry); err != nil {
			return err
		}
		previous, format = entry.Hash, entry.Format
		return nil
	})
	switch err {
	case ErrJournalLimit, ErrIncomplete, ErrJournalEncoding:
		return ErrJournal
	default:
		return err
	}
}

type Journal struct {
	mu                                   sync.Mutex
	file                                 *os.File
	bounds                               Limits
	format, archive, operation, previous string
	sequence                             int
	bytes                                int64
	failed                               bool
}

func CreateJournal(dir *os.File, format, archive, operation string, bounds Limits, begin any, at int64) (*Journal, error) {
	if !ValidID(archive) || !ValidID(operation) {
		return nil, ErrJournal
	}
	file, err := CreatePrivate(dir, operation+".jsonl")
	if err != nil {
		return nil, err
	}
	j := &Journal{file: file, bounds: bounds, format: format, archive: archive, operation: operation, previous: zeroHash}
	if err := j.Append(begin, at); err != nil {
		_ = j.Close()
		return nil, err
	}
	if err := dir.Sync(); err != nil {
		_ = j.Close()
		return nil, err
	}
	return j, nil
}

func (j *Journal) Append(payload any, at int64) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.failed || j.file == nil || at < 0 || at > 9007199254740991 || j.sequence >= j.bounds.Records {
		return ErrJournal
	}
	value, err := EncodeJSON(payload)
	if err != nil {
		return err
	}
	body := EntryBody{j.format, j.sequence + 1, j.previous, j.archive, j.operation, at, value}
	encoded, err := EncodeJSON(body)
	if err != nil {
		return err
	}
	entry := JournalEntry{body, Digest(encoded)}
	line, err := EncodeJSON(entry)
	if err != nil {
		return err
	}
	line = append(line, '\n')
	if len(line) > j.bounds.Line || j.bytes+int64(len(line)) > j.bounds.Bytes {
		return ErrJournal
	}
	if err := AppendSynced(j.file, line); err != nil {
		j.failed = true
		return err
	}
	j.sequence++
	j.bytes += int64(len(line))
	j.previous = entry.Hash
	return nil
}

func AppendSynced(file *os.File, line []byte) error {
	n, err := file.Write(line)
	if err != nil {
		return err
	}
	if n != len(line) {
		return io.ErrShortWrite
	}
	return file.Sync()
}

func (j *Journal) Close() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.file == nil {
		return nil
	}
	err := j.file.Close()
	j.file = nil
	return err
}
