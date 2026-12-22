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

var runnableTarget = regexp.MustCompile(`^(Test|Fuzz)[\p{L}\p{N}_]+$`)

func parseTestNames(stdout string) []string {
	var names []string
	for _, raw := range strings.Split(stdout, "\n") {
		line := strings.TrimSpace(raw)
		if runnableTarget.MatchString(line) {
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

func verifyCompletePartition(all []string, shardCount int) error {
	seen := make(map[string]struct{}, len(all))
	for i := 1; i <= shardCount; i++ {
		part, err := partitionRoundRobin(all, i, shardCount)
		if err != nil {
			return err
		}
		for _, item := range part {
			if _, dup := seen[item]; dup {
				return fmt.Errorf("duplicate shard assignment for %s", item)
			}
			seen[item] = struct{}{}
		}
	}
	if len(seen) != len(all) {
		return fmt.Errorf("incomplete shard partition: covered %d of %d targets", len(seen), len(all))
	}
	return nil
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

	out, err := exec.Command("go", "test", "-list", ".", pkg).Output()
	if err != nil {
		fmt.Fprintf(os.Stderr, "go test -list failed: %v\n", err)
		os.Exit(1)
	}
	all := parseTestNames(string(out))
	if len(all) == 0 {
		fmt.Fprintf(os.Stderr, "no tests found in %s\n", pkg)
		os.Exit(1)
	}
	if err := verifyCompletePartition(all, total); err != nil {
		fmt.Fprintf(os.Stderr, "%v\n", err)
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
