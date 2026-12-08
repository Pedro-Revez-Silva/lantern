package media

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

var errPublishCancelled = errors.New("publication cancelled")

type archiveSimulation struct {
	options  Options
	identity string
	maximum  float64
	writer   ArchiveWriter
	stamps   int64
}

func newArchiveSimulation(t *testing.T, maximum float64) *archiveSimulation {
	t.Helper()
	root := t.TempDir()
	sim := &archiveSimulation{
		options:  Options{RecordingsRoot: filepath.Join(root, "archive"), PlaybackCacheRoot: filepath.Join(root, "vod"), LiveCacheRoot: filepath.Join(root, "live")},
		identity: "0123456789abcdef0123456789abcdef",
		maximum:  maximum,
	}
	if err := sim.writer.Initialize(sim.options, sim.identity); err != nil {
		t.Fatal(err)
	}
	return sim
}

func (s *archiveSimulation) freshUsage() (int64, error) {
	seen := map[[2]uint64]bool{}
	var total int64
	for _, directory := range []string{"assets", "staging"} {
		err := filepath.WalkDir(s.path(directory), func(path string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			var info unix.Stat_t
			if err := unix.Lstat(path, &info); err != nil {
				return err
			}
			if !seen[[2]uint64{info.Dev, info.Ino}] {
				seen[[2]uint64{info.Dev, info.Ino}] = true
				total += info.Blocks * 512
			}
			return nil
		})
		if err != nil {
			return 0, err
		}
	}
	return total, nil
}

func (s *archiveSimulation) path(parts ...string) string {
	return filepath.Join(append([]string{s.options.RecordingsRoot}, parts...)...)
}

func (s *archiveSimulation) markChanged(directory string) error {
	s.stamps++
	at := time.Unix(1_000_000_000+s.stamps, 0)
	return os.Chtimes(s.path(directory), at, at)
}

type publishOutcome struct {
	err       error
	staged    bool
	violation error
}

func (s *archiveSimulation) publish(data []byte, cancelAt int) publishOutcome {
	var outcome publishOutcome
	calls := 0
	check := func() error {
		calls++
		if calls == 2 {
			outcome.staged = true
			used, err := s.freshUsage()
			if err != nil {
				outcome.violation = err
			} else if float64(used) > s.maximum {
				outcome.violation = fmt.Errorf("the archive holds %d bytes with the new fragment staged, over the %.0f byte quota", used, s.maximum)
			}
		}
		if calls == cancelAt {
			return errPublishCancelled
		}
		return nil
	}
	outcome.err = s.writer.Publish(s.options, s.identity, s.maximum, ArchiveHash(data), data, check)
	return outcome
}

func reservationOf(data []byte) int64 {
	return int64((len(data) + 4095) / 4096 * 4096)
}

func archivePayload(rng *rand.Rand, serial int) []byte {
	data := make([]byte, 8+rng.IntN(20000))
	binary.BigEndian.PutUint64(data, uint64(serial))
	for i := 8; i < len(data); i++ {
		data[i] = byte(rng.Uint32())
	}
	return data
}

func archiveSeed(t *testing.T) uint64 {
	t.Helper()
	if text := os.Getenv("LANTERN_ARCHIVE_SEED"); text != "" {
		seed, err := strconv.ParseUint(text, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		return seed
	}
	return 20261208
}

func isArchiveFull(err error) bool {
	var refusal *Refusal
	return errors.As(err, &refusal) && refusal.Status == 507 && refusal.Message == MessageArchiveFull
}

func TestArchiveQuotaDecisionMatchesAFreshRecountUnderCancellationsAndForeignChanges(t *testing.T) {
	base := archiveSeed(t)
	counts := map[string]int{}
	for round := range uint64(8) {
		seed := base + round
		replay := fmt.Sprintf("replay with LANTERN_ARCHIVE_SEED=%d (round seed %d)", base, seed)
		rng := rand.New(rand.NewPCG(seed, seed^0x5851f42d4c957f2d))
		sim := newArchiveSimulation(t, float64(16+rng.IntN(48))*4096)
		var published [][]byte
		var leftovers []string
		for step := range 160 {
			at := fmt.Sprintf("%s, step %d", replay, step)
			switch choice := rng.IntN(10); {
			case choice < 6:
				var data []byte
				if len(published) > 0 && rng.IntN(6) == 0 {
					data = published[rng.IntN(len(published))]
				} else {
					data = archivePayload(rng, step+int(round)*1000)
				}
				duplicate := slices.ContainsFunc(published, func(p []byte) bool { return string(p) == string(data) })
				before, err := sim.freshUsage()
				if err != nil {
					t.Fatal(at, err)
				}
				cancelAt := rng.IntN(4)
				outcome := sim.publish(data, cancelAt)
				if outcome.violation != nil {
					t.Fatal(at, outcome.violation)
				}
				admit := duplicate || float64(before+reservationOf(data)) <= sim.maximum
				switch {
				case duplicate:
					counts["duplicate"]++
					if outcome.staged || outcome.err != nil && !errors.Is(outcome.err, errPublishCancelled) {
						t.Fatalf("%s: republishing an existing asset staged %v or failed %v", at, outcome.staged, outcome.err)
					}
				case !admit:
					counts["refused"]++
					if cancelAt == 1 {
						if !errors.Is(outcome.err, errPublishCancelled) {
							t.Fatalf("%s: the first check cancelled but publish returned %v", at, outcome.err)
						}
					} else if !isArchiveFull(outcome.err) || outcome.staged {
						t.Fatalf("%s: %d bytes used plus %d reserved exceed %.0f, but publish returned %v (staged %v)", at, before, reservationOf(data), sim.maximum, outcome.err, outcome.staged)
					}
				case cancelAt == 1:
					counts["cancelled-before"]++
					if !errors.Is(outcome.err, errPublishCancelled) || outcome.staged {
						t.Fatalf("%s: cancellation before staging returned %v (staged %v)", at, outcome.err, outcome.staged)
					}
				default:
					if !outcome.staged {
						t.Fatalf("%s: %d bytes used plus %d reserved fit %.0f, but publish refused with %v", at, before, reservationOf(data), sim.maximum, outcome.err)
					}
					if cancelAt == 2 {
						counts["cancelled-staged"]++
						if !errors.Is(outcome.err, errPublishCancelled) {
							t.Fatalf("%s: cancellation after staging returned %v", at, outcome.err)
						}
						break
					}
					if cancelAt == 3 {
						counts["cancelled-after-link"]++
						if !errors.Is(outcome.err, errPublishCancelled) {
							t.Fatalf("%s: cancellation after the link returned %v", at, outcome.err)
						}
					} else if outcome.err != nil {
						t.Fatalf("%s: admitted publish failed: %v", at, outcome.err)
					} else {
						counts["published"]++
					}
					stored, err := os.ReadFile(sim.path("assets", ArchiveHash(data)+".bin"))
					if err != nil || string(stored) != string(data) {
						t.Fatalf("%s: linked asset reads back %d bytes, %v", at, len(stored), err)
					}
					published = append(published, data)
				}
			case choice == 6:
				name := fmt.Sprintf("%032x.part", rng.Uint64())
				size := 1 + rng.IntN(5*4096)
				if err := os.WriteFile(sim.path("staging", name), make([]byte, size), 0o600); err != nil {
					t.Fatal(at, err)
				}
				if err := sim.markChanged("staging"); err != nil {
					t.Fatal(at, err)
				}
				leftovers = append(leftovers, name)
				counts["foreign-staging"]++
			case choice == 7 && len(published) > 0:
				index := rng.IntN(len(published))
				if err := os.Remove(sim.path("assets", ArchiveHash(published[index])+".bin")); err != nil {
					t.Fatal(at, err)
				}
				if err := sim.markChanged("assets"); err != nil {
					t.Fatal(at, err)
				}
				published = slices.Delete(published, index, index+1)
				counts["removed-asset"]++
			case len(leftovers) > 0:
				index := rng.IntN(len(leftovers))
				if err := os.Remove(sim.path("staging", leftovers[index])); err != nil {
					t.Fatal(at, err)
				}
				if err := sim.markChanged("staging"); err != nil {
					t.Fatal(at, err)
				}
				leftovers = slices.Delete(leftovers, index, index+1)
				counts["removed-staging"]++
			}
			used, err := sim.writer.Usage(sim.options, sim.identity)
			fresh, freshErr := sim.freshUsage()
			if err != nil || freshErr != nil || used != fresh {
				t.Fatalf("%s: reported usage %d (%v), recount %d (%v)", at, used, err, fresh, freshErr)
			}
		}
	}
	for _, outcome := range []string{"published", "refused", "duplicate", "cancelled-before", "cancelled-staged", "cancelled-after-link", "foreign-staging", "removed-asset", "removed-staging"} {
		if counts[outcome] == 0 {
			t.Fatalf("replay with LANTERN_ARCHIVE_SEED=%d never reached %s: %v", base, outcome, counts)
		}
	}
}

func TestConcurrentCancelledPublishesNeverPassTheArchiveQuota(t *testing.T) {
	base := archiveSeed(t)
	for round := range uint64(4) {
		seed := base + 100 + round
		replay := fmt.Sprintf("replay with LANTERN_ARCHIVE_SEED=%d (round seed %d)", base, seed)
		sim := newArchiveSimulation(t, 40*4096)
		const workers = 6
		var group sync.WaitGroup
		var mu sync.Mutex
		var failures []error
		var linked [][]byte
		admitted := 0
		for worker := range workers {
			group.Go(func() {
				rng := rand.New(rand.NewPCG(seed, uint64(worker)))
				for step := range 25 {
					data := archivePayload(rng, worker*1000+step+int(round)*100000)
					cancelAt := rng.IntN(4)
					outcome := sim.publish(data, cancelAt)
					if _, err := sim.writer.Usage(sim.options, sim.identity); err != nil {
						outcome.violation = errors.Join(outcome.violation, err)
					}
					mu.Lock()
					if outcome.violation != nil {
						failures = append(failures, fmt.Errorf("worker %d step %d: %w", worker, step, outcome.violation))
					}
					if outcome.staged {
						admitted++
					}
					switch {
					case outcome.err == nil || cancelAt == 3 && errors.Is(outcome.err, errPublishCancelled) && outcome.staged:
						linked = append(linked, data)
					case errors.Is(outcome.err, errPublishCancelled) || isArchiveFull(outcome.err):
					default:
						failures = append(failures, fmt.Errorf("worker %d step %d: unexpected %w", worker, step, outcome.err))
					}
					mu.Unlock()
				}
			})
		}
		group.Wait()
		if len(failures) > 0 {
			t.Fatal(replay, errors.Join(failures...))
		}
		if admitted == 0 || admitted == workers*25 {
			t.Fatalf("%s: %d of %d publishes were admitted; the quota was never contended", replay, admitted, workers*25)
		}
		fresh, err := sim.freshUsage()
		if err != nil || float64(fresh) > sim.maximum {
			t.Fatalf("%s: the archive ends at %d bytes (%v), quota %.0f", replay, fresh, err, sim.maximum)
		}
		for _, data := range linked {
			stored, err := os.ReadFile(sim.path("assets", ArchiveHash(data)+".bin"))
			if err != nil || string(stored) != string(data) {
				t.Fatalf("%s: a linked asset reads back %d bytes, %v", replay, len(stored), err)
			}
		}
	}
}
