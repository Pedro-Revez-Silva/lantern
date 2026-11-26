package api

import (
	"sync"
	"time"
)

const (
	rateWindowMillis   = 60000
	rateSweepThreshold = 5000
	DefaultRateMaximum = 10
)

type bucket struct {
	count   int
	expires int64
}

type RateLimiter struct {
	mu      sync.Mutex
	clock   func() time.Time
	buckets map[string]*bucket
}

func NewRateLimiter(clock func() time.Time) *RateLimiter {
	return &RateLimiter{clock: clock, buckets: map[string]*bucket{}}
}

func (l *RateLimiter) Hit(key string, maximum int) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.clock().UnixMilli()
	if len(l.buckets) > rateSweepThreshold {
		for name, entry := range l.buckets {
			if entry.expires < now {
				delete(l.buckets, name)
			}
		}
	}
	entry := l.buckets[key]
	if entry == nil || entry.expires < now {
		l.buckets[key] = &bucket{count: 1, expires: now + rateWindowMillis}
		return nil
	}
	entry.count++
	if entry.count > maximum {
		return Fail(429, MessageTooManyAttempts)
	}
	return nil
}

func (l *RateLimiter) size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.buckets)
}
