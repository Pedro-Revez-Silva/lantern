package store

import (
	"errors"
	"fmt"
	"strings"

	"modernc.org/sqlite"
)

var ErrSchemaChange = errors.New("store: Go never changes the database schema; Node owns it")

var refusedKeywords = map[string]bool{
	"CREATE": true, "ALTER": true, "DROP": true, "VACUUM": true, "REINDEX": true,
	"ANALYZE": true, "ATTACH": true, "DETACH": true, "PRAGMA": true,
}

func checkStatement(query string) error {
	statements := splitStatements(query)
	if len(statements) != 1 {
		return fmt.Errorf("%w: pass exactly one statement (got %d)", ErrSchemaChange, len(statements))
	}
	word := strings.ToUpper(leadingWord(statements[0]))
	if refusedKeywords[word] {
		return fmt.Errorf("%w: %s statements are refused", ErrSchemaChange, word)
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

var permittedPragmas = map[string]func(argument string) bool{
	"busy_timeout": func(string) bool { return true },
	"foreign_keys": func(string) bool { return true },
	"query_only":   func(string) bool { return true },
	"journal_mode": func(argument string) bool { return argument == "" },
	"table_info":   func(string) bool { return true },
	"data_version": func(argument string) bool { return argument == "" },
}

func authorize(action sqlite.AuthorizerActionCode, first, second, _, _ string) sqlite.AuthorizerReturnCode {
	switch action {
	case sqlite.AuthCreateIndex, sqlite.AuthCreateTable, sqlite.AuthCreateTempIndex, sqlite.AuthCreateTempTable,
		sqlite.AuthCreateTempTrigger, sqlite.AuthCreateTempView, sqlite.AuthCreateTrigger, sqlite.AuthCreateView,
		sqlite.AuthDropIndex, sqlite.AuthDropTable, sqlite.AuthDropTempIndex, sqlite.AuthDropTempTable,
		sqlite.AuthDropTempTrigger, sqlite.AuthDropTempView, sqlite.AuthDropTrigger, sqlite.AuthDropView,
		sqlite.AuthAlterTable, sqlite.AuthReindex, sqlite.AuthAnalyze, sqlite.AuthAttach, sqlite.AuthDetach,
		sqlite.AuthCreateVTable, sqlite.AuthDropVTable:
		return sqlite.AuthorizerDeny
	case sqlite.AuthPragma:
		if allowed, known := permittedPragmas[strings.ToLower(first)]; known && allowed(second) {
			return sqlite.AuthorizerOK
		}
		return sqlite.AuthorizerDeny
	}
	return sqlite.AuthorizerOK
}
