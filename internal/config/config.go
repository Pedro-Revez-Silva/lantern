package config

import (
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"lantern/internal/identityprovider"
	"lantern/internal/origin"
)

const (
	DefaultListen               = "127.0.0.1:4317"
	DefaultUpstream             = "http://127.0.0.1:4318"
	DefaultMaxBodyBytes         = 1 << 20
	DefaultDatabase             = ".data/lantern.sqlite"
	DefaultMaxConns             = 512
	SchemaOwnerVariable         = "LANTERN_SCHEMA_OWNER"
	InternalProxySecretVariable = "LANTERN_INTERNAL_PROXY_SECRET"
	SchemaOwnerNode             = "node"
	SchemaOwnerGo               = "lanternd"

	DefaultMaxRequestsPerClient = 96
	DefaultWriteWaitMs          = 5000
	DefaultWriteQueue           = 64
	DefaultNativeHashes         = 4
	DefaultWriteWindowMs        = 25
	DefaultWriteBurst           = 4
	DefaultWriteBurstHeldUs     = 5000
)

type Config struct {
	Listen              string
	Upstream            *url.URL
	InternalProxySecret string
	PublicOrigin        origin.Origin
	TrustedProxies      []netip.Prefix
	MaxBodyBytes        int64
	MaxConnections      int

	MaxRequestsPerClient int
	SingleSignOnOrigin   origin.Origin

	WriteWait      time.Duration
	WriteQueue     int
	WriteWindow    time.Duration
	WriteBurst     int
	WriteBurstHeld time.Duration
	Hashes         int

	NativeRoutes           NativeRoutes
	Database               string
	Demo                   bool
	SchemaOwner            string
	StaticClient           string
	AndroidReleaseDir      string
	AppleReleaseDir        string
	AppleSourceStateDir    string
	AppleEnterpriseEnabled bool
}

type NativeRoutes struct {
	All        bool
	Groups     []string
	Standalone bool
}

func (n NativeRoutes) SelectsSingleSignOn() bool {
	return n.Standalone || slices.Contains(n.Groups, identityprovider.RouteGroup)
}

func (n NativeRoutes) String() string {
	switch {
	case n.Standalone:
		return "standalone"
	case n.All && len(n.Groups) == 0:
		return "all"
	case n.All:
		return "all," + strings.Join(n.Groups, ",")
	case len(n.Groups) == 0:
		return "none"
	}
	return strings.Join(n.Groups, ",")
}

type Resolver func(host string) ([]string, error)

func Load(lookup func(string) string) (Config, error) {
	return LoadWith(lookup, net.LookupHost)
}

func LoadWith(lookup func(string) string, resolve Resolver) (Config, error) {
	var cfg Config
	var problems []error
	read := func(name, fallback string, parse func(string) error) {
		value := strings.TrimSpace(lookup(name))
		if value == "" {
			value = fallback
		}
		if err := parse(value); err != nil {
			problems = append(problems, fmt.Errorf("%s: %w", name, err))
		}
	}
	read("LANTERN_LISTEN", DefaultListen, func(v string) (err error) {
		cfg.Listen, err = listenAddress(v)
		return err
	})
	read("LANTERN_NATIVE_ROUTES", "all", func(v string) (err error) {
		cfg.NativeRoutes, err = nativeRoutes(v)
		return err
	})
	schemaDefault := SchemaOwnerNode
	if cfg.NativeRoutes.Standalone {
		schemaDefault = SchemaOwnerGo
	}
	read(SchemaOwnerVariable, schemaDefault, func(v string) error {
		if v != SchemaOwnerGo && v != SchemaOwnerNode {
			return errors.New("must be node or lanternd")
		}
		if cfg.NativeRoutes.Standalone && v != SchemaOwnerGo {
			return errors.New("LANTERN_NATIVE_ROUTES=standalone requires lanternd schema ownership")
		}
		cfg.SchemaOwner = v
		return nil
	})
	if cfg.SchemaOwner == SchemaOwnerGo {
		if upstream := strings.TrimSpace(lookup("LANTERN_UPSTREAM")); upstream != "" && upstream != "none" {
			problems = append(problems, errors.New("LANTERN_SCHEMA_OWNER=lanternd requires LANTERN_UPSTREAM=none or unset"))
		}
	} else {
		read("LANTERN_UPSTREAM", DefaultUpstream, func(v string) (err error) {
			cfg.Upstream, err = upstreamURL(v)
			return err
		})
	}
	read(InternalProxySecretVariable, "", func(v string) (err error) {
		cfg.InternalProxySecret, err = internalProxySecret(v)
		return err
	})
	read("LANTERN_PUBLIC_URL", "", func(v string) (err error) {
		cfg.PublicOrigin, err = publicOrigin(v)
		return err
	})
	read("LANTERN_TRUSTED_PROXIES", "", func(v string) (err error) {
		cfg.TrustedProxies, err = trustedProxies(v)
		return err
	})
	read("LANTERN_MAX_BODY_BYTES", strconv.Itoa(DefaultMaxBodyBytes), func(v string) (err error) {
		cfg.MaxBodyBytes, err = byteCount(v)
		return err
	})
	read("LANTERN_MAX_CONNECTIONS", strconv.Itoa(DefaultMaxConns), func(v string) (err error) {
		cfg.MaxConnections, err = connectionCount(v)
		return err
	})
	read("LANTERN_MAX_REQUESTS_PER_CLIENT", strconv.Itoa(DefaultMaxRequestsPerClient), func(v string) (err error) {
		cfg.MaxRequestsPerClient, err = requestsPerClient(v, cfg.MaxConnections)
		return err
	})
	read("LANTERN_NATIVE_WRITE_WAIT_MS", strconv.Itoa(DefaultWriteWaitMs), func(v string) error {
		milliseconds, err := boundedCount(v, "milliseconds", 1, 60000)
		cfg.WriteWait = time.Duration(milliseconds) * time.Millisecond
		return err
	})
	read("LANTERN_NATIVE_WRITE_QUEUE", strconv.Itoa(DefaultWriteQueue), func(v string) (err error) {
		cfg.WriteQueue, err = boundedCount(v, "waiting writes", 1, 4096)
		return err
	})
	read("LANTERN_NATIVE_WRITE_WINDOW_MS", strconv.Itoa(DefaultWriteWindowMs), func(v string) error {
		milliseconds, err := boundedCount(v, "milliseconds", 1, 1000)
		cfg.WriteWindow = time.Duration(milliseconds) * time.Millisecond
		return err
	})
	read("LANTERN_NATIVE_WRITE_BURST", strconv.Itoa(DefaultWriteBurst), func(v string) (err error) {
		cfg.WriteBurst, err = boundedCount(v, "writes", 1, 1000)
		return err
	})
	read("LANTERN_NATIVE_WRITE_BURST_HELD_US", strconv.Itoa(DefaultWriteBurstHeldUs), func(v string) error {
		microseconds, err := boundedCount(v, "microseconds", 1, 1000000)
		cfg.WriteBurstHeld = time.Duration(microseconds) * time.Microsecond
		return err
	})
	read("LANTERN_NATIVE_HASHES", strconv.Itoa(DefaultNativeHashes), func(v string) (err error) {
		cfg.Hashes, err = boundedCount(v, "concurrent password checks", 1, 64)
		return err
	})
	cfg.Database = lookup("LANTERN_DB")
	if cfg.Database == "" {
		cfg.Database = DefaultDatabase
	}
	cfg.Demo = lookup("LANTERN_DEMO") == "true"
	cfg.StaticClient = lookup("LANTERN_STATIC_CLIENT_DIR")
	cfg.AndroidReleaseDir = lookup("LANTERN_ANDROID_RELEASE_DIR")
	cfg.AppleReleaseDir = lookup("LANTERN_APPLE_RELEASE_DIR")
	cfg.AppleSourceStateDir = lookup("LANTERN_APPLE_SOURCE_STATE_DIR")
	cfg.AppleEnterpriseEnabled = lookup("LANTERN_APPLE_ENTERPRISE_ENABLED") == "true"
	if cfg.AppleReleaseDir != "" {
		if !filepath.IsAbs(cfg.AppleReleaseDir) {
			problems = append(problems, fmt.Errorf("LANTERN_APPLE_RELEASE_DIR: %q must be an absolute path", cfg.AppleReleaseDir))
		}
		if cfg.PublicOrigin.IsZero() || !cfg.PublicOrigin.Secure() {
			problems = append(problems, errors.New("LANTERN_APPLE_RELEASE_DIR requires an https LANTERN_PUBLIC_URL"))
		} else if !origin.StrictAuthority(cfg.PublicOrigin.Host) {
			problems = append(problems, errors.New("LANTERN_APPLE_RELEASE_DIR requires a canonical HTTPS LANTERN_PUBLIC_URL"))
		}
	}
	if cfg.AppleSourceStateDir != "" && !filepath.IsAbs(cfg.AppleSourceStateDir) {
		problems = append(problems, fmt.Errorf("LANTERN_APPLE_SOURCE_STATE_DIR: %q must be an absolute path", cfg.AppleSourceStateDir))
	}
	problems = append(problems, separateRoots([]configuredRoot{
		{"LANTERN_APPLE_SOURCE_STATE_DIR", cfg.AppleSourceStateDir},
		{"LANTERN_APPLE_RELEASE_DIR", cfg.AppleReleaseDir},
		{"LANTERN_STATIC_CLIENT_DIR", cfg.StaticClient},
	})...)
	if cfg.SchemaOwner == SchemaOwnerGo && cfg.Demo && !cfg.NativeRoutes.Standalone {
		problems = append(problems, errors.New("LANTERN_SCHEMA_OWNER=lanternd requires LANTERN_DEMO=false"))
	}
	if cfg.Listen != "" && cfg.Upstream != nil && loops(cfg.Listen, cfg.Upstream, resolve) {
		problems = append(problems, fmt.Errorf("LANTERN_UPSTREAM: %s is lanternd's own address (LANTERN_LISTEN %s); point it at the Node server", cfg.Upstream, cfg.Listen))
	}
	if !cfg.PublicOrigin.IsZero() {
		redirect := ""
		if cfg.NativeRoutes.SelectsSingleSignOn() {
			settings := identityprovider.Load(func(name string) (string, bool) { return lookup(name), true })
			if settings.Config != nil {
				redirect = settings.Config.RedirectURI
			}
		} else {
			redirect = strings.TrimSpace(lookup("LANTERN_OIDC_REDIRECT_URI"))
		}
		signOn, err := singleSignOnOrigin(redirect, cfg.PublicOrigin)
		if err != nil {
			problems = append(problems, fmt.Errorf("LANTERN_OIDC_REDIRECT_URI: %w", err))
		}
		cfg.SingleSignOnOrigin = signOn
	}
	if len(problems) > 0 {
		return Config{}, errors.Join(problems...)
	}
	return cfg, nil
}

var groupName = regexp.MustCompile(`^[a-z][a-z0-9-]*$`)

func nativeRoutes(value string) (NativeRoutes, error) {
	switch value {
	case "all":
		return NativeRoutes{All: true}, nil
	case "none":
		return NativeRoutes{}, nil
	case "standalone":
		return NativeRoutes{Standalone: true}, nil
	}
	var groups []string
	all := false
	for _, entry := range strings.Split(value, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "all" && !all {
			all = true
			continue
		}
		if !groupName.MatchString(entry) || entry == "all" || entry == "none" || entry == "standalone" {
			return NativeRoutes{}, fmt.Errorf("%q must be all, none, or a comma-separated list of route group names such as preferences,household, optionally with all to add groups that are not ready to the ready ones. Use standalone by itself for the Go-only profile", value)
		}
		if slices.Contains(groups, entry) {
			return NativeRoutes{}, fmt.Errorf("%q names %s twice", value, entry)
		}
		groups = append(groups, entry)
	}
	return NativeRoutes{All: all, Groups: groups}, nil
}

var proxySecret = regexp.MustCompile(`^[A-Za-z0-9_-]{32,256}$`)

func internalProxySecret(value string) (string, error) {
	if value != "" && !proxySecret.MatchString(value) {
		return "", errors.New("must be 32 to 256 letters, digits, underscores or hyphens")
	}
	return value, nil
}

func listenAddress(value string) (string, error) {
	host, port, err := net.SplitHostPort(value)
	if err != nil {
		return "", fmt.Errorf("%q must be host:port, such as 127.0.0.1:4317", value)
	}
	if _, err := portNumber(port); err != nil {
		return "", fmt.Errorf("%q: %w", value, err)
	}
	if host != "" && host != "localhost" {
		if _, err := netip.ParseAddr(host); err != nil {
			return "", fmt.Errorf("%q: the host must be an IP address, localhost or empty", value)
		}
	}
	return value, nil
}

func portNumber(port string) (int, error) {
	number, err := strconv.Atoi(port)
	if err != nil || number < 1 || number > 65535 || strconv.Itoa(number) != port {
		return 0, errors.New("the port must be a number from 1 to 65535")
	}
	return number, nil
}

func upstreamURL(value string) (*url.URL, error) {
	shown := redacted(value)
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme != "http" || parsed.Host == "" {
		return nil, fmt.Errorf("%q must be an http:// URL on a loopback address, such as %s", shown, DefaultUpstream)
	}
	if err := originOnly(parsed); err != nil {
		return nil, fmt.Errorf("%q: %w", shown, err)
	}
	if port := parsed.Port(); port != "" {
		if _, err := portNumber(port); err != nil {
			return nil, fmt.Errorf("%q: %w", shown, err)
		}
	}
	if !loopbackLiteral(parsed.Hostname()) {
		return nil, fmt.Errorf("%q must name a numeric loopback address, such as 127.0.0.1 or [::1]; host names, localhost included, are refused", shown)
	}
	return &url.URL{Scheme: parsed.Scheme, Host: parsed.Host}, nil
}

func loopbackLiteral(host string) bool {
	address, err := netip.ParseAddr(host)
	return err == nil && address.Zone() == "" && address.Unmap().IsLoopback()
}

func loops(listen string, upstream *url.URL, resolve Resolver) bool {
	listenHost, listenPort, err := net.SplitHostPort(listen)
	if err != nil {
		return false
	}
	upstreamPort := upstream.Port()
	if upstreamPort == "" {
		upstreamPort = "80"
	}
	if listenPort != upstreamPort {
		return false
	}
	listening, all := hostAddresses(listenHost, resolve)
	if all {
		return true
	}
	targets, _ := hostAddresses(upstream.Hostname(), resolve)
	for _, target := range targets {
		for _, address := range listening {
			if target == address {
				return true
			}
		}
	}
	return false
}

func hostAddresses(host string, resolve Resolver) ([]netip.Addr, bool) {
	if host == "" {
		return nil, true
	}
	names := []string{host}
	if host == "localhost" {
		names, _ = resolve(host)
	}
	var addresses []netip.Addr
	for _, name := range names {
		address, err := netip.ParseAddr(name)
		if err != nil {
			continue
		}
		address = address.Unmap()
		if address.IsUnspecified() {
			return nil, true
		}
		addresses = append(addresses, address)
	}
	return addresses, false
}

var userinfo = regexp.MustCompile(`^([A-Za-z][A-Za-z0-9+.-]*:/*)[^/?#]*@`)

func redacted(value string) string {
	return userinfo.ReplaceAllString(value, "${1}***@")
}

type configuredRoot struct {
	name string
	path string
}

type resolvedRoot struct {
	configuredRoot
	canonical string
	self      os.FileInfo
	chain     []os.FileInfo
}

func separateRoots(roots []configuredRoot) []error {
	var configured []configuredRoot
	for _, root := range roots {
		if root.path != "" {
			configured = append(configured, root)
		}
	}
	if len(configured) < 2 {
		return nil
	}
	var problems []error
	var resolved []resolvedRoot
	for _, root := range configured {
		item, err := resolveRoot(root)
		if err != nil {
			problems = append(problems, fmt.Errorf("%s: %q cannot be resolved to one directory: %w", root.name, root.path, err))
			continue
		}
		resolved = append(resolved, item)
	}
	for i, first := range resolved {
		for _, second := range resolved[i+1:] {
			if rootsOverlap(first, second) {
				problems = append(problems, fmt.Errorf("%s overlaps %s", first.name, second.name))
			}
		}
	}
	return problems
}

func resolveRoot(root configuredRoot) (resolvedRoot, error) {
	resolved := resolvedRoot{configuredRoot: root}
	var current string
	if filepath.IsAbs(root.path) {
		current = string(filepath.Separator)
	} else {
		cwd, err := os.Getwd()
		if err != nil {
			return resolved, err
		}
		canonicalCwd, err := filepath.EvalSymlinks(cwd)
		if err != nil {
			return resolved, err
		}
		current = canonicalCwd
	}
	var missing []string
	for _, part := range strings.Split(root.path, string(filepath.Separator)) {
		if part == "" || part == "." {
			continue
		}
		if len(missing) > 0 {
			if part == ".." {
				return resolved, errors.New("it has an ambiguous parent component after a missing directory")
			}
			missing = append(missing, part)
			continue
		}
		if part == ".." {
			current = filepath.Dir(current)
			continue
		}
		next := filepath.Join(current, part)
		info, err := os.Lstat(next)
		if errors.Is(err, fs.ErrNotExist) {
			missing = append(missing, part)
			continue
		}
		if err != nil {
			return resolved, err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			expanded, err := filepath.EvalSymlinks(next)
			if err != nil {
				if errors.Is(err, fs.ErrNotExist) {
					return resolved, errors.New("it passes through a link whose target is missing")
				}
				return resolved, err
			}
			stat, err := os.Stat(expanded)
			if err != nil {
				return resolved, err
			}
			if !stat.IsDir() {
				return resolved, errors.New("it passes through something that is not a directory")
			}
			current = expanded
			continue
		}
		if !info.IsDir() {
			return resolved, errors.New("it passes through something that is not a directory")
		}
		current = next
	}
	resolved.canonical = current
	for _, part := range missing {
		resolved.canonical = filepath.Join(resolved.canonical, part)
	}
	for {
		info, err := os.Stat(current)
		if err != nil {
			return resolved, err
		}
		if !info.IsDir() {
			return resolved, errors.New("it passes through something that is not a directory")
		}
		if len(missing) == 0 && resolved.self == nil {
			resolved.self = info
		}
		resolved.chain = append(resolved.chain, info)
		parent := filepath.Dir(current)
		if parent == current {
			return resolved, nil
		}
		current = parent
	}
}

func rootsOverlap(first, second resolvedRoot) bool {
	if pathsOverlap(first.canonical, second.canonical) {
		return true
	}
	for _, pair := range [][2]resolvedRoot{{first, second}, {second, first}} {
		if pair[0].self == nil {
			continue
		}
		for _, ancestor := range pair[1].chain {
			if os.SameFile(pair[0].self, ancestor) {
				return true
			}
		}
	}
	return false
}

func pathsOverlap(first, second string) bool {
	first, second = filepath.Clean(first), filepath.Clean(second)
	if first == second {
		return true
	}
	for _, pair := range [][2]string{{first, second}, {second, first}} {
		relative, err := filepath.Rel(pair[0], pair[1])
		if err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

func originOnly(parsed *url.URL) error {
	switch {
	case parsed.User != nil:
		return errors.New("must not contain credentials")
	case parsed.Path != "" && parsed.Path != "/":
		return errors.New("must not contain a path")
	case parsed.RawQuery != "" || parsed.ForceQuery:
		return errors.New("must not contain a query")
	case parsed.Fragment != "":
		return errors.New("must not contain a fragment")
	}
	return nil
}

func publicOrigin(value string) (origin.Origin, error) {
	if value == "" {
		return origin.Origin{}, nil
	}
	shown := redacted(value)
	parsed, err := url.Parse(value)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return origin.Origin{}, fmt.Errorf("%q must be an http:// or https:// origin, such as https://lantern.example.org", shown)
	}
	if err := originOnly(parsed); err != nil {
		return origin.Origin{}, fmt.Errorf("%q: %w", shown, err)
	}
	canonical, err := origin.Canonical(parsed.Scheme, parsed.Host)
	if err != nil {
		return origin.Origin{}, fmt.Errorf("%q: %w", shown, err)
	}
	return canonical, nil
}

func singleSignOnOrigin(redirect string, public origin.Origin) (origin.Origin, error) {
	if redirect == "" {
		return origin.Origin{}, nil
	}
	parsed, err := url.Parse(redirect)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return origin.Origin{}, errors.New("must be an absolute http(s) URL")
	}
	callback, err := origin.Canonical(parsed.Scheme, parsed.Host)
	if err != nil {
		return origin.Origin{}, errors.New("must have a valid http(s) origin")
	}
	if callback != public {
		return origin.Origin{}, errors.New("callback origin must match LANTERN_PUBLIC_URL")
	}
	return callback, nil
}

func trustedProxies(value string) ([]netip.Prefix, error) {
	if value == "" {
		return nil, nil
	}
	var prefixes []netip.Prefix
	for _, entry := range strings.Split(value, ",") {
		entry = strings.TrimSpace(entry)
		prefix, err := netip.ParsePrefix(entry)
		if err != nil {
			return nil, fmt.Errorf("%q is not a CIDR range such as 127.0.0.1/32 or 172.16.0.0/12", entry)
		}
		if prefix != prefix.Masked() {
			return nil, fmt.Errorf("%q has bits set outside its mask; write %s", entry, prefix.Masked())
		}
		if prefix.Addr().Is4In6() {
			prefix = netip.PrefixFrom(prefix.Addr().Unmap(), prefix.Bits()-96)
		}
		if prefix.Bits() == 0 {
			return nil, fmt.Errorf("%q trusts every address; list only the reverse proxy's own address or network. A trusted proxy must itself overwrite X-Forwarded-Proto on every request, because lanternd believes the scheme it sends", entry)
		}
		prefixes = append(prefixes, prefix)
	}
	return prefixes, nil
}

var digits = regexp.MustCompile(`^[0-9]{1,15}$`)

func byteCount(value string) (int64, error) {
	if !digits.MatchString(value) {
		return 0, fmt.Errorf("%q must be a whole number of bytes", value)
	}
	count, err := strconv.ParseInt(value, 10, 64)
	if err != nil || count < 1 {
		return 0, fmt.Errorf("%q must be at least 1", value)
	}
	return count, nil
}

func boundedCount(value, unit string, minimum, maximum int) (int, error) {
	if !digits.MatchString(value) {
		return 0, fmt.Errorf("%q must be a whole number of %s", value, unit)
	}
	count, err := strconv.Atoi(value)
	if err != nil || count < minimum || count > maximum {
		return 0, fmt.Errorf("%q must be from %d to %d", value, minimum, maximum)
	}
	return count, nil
}

func connectionCount(value string) (int, error) {
	if !digits.MatchString(value) {
		return 0, fmt.Errorf("%q must be a whole number of connections", value)
	}
	count, err := strconv.Atoi(value)
	if err != nil || count < 1 || count > 100000 {
		return 0, fmt.Errorf("%q must be from 1 to 100000", value)
	}
	return count, nil
}

func requestsPerClient(value string, connections int) (int, error) {
	if !digits.MatchString(value) {
		return 0, fmt.Errorf("%q must be a whole number of requests", value)
	}
	count, err := strconv.Atoi(value)
	if err != nil || count < 1 || (connections > 0 && count > connections) {
		return 0, fmt.Errorf("%q must be from 1 to LANTERN_MAX_CONNECTIONS (%d)", value, connections)
	}
	return count, nil
}
