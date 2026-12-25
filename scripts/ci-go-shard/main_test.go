package main

import (
	"regexp"
	"slices"
	"testing"
)

func TestParseAndPartitionRoundRobinIncludesFuzzAndUnicode(t *testing.T) {
	all := parseTestNames("TestZ\nFuzzDownloaderMatching\nTestA\nok\tlantern/internal/routes\t0.1s\nTestCafé\nTestA\nExampleSkip\nBenchmarkFoo\nTestC\n")
	wantAll := []string{"FuzzDownloaderMatching", "TestA", "TestC", "TestCafé", "TestZ"}
	if !slices.Equal(all, wantAll) {
		t.Fatalf("got %v want %v", all, wantAll)
	}
	if err := verifyCompletePartition(all, 4); err != nil {
		t.Fatal(err)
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
	single, err := partitionRoundRobin(all, 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(single, wantAll) {
		t.Fatalf("single shard %v != %v", single, wantAll)
	}
	if _, err := partitionRoundRobin(all, 1, 0); err == nil {
		t.Fatal("expected error for shardCount 0")
	}
	if _, err := partitionRoundRobin(all, 0, 4); err == nil {
		t.Fatal("expected error for shard 0")
	}
	if _, err := partitionRoundRobin(all, 5, 4); err == nil {
		t.Fatal("expected error for shard 5")
	}
}

func TestBuildRunPatternAnchorsExactNames(t *testing.T) {
	pattern, err := buildRunPattern([]string{"FuzzDownloaderMatching", "TestAlpha", "TestBeta_1"})
	if err != nil {
		t.Fatal(err)
	}
	re := regexp.MustCompile(pattern)
	if !re.MatchString("FuzzDownloaderMatching") || !re.MatchString("TestAlpha") || !re.MatchString("TestBeta_1") {
		t.Fatalf("pattern %q did not match expected names", pattern)
	}
	if re.MatchString("TestAlphaExtra") {
		t.Fatalf("pattern %q matched longer prefix", pattern)
	}
	if _, err := buildRunPattern(nil); err == nil {
		t.Fatal("expected error for empty list")
	}
}
