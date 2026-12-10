package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"maps"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
	"golang.org/x/text/encoding/unicode"
	"modernc.org/sqlite"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/operations"
	"lantern/internal/routes"
	"lantern/internal/store"
)

const operationsUsage = "Use backup --destination NEW_DIR, verify --source BACKUP, restore --source BACKUP --destination NEW_DIR, inspect/repair --recordings ARCHIVE [--source BACKUP], inspect-orphans --recordings ARCHIVE --asset HASH [--asset HASH...], recover --recordings ARCHIVE --source BACKUP --quarantine NEW_DIR, or status [--source BACKUP --max-age-hours 48]. Optional: --database DB."
const adminUsage = "Usage: lanternd create-admin --username <household-username> [--name <household-name>]"
const recoveryUsage = "Usage: lanternd reset-password --username <household-username>"

func operatorCommand(args []string, in *os.File, out, problems io.Writer) int {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	env, err := operatorEnvironment(os.LookupEnv)
	if err != nil {
		fmt.Fprintln(problems, err)
		return 1
	}
	if args[0] == "create-admin" || args[0] == "reset-password" {
		command, cancelled := resetPassword, "Password recovery cancelled."
		if args[0] == "create-admin" {
			command, cancelled = createAdmin, "Account creation cancelled."
		}
		err = command(ctx, args[1:], env.database, in, out)
		if err == nil {
			return 0
		}
		if ctx.Err() != nil {
			fmt.Fprintln(problems, cancelled)
			return 130
		}
		fmt.Fprintln(problems, err)
		return 1
	}
	result, code, err := runOperations(ctx, args[1:], env)
	if err != nil {
		fmt.Fprintln(problems, operatorDiagnostic(err))
		return 1
	}
	encoder := json.NewEncoder(out)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(result); err != nil {
		fmt.Fprintln(problems, err)
		return 1
	}
	return code
}

type operatorEnv struct {
	database, recordings string
}

func operatorEnvironment(lookup func(string) (string, bool)) (operatorEnv, error) {
	values := map[string]string{}
	data, err := os.ReadFile(".env")
	if err == nil {
		values = parseOperatorEnv(string(data))
	} else if !errors.Is(err, os.ErrNotExist) {
		return operatorEnv{}, err
	}
	read := func(key string) string {
		if value, ok := lookup(key); ok {
			return value
		}
		return values[key]
	}
	database := read("LANTERN_DB")
	if database == "" {
		database = ".data/lantern.sqlite"
	}
	return operatorEnv{database, read("LANTERN_RECORDINGS_ROOT")}, nil
}

func parseOperatorEnv(raw string) map[string]string {
	const whitespace = " \t\n"
	raw = strings.Trim(strings.ReplaceAll(raw, "\r", ""), whitespace)
	parsed := map[string]string{}
	for raw != "" {
		line, rest, _ := strings.Cut(raw, "\n")
		equal := strings.IndexByte(line, '=')
		if raw[0] == '#' || line == "" {
			raw = rest
			continue
		}
		if equal < 0 {
			raw = strings.TrimLeft(rest, whitespace)
			continue
		}
		key := strings.Trim(line[:equal], whitespace)
		if equal == len(line)-1 {
			parsed[key] = ""
			raw = rest
			continue
		}
		value := strings.TrimLeft(raw[equal+1:], whitespace)
		if key == "" {
			raw = value
			continue
		}
		key = strings.Trim(strings.TrimPrefix(key, "export "), whitespace)
		if value != "" && strings.ContainsRune("\"'`", rune(value[0])) {
			quote := value[0]
			after := value[1:]
			if close := strings.IndexByte(after, quote); close >= 0 {
				_, raw, _ = strings.Cut(after[close+1:], "\n")
				value = after[:close]
				if quote == '"' {
					value = strings.ReplaceAll(value, "\\n", "\n")
				}
			} else {
				value, raw, _ = strings.Cut(value, "\n")
			}
		} else {
			value, raw, _ = strings.Cut(value, "\n")
			value, _, _ = strings.Cut(value, "#")
			value = strings.TrimRight(value, whitespace)
			raw = strings.TrimLeft(raw, whitespace)
		}
		parsed[key] = value
	}

	values := make(map[string]string, len(parsed))
	decoder := unicode.UTF8.NewDecoder()
	for _, key := range slices.Sorted(maps.Keys(parsed)) {
		name, _, _ := strings.Cut(key, "\x00")
		if _, exists := values[name]; !exists {
			value, _, _ := strings.Cut(parsed[key], "\x00")
			values[name], _ = decoder.String(value)
		}
	}
	return values
}

func parseOperatorArgs(args []string) ([]string, map[string]string, error) {
	values := map[string]string{}
	var positionals []string
	for len(args) > 0 {
		arg := args[0]
		args = args[1:]
		if arg == "--" {
			positionals = append(positionals, args...)
			break
		}
		if !strings.HasPrefix(arg, "-") || arg == "-" {
			positionals = append(positionals, arg)
			continue
		}
		name, value, assigned := strings.Cut(strings.TrimPrefix(arg, "--"), "=")
		switch name {
		case "database", "recordings", "source", "destination", "quarantine", "max-age-hours", "asset":
		default:
			if strings.HasPrefix(arg, "--") {
				arg, _, _ = strings.Cut(arg, "=")
			} else {
				arg = jsstring.FromUnits(jsstring.Units(arg)[:2])
			}
			return nil, nil, fmt.Errorf("Unknown option '%s'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- %s",
				jsstring.WellFormed(arg), jsjson.AppendString(nil, arg))
		}
		if !assigned {
			if len(args) == 0 {
				return nil, nil, fmt.Errorf("Option '--%s <value>' argument missing", name)
			}
			if args[0] != "-" && strings.HasPrefix(args[0], "-") {
				return nil, nil, fmt.Errorf("Option '--%[1]s' argument is ambiguous.\nDid you forget to specify the option argument for '--%[1]s'?\nTo specify an option argument starting with a dash use '--%[1]s=-XYZ'.", name)
			}
			value, args = args[0], args[1:]
		}
		if previous, found := values[name]; found && name == "asset" {
			value = previous + "\x00" + value
		}
		values[name] = value
	}
	return positionals, values, nil
}

func runOperations(ctx context.Context, args []string, env operatorEnv) (_ any, _ int, operationErr error) {
	positionals, values, err := parseOperatorArgs(args)
	if err != nil {
		return nil, 1, err
	}
	if _, exists := values["asset"]; exists && (len(positionals) == 0 || positionals[0] != "inspect-orphans") {
		return nil, 1, errors.New("--asset is only used by inspect-orphans.")
	}
	if len(positionals) == 0 {
		return nil, 1, errors.New(operationsUsage)
	}
	database, recordings := env.database, env.recordings
	if path := values["database"]; path != "" {
		database = path
	}
	if path := values["recordings"]; path != "" {
		recordings = path
	}
	defer func() {
		archivePath := recordings
		if positionals[0] == "inspect-orphans" {
			archivePath = ""
		}
		operationErr = operatorFilesystemError(operationErr, archivePath)
	}()
	source, destination := values["source"], values["destination"]
	switch positionals[0] {
	case "backup":
		if destination != "" {
			result, err := operations.CreateBackup(ctx, database, recordings, destination)
			return result, 0, err
		}
	case "verify":
		if source != "" {
			result, err := operations.VerifyBackup(ctx, source)
			return result, 0, err
		}
	case "restore":
		if source != "" && destination != "" {
			result, err := operations.RestoreBackup(ctx, source, destination)
			return result, 0, err
		}
	case "inspect":
		if recordings != "" {
			result, err := operations.InspectArchive(ctx, database, recordings)
			return result, 0, err
		}
	case "repair":
		if recordings != "" {
			result, err := operations.RepairArchive(ctx, database, recordings, source)
			return result, 0, err
		}
	case "recover":
		if quarantine := values["quarantine"]; recordings != "" && source != "" && quarantine != "" {
			result, err := operations.RecoverArchive(ctx, database, recordings, source, quarantine)
			return result, 0, err
		}
	case "inspect-orphans":
		if recordings != "" {
			if len(positionals) != 1 {
				return nil, 1, errors.New("Orphan inspection accepts only --database, --recordings and 1–32 --asset hashes.")
			}
			for name := range values {
				if name != "database" && name != "recordings" && name != "asset" {
					return nil, 1, errors.New("Orphan inspection accepts only --database, --recordings and 1–32 --asset hashes.")
				}
			}
			var hashes []string
			if raw, supplied := values["asset"]; supplied {
				hashes = strings.Split(raw, "\x00")
			}
			result, err := operations.InspectOrphans(ctx, database, recordings, hashes)
			return result, 0, err
		}
	case "status":
		maximumAge := 48.0
		if age, ok := values["max-age-hours"]; ok {
			maximumAge = api.Number(age)
		}
		result, err := operations.RuntimeStatus(ctx, database, recordings, source, maximumAge)
		if err == nil && !result.Healthy {
			return result, 2, nil
		}
		return result, 0, err
	}
	return nil, 1, errors.New(operationsUsage)
}

func operatorDiagnostic(err error) string {
	var driverErr *sqlite.Error
	if !errors.As(err, &driverErr) {
		return err.Error()
	}
	raw := driverErr.Error()
	message := strings.TrimSuffix(raw, " (SQLITE_BUSY)")
	message = strings.TrimSuffix(message, " ("+strconv.Itoa(driverErr.Code())+")")
	if _, detail, ok := strings.Cut(message, ": "); ok {
		message = detail
	}
	return strings.Replace(err.Error(), raw, message, 1)
}

func operatorFilesystemError(err error, recordings string) error {
	var path *os.PathError
	if !errors.As(err, &path) {
		return err
	}
	var errno unix.Errno
	if !errors.As(path.Err, &errno) || unix.ErrnoName(errno) == "" {
		return err
	}
	description := errno.Error()
	switch errno {
	case unix.EEXIST:
		description = "file already exists"
	case unix.ELOOP:
		description = "too many symbolic links encountered"
	case unix.ENOTDIR:
		description = "not a directory"
	case unix.EISDIR:
		description = "illegal operation on a directory"
	}
	name := path.Path
	if recordings != "" && !filepath.IsAbs(recordings) && filepath.IsAbs(name) {
		if root, err := filepath.Abs(recordings); err == nil {
			if relative, err := filepath.Rel(root, name); err == nil && filepath.IsLocal(relative) {
				name = filepath.Join(recordings, relative)
			}
		}
	}
	return fmt.Errorf("%s: %s, %s '%s'", unix.ErrnoName(errno), description, path.Op, name)
}

func resetPassword(ctx context.Context, args []string, database string, in *os.File, out io.Writer) error {
	if len(args) != 2 || args[0] != "--username" || args[1] == "" {
		return errors.New(recoveryUsage)
	}
	err := withNewPassword(ctx, database, in, out, func(db *store.Store, password string) error {
		return routes.RecoverAccount(ctx, db, args[1], password)
	})
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(out, "Password updated. All sign-ins for this household were revoked; profiles and history were kept.")
	return err
}

func createAdmin(ctx context.Context, args []string, database string, in *os.File, out io.Writer) error {
	options := flag.NewFlagSet("create-admin", flag.ContinueOnError)
	options.SetOutput(io.Discard)
	username := options.String("username", "", "")
	name := options.String("name", "", "")
	if err := options.Parse(args); err != nil || options.NArg() != 0 || *username == "" {
		return errors.New(adminUsage)
	}
	if *name == "" {
		*name = *username
	}
	err := withNewPassword(ctx, database, in, out, func(db *store.Store, password string) error {
		return routes.CreateFirstAdministrator(ctx, db, *username, *name, password)
	})
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(out, "Administrator created. Sign in to Lantern with this username and password.")
	return err
}

func withNewPassword(ctx context.Context, database string, in *os.File, out io.Writer, apply func(*store.Store, string) error) error {
	if _, err := os.Stat(database); errors.Is(err, os.ErrNotExist) {
		return errors.New("The configured Lantern database does not exist.")
	} else if err != nil {
		return err
	}
	terminal, err := passwordTerminal(in)
	if err != nil {
		return err
	}
	password, err := readPassword(ctx, in, out, terminal != nil)
	if terminal != nil {
		err = errors.Join(err, unix.IoctlSetTermios(int(in.Fd()), unix.TCSETS, terminal))
	}
	if err != nil {
		return err
	}
	db, err := store.Open(database)
	if err != nil {
		return err
	}
	defer db.Close()
	return apply(db, password)
}

func passwordTerminal(in *os.File) (*unix.Termios, error) {
	fd := int(in.Fd())
	settings, err := unix.IoctlGetTermios(fd, unix.TCGETS)
	if errors.Is(err, unix.ENOTTY) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	muted := *settings
	muted.Lflag &^= unix.ECHO | unix.ECHONL
	if err := unix.IoctlSetTermios(fd, unix.TCSETS, &muted); err != nil {
		return nil, err
	}
	return settings, nil
}

type passwordLine struct {
	text string
	err  error
}

func readPassword(ctx context.Context, in io.Reader, out io.Writer, tty bool) (string, error) {
	reader := bufio.NewScanner(in)
	reader.Buffer(make([]byte, 1024), 1024*1024)
	reader.Split(passwordLines)
	read := func(label string) (string, error) {
		if tty {
			fmt.Fprint(out, label)
		}
		line := make(chan passwordLine, 1)
		go func() {
			if reader.Scan() {
				line <- passwordLine{text: reader.Text()}
			} else if err := reader.Err(); err != nil {
				line <- passwordLine{err: err}
			} else {
				line <- passwordLine{err: errors.New("Two password lines are required on standard input.")}
			}
		}()
		select {
		case <-ctx.Done():
			if tty {
				fmt.Fprintln(out)
			}
			return "", ctx.Err()
		case result := <-line:
			if tty {
				fmt.Fprintln(out)
			}
			return result.text, result.err
		}
	}
	password, err := read("New household password: ")
	if err != nil {
		return "", err
	}
	confirmation, err := read("Confirm household password: ")
	if err != nil {
		return "", err
	}
	if password != confirmation {
		return "", errors.New("Passwords do not match.")
	}
	return password, nil
}

func passwordLines(data []byte, atEOF bool) (int, []byte, error) {
	if end := bytes.IndexAny(data, "\r\n"); end >= 0 {
		next := end + 1
		if data[end] == '\r' {
			if next == len(data) && !atEOF {
				return 0, nil, nil
			}
			if next < len(data) && data[next] == '\n' {
				next++
			}
		}
		return next, data[:end], nil
	}
	if atEOF && len(data) > 0 {
		return len(data), data, nil
	}
	return 0, nil, nil
}
