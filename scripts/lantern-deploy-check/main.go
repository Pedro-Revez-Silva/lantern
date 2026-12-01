package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/delivery"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/routes"

	_ "modernc.org/sqlite"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "Usage: lantern-deploy-check /path/to/sqlite-backup")
		os.Exit(2)
	}
	env := nodeenv.Load(os.LookupEnv)
	problems := []error{checkSettings(env), checkCaches(env.Media), checkPaths(os.Args[1])}
	fmt.Printf("Single sign-on configured: %t (LANTERN_OIDC)\n", env.SingleSignOnDefined)
	fmt.Printf("Jellyfin address configured: %t (JELLYFIN_URL)\n", env.JellyfinMigration)
	if env.JellyfinMigration {
		fmt.Println("First sign-in with Jellyfin credentials stays on Node.")
	}
	if err := errors.Join(problems...); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println("Deployment checks passed.")
}

func checkSettings(env nodeenv.Options) error {
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		return fmt.Errorf("lanternd configuration would prevent startup:\n%w", err)
	}
	selection := api.Selection{All: cfg.NativeRoutes.All, Groups: cfg.NativeRoutes.Groups}
	if cfg.NativeRoutes.Standalone {
		lookup, err := nodeenv.StandaloneLookup(os.LookupEnv)
		if err != nil {
			return err
		}
		env = nodeenv.Load(lookup)
		env.Standalone, env.NativeSingleSignOn = true, true
	}
	available := append(routes.NewMetadataService(os.LookupEnv, env.Media).Routes(), routes.All(env)...)
	if cfg.NativeRoutes.Standalone {
		selection = api.Selection{Groups: routes.StandaloneGroups(available)}
	}
	if err := selection.Validate(available, cfg.Upstream == nil); err != nil {
		return fmt.Errorf("LANTERN_NATIVE_ROUTES would prevent startup: %w", err)
	}
	if env.SingleSignOnDefined {
		if slices.Contains(selection.Groups, routes.OIDCGroup) {
			fmt.Println("The native route selection includes single sign-on.")
		} else {
			fmt.Println("Single sign-on and the related identity groups stay on Node.")
		}
	}
	if env.Notification.LanterndOwns() && !selection.All && !slices.Contains(selection.Groups, "notification-delivery") {
		return fmt.Errorf("%s=lanternd requires notification-delivery in LANTERN_NATIVE_ROUTES; otherwise no worker runs", delivery.OwnerVariable)
	}
	fmt.Printf("lanternd settings accepted (native selection: %s).\n", cfg.NativeRoutes)
	return nil
}

func physicalRoot(path string) (string, error) {
	if !filepath.IsAbs(path) || strings.ContainsRune(path, 0) {
		return "", fmt.Errorf("%q must be an absolute path without NUL bytes", path)
	}
	path = filepath.Clean(path)
	if _, err := os.Lstat(path); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		parent, err := physicalRoot(filepath.Dir(path))
		if err != nil {
			return "", err
		}
		return filepath.Join(parent, filepath.Base(path)), nil
	}
	physical, err := media.Realpath(path)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(physical)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", fmt.Errorf("%q must be a directory", path)
	}
	return physical, nil
}

func checkCaches(options media.Options) error {
	const nativeSetting = "LANTERN_NATIVE_PLAYBACK_CACHE_ROOT"
	native := options.NativePlaybackCacheRoot()
	physical, err := physicalRoot(native)
	if err != nil {
		return fmt.Errorf("%s: %w", nativeSetting, err)
	}
	var problems []error
	for _, root := range options.NativeCacheSeparateFrom() {
		other, err := physicalRoot(root.Path)
		if err != nil {
			problems = append(problems, fmt.Errorf("%s: %w", root.Setting, err))
			continue
		}
		if media.Overlapping(native, root.Path) || media.Overlapping(physical, other) {
			problems = append(problems, fmt.Errorf("%s (%q) must be separate from %s (%q)", nativeSetting, native, root.Setting, root.Path))
		}
	}
	if err := errors.Join(problems...); err != nil {
		return err
	}
	fmt.Printf("Cache roots are absolute. %s is separate from the Node caches and protected roots.\n", nativeSetting)
	return nil
}

func checkPaths(path string) error {
	path, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	for _, suffix := range []string{"-wal", "-journal"} {
		if info, err := os.Stat(path + suffix); err == nil && info.Size() > 0 {
			return fmt.Errorf("%q contains a journal sidecar; supply a standalone SQLite backup", path+suffix)
		} else if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	uri := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro&immutable=1"}
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	var problems []error
	for _, table := range []string{"files", "subtitles", "combined_episode_sets"} {
		if table == "combined_episode_sets" {
			var exists bool
			err := db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?)", table).Scan(&exists)
			if err != nil {
				return err
			}
			if !exists {
				continue
			}
		}
		if err := reportRelativePaths(ctx, db, table); err != nil {
			problems = append(problems, err)
		}
	}
	return errors.Join(problems...)
}

func reportRelativePaths(ctx context.Context, db *sql.DB, table string) error {
	rows, err := db.QueryContext(ctx, "SELECT id, path FROM "+table+" WHERE path NOT GLOB '/*' OR path IS NULL ORDER BY id")
	if err != nil {
		return fmt.Errorf("scan %s: %w", table, err)
	}
	defer rows.Close()
	count := 0
	for rows.Next() {
		var id string
		var path sql.NullString
		if err := rows.Scan(&id, &path); err != nil {
			return err
		}
		count++
		fmt.Printf("%s id=%q has a non-absolute path %q\n", table, id, path.String)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	fmt.Printf("%s: %d non-absolute paths\n", table, count)
	if count > 0 {
		return fmt.Errorf("%s has stored paths that become unavailable", table)
	}
	return nil
}
