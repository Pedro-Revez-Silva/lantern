package opsmetrics

import (
	"testing"
	"time"
)

func TestWindowAndTimelineObserveTheSameAttempts(t *testing.T) {
	now := time.UnixMilli(1000)
	r := New(func() time.Time { return now }, 2, 2, 16, nil, nil)
	if got := r.Snapshot()["observation"].(fields)["state"]; got != "not-started" {
		t.Fatal(got)
	}
	r.Start()
	end := r.Begin("library", true)
	r.Begin("upgrade", false)("retry")
	now = now.Add(40 * time.Millisecond)
	library := func() fields { return r.Snapshot()["jobs"].(fields)["kinds"].([]fields)[1] }
	if got := library(); got["inFlight"] != 1 || got["oldestInFlightMs"] != int64(40) {
		t.Fatal(got)
	}
	end("retry")
	end("lost")
	if got := library(); got["window"].(fields)["duration"].(fields)["p95Ms"] != int64(40) ||
		got["window"].(fields)["retryShare"] != 1.0 || got["sinceStart"].(fields)["recoveredLeases"] != 1 {
		t.Fatal(got)
	}
	now = now.Add(time.Minute)
	r.sample(now)
	got := r.Snapshot()
	last := got["timeline"].([]fields)[1]
	if last["missedBefore"] != 1 || last["attemptsFinished"] != 1 || last["attemptsRetry"] != 1 ||
		last["attemptsLost"] != 0 || got["observation"].(fields)["unclassifiedAttempts"] != 1 {
		t.Fatal(got)
	}
	now = now.Add(window)
	if got := library(); got["window"].(fields)["finished"] != 0 || got["sinceStart"].(fields)["finished"] != 1 {
		t.Fatal(got)
	}
}

func TestEvictionDropsTheEntireTimestampCohortFromTheWindow(t *testing.T) {
	now := time.UnixMilli(1000)
	r := New(func() time.Time { return now }, 2, 2, 16, nil, nil)
	r.Start()
	for range attemptCap + 1 {
		r.Begin("iptv", false)("waiting")
	}
	now = now.Add(time.Millisecond)
	r.Begin("iptv", false)("lost")
	got := r.Snapshot()
	summary := got["jobs"].(fields)["window"].(fields)
	if got["observation"].(fields)["window"].(fields)["truncated"] != true ||
		summary["finished"] != 1 || summary["outcomes"].(fields)["lost"] != 1 {
		t.Fatal(got)
	}
}
