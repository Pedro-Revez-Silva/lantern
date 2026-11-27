package store

import (
	"errors"
	"fmt"
	"strings"
	"sync/atomic"

	"modernc.org/sqlite"
)

var ErrRefusedStatement = errors.New("store: only one SELECT, INSERT, UPDATE or DELETE statement may be passed; the store alone controls connections, transactions and the schema, which Node owns")

var callerKeywords = map[string]bool{"SELECT": true, "INSERT": true, "UPDATE": true, "DELETE": true, "WITH": true}

func checkStatement(query string) error {
	statements := splitStatements(query)
	if len(statements) != 1 {
		return fmt.Errorf("%w (got %d statements)", ErrRefusedStatement, len(statements))
	}
	word := strings.ToUpper(leadingWord(statements[0]))
	if !callerKeywords[word] {
		return fmt.Errorf("%w (got %q)", ErrRefusedStatement, word)
	}
	return nil
}

func leadingWord(statement string) string {
	end := 0
	for end < len(statement) && isWordByte(statement[end]) {
		end++
	}
	return statement[:end]
}

func isWordByte(c byte) bool {
	return c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
}

func splitStatements(query string) []string {
	var statements []string
	var current strings.Builder
	flush := func() {
		if text := strings.TrimSpace(current.String()); text != "" {
			statements = append(statements, text)
		}
		current.Reset()
	}
	for i := 0; i < len(query); {
		switch c := query[i]; {
		case c == '-' && i+1 < len(query) && query[i+1] == '-':
			end := strings.IndexByte(query[i:], '\n')
			if end < 0 {
				end = len(query) - i
			}
			current.WriteByte(' ')
			i += end
		case c == '/' && i+1 < len(query) && query[i+1] == '*':
			end := strings.Index(query[i+2:], "*/")
			if end < 0 {
				i = len(query)
			} else {
				i += end + 4
			}
			current.WriteByte(' ')
		case c == '\'' || c == '"' || c == '`' || c == '[':
			closing := c
			if c == '[' {
				closing = ']'
			}
			end := quotedEnd(query, i+1, closing)
			current.WriteString(query[i:end])
			i = end
		case c == ';':
			flush()
			i++
		default:
			current.WriteByte(c)
			i++
		}
	}
	flush()
	return statements
}

func quotedEnd(query string, from int, closing byte) int {
	for i := from; i < len(query); i++ {
		if query[i] != closing {
			continue
		}
		if closing != ']' && i+1 < len(query) && query[i+1] == closing {
			i++
			continue
		}
		return i + 1
	}
	return len(query)
}

var controlPragmas = map[string]func(argument string) bool{
	"busy_timeout": func(string) bool { return true },
	"foreign_keys": func(argument string) bool { return argument == "" },
	"query_only":   func(argument string) bool { return argument == "" },
	"journal_mode": func(argument string) bool { return argument == "" },
	"table_info":   func(string) bool { return true },
	"synchronous":  func(argument string) bool { return argument == "" || argument == "NORMAL" || argument == "FULL" },
}

type observer func(action sqlite.AuthorizerActionCode, first, second string)

type connection struct {
	control  atomic.Bool
	observed *atomic.Pointer[observer]
	store    *Store
}

func (c *connection) authorize(action sqlite.AuthorizerActionCode, first, second, _, _ string) sqlite.AuthorizerReturnCode {
	if watch := c.observed.Load(); watch != nil {
		(*watch)(action, first, second)
	}
	if watch := c.store.writes.Load(); watch != nil && (action == sqlite.AuthInsert || action == sqlite.AuthUpdate || action == sqlite.AuthDelete) {
		(*watch)(Durability(c.store.class.Load()), first)
	}
	switch action {
	case sqlite.AuthRead, sqlite.AuthSelect, sqlite.AuthInsert, sqlite.AuthUpdate, sqlite.AuthDelete,
		sqlite.AuthFunction, sqlite.AuthRecursive:
		return sqlite.AuthorizerOK
	case sqlite.AuthTransaction, sqlite.AuthSavepoint:
		if c.control.Load() {
			return sqlite.AuthorizerOK
		}
	case sqlite.AuthPragma:
		if allowed, known := controlPragmas[strings.ToLower(first)]; known && allowed(second) && c.control.Load() {
			return sqlite.AuthorizerOK
		}
	}
	return sqlite.AuthorizerDeny
}
