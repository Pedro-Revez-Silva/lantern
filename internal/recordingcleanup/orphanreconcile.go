package recordingcleanup

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"slices"
	"strings"

	"golang.org/x/sys/unix"

	"lantern/internal/fileeffects"
)

type OrphanObservation struct {
	JournalItem
	Outcome  string `json:"outcome"`
	Location string `json:"location"`
}

func (a *Archive) OrphanLocation(item JournalItem) string {
	seen, err := a.observe(item)
	if err != nil || seen.hasHold || seen.foreign {
		return "unknown"
	}
	switch {
	case seen.exactSlot && !seen.hasAsset:
		return "private"
	case seen.exactSlot && !seen.exactAsset:
		return "both"
	case !seen.hasSlot && seen.exactAsset:
		return "published"
	case seen.hasItemDir:
		return "unknown"
	default:
		return "missing"
	}
}

func (a *Archive) RecoverOrphanMoves(operation, action string, from *string, items []JournalItem) ([]OrphanObservation, error) {
	state, err := a.ReadJournal(operation, OrphanFormat)
	if err != nil && len(items) == 0 {
		return nil, err
	}
	if err == nil {
		begin, ok := state.Begin.(*OrphanBegin)
		if !ok {
			return nil, errJournal
		}
		if len(items) == 0 {
			items, action = begin.Items, begin.Action
		} else if action != begin.Action || !sameJournalItems(items, begin.Items) ||
			(from == nil) != (begin.From == nil) || from != nil && *from != *begin.From {
			err = errJournal
		}
	}
	out := make([]OrphanObservation, 0, len(items))
	for _, item := range items {
		observed := OrphanObservation{JournalItem: item, Outcome: "unknown", Location: a.OrphanLocation(item)}
		switch {
		case errors.Is(err, os.ErrNotExist):
			observed.Outcome = "not-moved"
		case err != nil:
		case state.Receipts[item.Hash] != "":
			observed.Outcome = state.Receipts[item.Hash]
		case !state.Intents[item.Hash]:
			observed.Outcome = "not-moved"
		}
		if observed.Outcome == "not-moved" && action == "stage" && observed.Location != "published" {
			observed.Outcome = "unknown"
			if observed.Location == "missing" {
				observed.Outcome = "missing"
			}
		}
		out = append(out, observed)
	}
	return out, nil
}

func (a *Archive) UnknownOrphanJournals(known func(string) (bool, error)) ([]*JournalState, bool, error) {
	return a.UnknownOrphanJournalStates(OrphanFormat, known)
}

func (a *Archive) UnknownOrphanJournalStates(wanted JournalFormat, known func(string) (bool, error)) ([]*JournalState, bool, error) {
	out := []*JournalState{}
	if err := a.Check(); err != nil || a.journal == nil {
		return out, false, err
	}
	names, err := directoryNames(a.journal, 4097)
	if err != nil {
		return nil, false, err
	}
	more := len(names) == 4097
	for _, name := range names[:min(4096, len(names))] {
		operation, found := strings.CutSuffix(name, ".jsonl")
		if !found || !fileeffects.ValidID(operation) {
			return nil, false, ErrLayout
		}
		isKnown, err := known(operation)
		if err != nil {
			return nil, false, err
		}
		if isKnown {
			continue
		}
		format, err := a.readJournalFormat(name)
		if err != nil {
			return nil, false, err
		}
		if format != wanted {
			continue
		}
		if len(out) == 32 {
			more = true
			continue
		}
		state, err := a.ReadJournal(operation, wanted)
		if err != nil {
			return nil, false, err
		}
		out = append(out, state)
	}
	slices.SortFunc(out, func(x, y *JournalState) int {
		var stageX, stageY bool
		if wanted == OrphanFormat {
			stageX, stageY = x.Begin.(*OrphanBegin).Action == "stage", y.Begin.(*OrphanBegin).Action == "stage"
		}
		switch {
		case stageX != stageY:
			if stageX {
				return -1
			}
			return 1
		case x.FirstAt != y.FirstAt:
			if x.FirstAt < y.FirstAt {
				return -1
			}
			return 1
		default:
			return strings.Compare(x.Operation, y.Operation)
		}
	})
	return out, more, nil
}

func (a *Archive) readJournalFormat(name string) (JournalFormat, error) {
	file, err := fileeffects.OpenRead(a.journal, name)
	if err != nil {
		return "", err
	}
	defer file.Close()
	info, err := fileeffects.Descriptor(file)
	if err != nil || info.Mode&unix.S_IFMT != unix.S_IFREG || info.Mode&0o077 != 0 || info.Nlink != 1 {
		return "", errJournal
	}
	var data [65536]byte
	length, err := file.Read(data[:])
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	if length == 0 {
		return "", nil
	}
	line, _, found := bytes.Cut(data[:length], []byte{'\n'})
	var header struct {
		Format JournalFormat `json:"format"`
	}
	if !found || json.Unmarshal(line, &header) != nil {
		return "", nil
	}
	return header.Format, nil
}

type OrphanArchiveBinding struct {
	Root            string `json:"root"`
	Archive         string `json:"archive"`
	DirectoryDevice string `json:"directoryDevice"`
	DirectoryInode  string `json:"directoryInode"`
	MarkerDevice    string `json:"markerDevice"`
	MarkerInode     string `json:"markerInode"`
}

func (a *Archive) OrphanBinding() (OrphanArchiveBinding, error) {
	var out OrphanArchiveBinding
	if !a.exclusive {
		return out, ErrArchiveOwnership
	}
	if err := a.Check(); err != nil {
		return out, err
	}
	root, err := inode(a.root)
	if err != nil {
		return out, err
	}
	marker, err := inode(a.marker)
	if err != nil {
		return out, err
	}
	return OrphanArchiveBinding{a.path, a.id, decimal(root.device), decimal(root.inode), decimal(marker.device), decimal(marker.inode)}, nil
}

type OrphanOwnerPlan struct {
	Archive   string        `json:"archive"`
	Operation string        `json:"operation"`
	Action    string        `json:"action"`
	From      *string       `json:"from"`
	Items     []JournalItem `json:"items"`
}

func (p OrphanOwnerPlan) Valid(claim ClaimIdentity) bool {
	if !fileeffects.ValidID(p.Archive) || !fileeffects.ValidID(p.Operation) {
		return false
	}
	switch p.Action {
	case "stage":
		return p.From == nil && validOrphanItems(p.Items, claim, p.Operation)
	case "recover", "purge":
		return p.From != nil && fileeffects.ValidID(*p.From) && *p.From != p.Operation &&
			validOrphanItems(p.Items, claim, *p.From)
	default:
		return false
	}
}

func (a *Archive) MatchesOrphanOwner(plan OrphanOwnerPlan, claim ClaimIdentity) bool {
	format := OrphanFormat
	if plan.Action == "purge" {
		format = OrphanPurgeFormat
	}
	state, err := a.ReadJournal(plan.Operation, format)
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	if err != nil {
		return false
	}
	switch begin := state.Begin.(type) {
	case *OrphanBegin:
		return begin.Action == plan.Action && begin.Claim == claim &&
			slices.Equal(begin.Items, plan.Items) && ((begin.From == nil && plan.From == nil) ||
			(begin.From != nil && plan.From != nil && *begin.From == *plan.From))
	case *OrphanPurgeBegin:
		return begin.Action == plan.Action && begin.Claim == claim &&
			plan.From != nil && begin.From == *plan.From && slices.Equal(begin.Items, plan.Items)
	default:
		return false
	}
}
