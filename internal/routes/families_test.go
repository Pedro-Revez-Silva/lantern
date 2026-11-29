package routes

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
)

const nodeSource = "../../src/server"

var limiterCall = regexp.MustCompile("(?s)(\\brateLimit|\\broute\\.limit|\\bcontext\\.limit)\\(\\s*(`[^`]*`|'[^']*')\\s*(?:,\\s*([^)]*?))?\\s*\\)")

type limiterSite struct {
	file    string
	line    int
	key     string
	limit   string
	context string
}

func indentOf(line string) int {
	return len(line) - len(strings.TrimLeft(line, " "))
}

func enclosing(lines []string, at int, prefix string) []string {
	var chain []string
	if own := strings.TrimSpace(prefix); strings.Contains(own, "if (") {
		chain = append(chain, own)
	}
	level := indentOf(lines[at])
	for i := at - 1; i >= 0 && level > 0; i-- {
		line := lines[i]
		if strings.TrimSpace(line) == "" || indentOf(line) >= level {
			continue
		}
		level = indentOf(line)
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "if (") || strings.HasPrefix(trimmed, "} else if (") || strings.HasPrefix(trimmed, "else if (") || strings.Contains(trimmed, "function ") {
			chain = append(chain, trimmed)
		}
	}
	return chain
}

func nodeLimiterSites(t *testing.T) []limiterSite {
	t.Helper()
	var sites []limiterSite
	err := filepath.WalkDir(nodeSource, func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.HasSuffix(path, ".ts") || strings.HasSuffix(path, ".test.ts") {
			return err
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		text := string(raw)
		lines := strings.Split(text, "\n")
		name, _ := filepath.Rel(nodeSource, path)
		for _, m := range limiterCall.FindAllStringSubmatchIndex(text, -1) {
			line := strings.Count(text[:m[0]], "\n")
			start := strings.LastIndex(text[:m[0]], "\n") + 1
			limit := "10"
			if m[6] >= 0 {
				limit = strings.Join(strings.Fields(text[m[6]:m[7]]), " ")
			}
			chain := enclosing(lines, line, text[start:m[0]])
			if name == "http.ts" && len(chain) > 0 && strings.HasPrefix(chain[len(chain)-1], "async function handleApiRequest(") {
				chain = chain[:len(chain)-1]
			}
			sites = append(sites, limiterSite{file: name, line: line + 1, key: text[m[4]+1 : m[5]-1], limit: limit, context: name + ": " + strings.Join(chain, " / ")})
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(sites) < 50 {
		t.Fatalf("found only %d limiter calls in %s; the scanner no longer understands the Node source", len(sites), nodeSource)
	}
	return sites
}

func literalPrefix(key string) string {
	if at := strings.Index(key, "${"); at >= 0 {
		return key[:at]
	}
	return key
}

func TestEveryNodeRouteOfAGoFamilyIsListed(t *testing.T) {
	sites := nodeLimiterSites(t)
	for _, family := range rateFamilies {
		var found []string
		for _, site := range sites {
			if literalPrefix(site.key) != family.Bucket {
				continue
			}
			found = append(found, site.context)
			if site.limit != strconv.Itoa(family.Limit) {
				t.Errorf("%s:%d counts %s with limit %s; the family says %d", site.file, site.line, site.key, site.limit, family.Limit)
			}
		}
		var listed []string
		for _, member := range family.Members {
			listed = append(listed, member.Node)
		}
		slices.Sort(found)
		slices.Sort(listed)
		if !slices.Equal(found, listed) {
			t.Errorf("family %s\nNode counts it at:\n  %s\nthe table lists:\n  %s", family.Bucket, strings.Join(found, "\n  "), strings.Join(listed, "\n  "))
		}
	}
}

func TestOnlyTheKnownModulesShareNodesLimiter(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(nodeSource, "http.ts"))
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Count(string(raw), "limit: rateLimit"); got != 2 {
		t.Fatalf("http.ts hands its limiter to %d modules; the scanner reads route.limit and context.limit for single sign-on and account setup only", got)
	}
}

func TestNodeRecognizesEveryCountedRouteFamily(t *testing.T) {
	source, err := os.ReadFile("../../scripts/serve.mjs")
	if err != nil {
		t.Fatal(err)
	}
	_, list, ok := strings.Cut(string(source), "const countedRateFamilies = new Set([")
	list, _, closed := strings.Cut(list, "])")
	if !ok || !closed {
		t.Fatal("could not find the production Node entry's rate-limit allowlist")
	}

	accepted := map[string]bool{}
	for _, match := range regexp.MustCompile("'([a-z-]+)'").FindAllStringSubmatch(list, -1) {
		accepted[match[1]] = true
	}

	keys := []string{loginFamily.Bucket, registrationFamily.Bucket, viewerFamily.Bucket, setupGlobalFamily.Bucket}
	for _, route := range All(nodeenv.Options{}) {
		for _, count := range []*api.Count{route.Count, route.ProxyCount} {
			if count != nil {
				keys = append(keys, count.Key(&api.Request{Device: "fixture"}))
			}
		}
	}
	for _, key := range keys {
		family, _, _ := strings.Cut(key, ":")
		if !accepted[family] {
			t.Errorf("the production Node entry does not accept requests counted by Go for %q", family)
		}
	}
}

func routeName(route api.Route) string {
	return route.Method + " " + route.Path
}

func TestFamilyMembersAreRoutesOfTheirGroup(t *testing.T) {
	for _, env := range []nodeenv.Options{{}, {SingleSignOnDefined: true}, {SingleSignOnDefined: true, NativeSingleSignOn: true}} {
		all := All(env)
		for _, family := range rateFamilies {
			for _, member := range family.Members {
				if member.Mode == singleSignOnMember {
					for _, route := range all {
						if route.Group == family.Group && env.SingleSignOnDefined && (route.Withheld == "") != env.NativeSingleSignOn {
							t.Errorf("%s counts %s only when single sign-on is configured, but the ownership of group %s differs from the single sign-on group", member.Node, family.Bucket, family.Group)
						}
					}
					continue
				}
				if len(member.Routes)+len(member.Counted) == 0 {
					t.Errorf("%s lists no Go route", member.Node)
				}
				counted := slices.Clone(member.Counted)
				if member.Mode == countedMember {
					counted = append(counted, member.Routes...)
				}
				for _, name := range append(slices.Clone(member.Routes), member.Counted...) {
					index := slices.IndexFunc(all, func(route api.Route) bool {
						return route.Group == family.Group && routeName(route) == name
					})
					if index < 0 {
						t.Errorf("family %s: no route %s in group %s", family.Bucket, name, family.Group)
						continue
					}
					route := all[index]
					if slices.Contains(counted, name) {
						if route.Count == nil || route.Handle != nil || route.Count.Limit != family.Limit {
							t.Errorf("%s should be counted against %s and then proxied", name, family.Bucket)
						}
					} else if route.Count != nil || route.Handle == nil {
						t.Errorf("%s should be served natively", name)
					}
				}
			}
		}
	}
}
