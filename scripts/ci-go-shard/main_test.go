package main

import (
	"regexp"
	"slices"
	"testing"
)

func TestParseAndPartitionRoundRobin(t *testing.T) {
	all := parseTestNames("TestZ\nTestA\nok\tlantern/internal/routes\t0.1s\nTestB\nTestA\nExampleSkip\nTestC\nTestD\n")
	wantAll := []string{"TestA", "TestB", "TestC", "TestD", "TestZ"}
	if !slices.Equal(all, wantAll) {
		t.Fatalf("got %v want %v", all, wantAll)
	}
	var combined []string
	for shard := 1; shard <= 4; shard++ {
		part, err := partitionRoundRobin(all, shard, 4)
		if err != nil {
			t.Fatal(err)
		}
		combined = append(combined, part...)
	}
	slices.Sort(combined)
	if !slices.Equal(combined, wantAll) {
		t.Fatalf("combined shards %v != %v", combined, wantAll)
	}
	if _, err := partitionRoundRobin(all, 0, 4); err == nil {
		t.Fatal("expected error for shard 0")
	}
	if _, err := partitionRoundRobin(all, 5, 4); err == nil {
		t.Fatal("expected error for shard 5")
	}
}

func TestBuildRunPatternAnchorsExactNames(t *testing.T) {
	pattern, err := buildRunPattern([]string{"TestAlpha", "TestBeta_1"})
	if err != nil {
		t.Fatal(err)
	}
	re := regexp.MustCompile(pattern)
	if !re.MatchString("TestAlpha") || !re.MatchString("TestBeta_1") {
		t.Fatalf("pattern %q did not match expected names", pattern)
	}
	if re.MatchString("TestAlphaExtra") {
		t.Fatalf("pattern %q matched longer prefix", pattern)
	}
	if _, err := buildRunPattern(nil); err == nil {
		t.Fatal("expected error for empty list")
	}
}
