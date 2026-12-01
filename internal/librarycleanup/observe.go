package librarycleanup

import (
	"errors"
	"os"
	"strings"

	"golang.org/x/sys/unix"

	"lantern/internal/fileeffects"
)

type Location string

const (
	Matches Location = "matches"
	Missing Location = "missing"
	Changed Location = "changed"
	Unsafe  Location = "unsafe"
)

type Observation struct {
	Slot   string   `json:"slot"`
	Source Location `json:"source"`
	Staged Location `json:"staged"`
}

type PurgeObservation struct {
	Slot   string   `json:"slot"`
	Staged Location `json:"staged"`
	Links  *int     `json:"links"`
	Hold   string   `json:"hold"`
}

func stagedDirectory(item ItemKey) string {
	return itemsName + "/" + item.OperationID + "/" + item.ItemID
}

func StagedRelative(item ItemKey, slot string) string {
	return stagedDirectory(item) + "/" + slot
}

func locatedParent(root *os.File, relative string) (*os.File, string, Location, error) {
	if !validRelative(relative) {
		return nil, "", Unsafe, nil
	}
	parts := strings.Split(relative, "/")
	if len(parts) == 1 {
		fd, err := unix.FcntlInt(root.Fd(), unix.F_DUPFD_CLOEXEC, 0)
		if err != nil {
			return nil, "", "", err
		}
		return os.NewFile(uintptr(fd), root.Name()), parts[0], Matches, nil
	}
	file, err := fileeffects.OpenDirectory(root, parts[0])
	if err != nil {
		return nil, "", locationFor(err), locationError(err)
	}
	for _, name := range parts[1 : len(parts)-1] {
		next, err := fileeffects.OpenDirectory(file, name)
		file.Close()
		if err != nil {
			return nil, "", locationFor(err), locationError(err)
		}
		file = next
	}
	return file, parts[len(parts)-1], Matches, nil
}

func locationFor(err error) Location {
	switch {
	case errors.Is(err, os.ErrNotExist):
		return Missing
	case errors.Is(err, unix.ENOTDIR), errors.Is(err, unix.ELOOP):
		return Unsafe
	default:
		return ""
	}
}

func locationError(err error) error {
	if locationFor(err) != "" {
		return nil
	}
	return err
}

func observeLocation(root *os.File, relative string, expected fileeffects.Identity) (Location, error) {
	parent, name, location, err := locatedParent(root, relative)
	if err != nil || parent == nil {
		return location, err
	}
	defer parent.Close()
	stat, err := fileeffects.Entry(parent, name)
	if err != nil {
		return locationFor(err), locationError(err)
	}
	identity, regular := fileeffects.RegularIdentity(stat)
	if !regular || identity != expected {
		return Changed, nil
	}
	return Matches, nil
}

func (j *Journal) Observe(key ItemKey, check Guard) ([]Observation, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := check(); err != nil {
		return nil, err
	}
	if err := j.assertCurrent(); err != nil {
		return nil, err
	}
	item := j.history.items[key]
	if item == nil || item.intent.intent.Action != "quarantine" {
		return nil, errors.New("Quarantine intent unavailable.")
	}
	return j.observe(key, item.intent.intent.Entries, check)
}

func (j *Journal) ObservePlan(key ItemKey, entries []Entry, check Guard) ([]Observation, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := check(); err != nil {
		return nil, err
	}
	if err := j.assertCurrent(); err != nil {
		return nil, err
	}
	if !validKey(key) || !validStage(entries) {
		return nil, ErrEvidence
	}
	return j.observe(key, entries, check)
}

func (j *Journal) observe(key ItemKey, entries []Entry, check Guard) ([]Observation, error) {
	observations := make([]Observation, 0, len(entries))
	for _, entry := range entries {
		if err := check(); err != nil {
			return nil, err
		}
		source, err := observeLocation(j.source, entry.SourceRelative, entry.Identity)
		if err != nil {
			return nil, err
		}
		staged, err := observeLocation(j.root, StagedRelative(key, entry.Slot), entry.Identity)
		if err != nil {
			return nil, err
		}
		observations = append(observations, Observation{entry.Slot, source, staged})
	}
	if err := j.assertCurrent(); err != nil {
		return nil, err
	}
	return observations, check()
}

func observePurgeLocation(root *os.File, from ItemKey, entry PurgeEntry) (PurgeObservation, error) {
	parent, name, location, err := locatedParent(root, StagedRelative(from, entry.Slot))
	observation := PurgeObservation{Slot: entry.Slot, Staged: location, Hold: "missing"}
	if err != nil || parent == nil {
		if location == Unsafe {
			observation.Hold = "unsafe"
		}
		return observation, err
	}
	defer parent.Close()
	stat, err := fileeffects.Entry(parent, name)
	switch {
	case errors.Is(err, os.ErrNotExist):
		observation.Staged = Missing
	case err != nil:
		return observation, err
	default:
		links := int(stat.Nlink)
		observation.Links = &links
		identity, regular := fileeffects.RegularIdentity(stat)
		identity.Links = entry.Identity.Links
		if !regular || identity != entry.Identity {
			observation.Staged = Changed
		}
	}
	hold, err := fileeffects.Entry(parent, entry.Hold)
	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return observation, err
	case hold.Mode&unix.S_IFMT == unix.S_IFDIR:
		observation.Hold = "present"
	default:
		observation.Hold = "unsafe"
	}
	return observation, nil
}

func (j *Journal) ObservePurge(key ItemKey, check Guard) ([]PurgeObservation, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := check(); err != nil {
		return nil, err
	}
	if err := j.assertCurrent(); err != nil {
		return nil, err
	}
	item := j.history.items[key]
	if item == nil || item.intent.intent.Action != "purge" {
		return nil, errors.New("Purge intent unavailable.")
	}
	intent := item.intent.intent
	observations := make([]PurgeObservation, 0, len(intent.PurgeEntries))
	for _, entry := range intent.PurgeEntries {
		if err := check(); err != nil {
			return nil, err
		}
		observation, err := observePurgeLocation(j.root, intent.From, entry)
		if err != nil {
			return nil, err
		}
		observations = append(observations, observation)
	}
	if err := j.assertCurrent(); err != nil {
		return nil, err
	}
	return observations, check()
}
