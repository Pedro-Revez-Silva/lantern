package main

import (
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

var topLevelTest = regexp.MustCompile(`^Test[A-Za-z0-9_]+$`)

func parseTestNames(stdout string) []string {
	var names []string
	for _, raw := range strings.Split(stdout, "\n") {
		line := strings.TrimSpace(raw)
		if topLevelTest.MatchString(line) {
			names = append(names, line)
		}
	}
	slices.Sort(names)
	return slices.Compact(names)
}

func partitionRoundRobin(items []string, shardIndex, shardCount int) ([]string, error) {
	if shardCount < 1 {
		return nil, fmt.Errorf("invalid shard count %d", shardCount)
	}
	if shardIndex < 1 || shardIndex > shardCount {
		return nil, fmt.Errorf("invalid shard index %d for count %d", shardIndex, shardCount)
	}
	sorted := slices.Clone(items)
	slices.Sort(sorted)
	var out []string
	for i, item := range sorted {
		if (i%shardCount)+1 == shardIndex {
			out = append(out, item)
		}
	}
	return out, nil
}

func buildRunPattern(names []string) (string, error) {
	if len(names) == 0 {
		return "", fmt.Errorf("empty test shard")
	}
	escaped := make([]string, len(names))
	for i, name := range names {
		escaped[i] = regexp.QuoteMeta(name)
	}
	return "^(" + strings.Join(escaped, "|") + ")$", nil
}

func main() {
	if len(os.Args) < 4 {
		fmt.Fprintf(os.Stderr, "usage: ci-go-shard <pkg> <index> <total> [--exec]\n")
		os.Exit(2)
	}
	pkg := os.Args[1]
	index, err := strconv.Atoi(os.Args[2])
	if err != nil {
		fmt.Fprintf(os.Stderr, "invalid index: %v\n", err)
		os.Exit(2)
	}
	total, err := strconv.Atoi(os.Args[3])
	if err != nil {
		fmt.Fprintf(os.Stderr, "invalid total: %v\n", err)
		os.Exit(2)
	}
	execMode := len(os.Args) > 4 && os.Args[4] == "--exec"

	out, err := exec.Command("go", "test", "-list", "^Test", pkg).Output()
	if err != nil {
		fmt.Fprintf(os.Stderr, "go test -list failed: %v\n", err)
		os.Exit(1)
	}
	all := parseTestNames(string(out))
	if len(all) == 0 {
		fmt.Fprintf(os.Stderr, "no tests found in %s\n", pkg)
		os.Exit(1)
	}
	shard, err := partitionRoundRobin(all, index, total)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%v\n", err)
		os.Exit(1)
	}
	pattern, err := buildRunPattern(shard)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%v\n", err)
		os.Exit(1)
	}
	if !execMode {
		fmt.Println(pattern)
		return
	}
	cmd := exec.Command("go", "test", "-race", "-timeout", "25m", "-run", pattern, pkg)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			os.Exit(exitErr.ExitCode())
		}
		fmt.Fprintf(os.Stderr, "go test failed: %v\n", err)
		os.Exit(1)
	}
}
