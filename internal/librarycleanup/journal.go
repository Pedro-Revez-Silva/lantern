package librarycleanup

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/sys/unix"

	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
)

const (
	markerName  = ".lantern-quarantine-v1"
	journalName = "journal-v1.jsonl"
	guardName   = ".lock"
	itemsName   = "items"
)

var (
	ErrBusy          = errors.New("Another server owns this live cache. Use a separate directory.")
	ErrNeedsReview   = errors.New("Quarantine journal needs recovery before further work.")
	errOpen          = errors.New("Quarantine journal could not be opened; existing evidence was preserved.")
	errConfiguration = errors.New("Quarantine journal configuration is invalid.")
	errPrivateRoot   = errors.New("Quarantine requires a private directory without symlinks.")
	errSourceRoot    = errors.New("Quarantine must be separate and on the same filesystem as its library.")
	errProtected     = errors.New("Quarantine must be separate from all media and cache roots.")
	errForeign       = errors.New("Quarantine ownership is unknown; existing files were preserved.")
	errRootChanged   = errors.New("Quarantine directory ownership changed.")
	errMarker        = errors.New("Quarantine ownership does not match this database and library.")
	errItems         = errors.New("Quarantine item storage is invalid.")
	errJournalFile   = errors.New("Quarantine journal is invalid or exceeds its bound.")
	errJournalOwner  = errors.New("Quarantine journal changed outside its owner; it was preserved.")
	errClosing       = errors.New("Quarantine journal is closing.")
	errRecordLimit   = errors.New("Quarantine journal record limit reached; review maintenance first.")
	errSizeLimit     = errors.New("Quarantine journal size limit reached; no intent was written.")
	formerGuard      = regexp.MustCompile(`^\{"version":2,"pid":([1-9][0-9]*),"nonce":"[a-f0-9]{32}"\}[a-f0-9"}]*$`)
)

type JournalOptions struct {
	Root           string
	SourceRoot     string
	Instance       string
	Library        string
	ProtectedRoots []string
	Witness        Head
}

type Journal struct {
	mu                                      sync.Mutex
	options                                 JournalOptions
	root, source, guard, marker, items, log *os.File
	markerContent                           []byte
	logState                                unix.Stat_t
	history                                 history
	reconciled, closed, poisoned            bool
}

type Guard func() error

func OpenJournal(options JournalOptions, check Guard) (*Journal, error) {
	if !fileeffects.ValidID(options.Instance) || !libraryID.MatchString(options.Library) ||
		!absolute(options.Root) || !absolute(options.SourceRoot) {
		return nil, errConfiguration
	}
	options.Root = filepath.Clean(options.Root)
	options.SourceRoot = filepath.Clean(options.SourceRoot)
	j := &Journal{options: options, history: emptyHistory()}
	if err := j.open(check); err != nil {
		return nil, errors.Join(err, j.Close())
	}
	return j, nil
}

func absolute(path string) bool {
	return filepath.IsAbs(path) && !strings.ContainsRune(path, 0)
}

func contains(root, path string) bool {
	relative, err := filepath.Rel(root, path)
	return err == nil && relative != ".." && !strings.HasPrefix(relative, "../")
}

func openAbsolute(path string) (*os.File, error) {
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), "/")
	for name := range strings.SplitSeq(strings.TrimPrefix(path, "/"), "/") {
		if name == "" {
			continue
		}
		next, err := fileeffects.OpenDirectory(file, name)
		file.Close()
		if err != nil {
			return nil, err
		}
		file = next
	}
	return file, nil
}

func checkPath(path string, file *os.File, private bool) (unix.Stat_t, error) {
	var named unix.Stat_t
	observed, err := fileeffects.Descriptor(file)
	if err != nil || unix.Lstat(path, &named) != nil || named.Mode&unix.S_IFMT != unix.S_IFDIR ||
		observed.Dev != named.Dev || observed.Ino != named.Ino || private && named.Mode&0o077 != 0 {
		return unix.Stat_t{}, fileeffects.ErrUnsafe
	}
	if real, err := filepath.EvalSymlinks(path); err != nil || real != path {
		return unix.Stat_t{}, fileeffects.ErrUnsafe
	}
	return observed, nil
}

func (j *Journal) open(check Guard) error {
	if err := check(); err != nil {
		return err
	}
	var err error
	j.root, err = openAbsolute(j.options.Root)
	if err != nil {
		return errPrivateRoot
	}
	root, err := checkPath(j.options.Root, j.root, true)
	if err != nil {
		return errPrivateRoot
	}
	j.source, err = openAbsolute(j.options.SourceRoot)
	if err != nil {
		return errSourceRoot
	}
	source, err := checkPath(j.options.SourceRoot, j.source, false)
	if err != nil || source.Dev != root.Dev {
		return errSourceRoot
	}
	for _, path := range append([]string{j.options.SourceRoot}, j.options.ProtectedRoots...) {
		if !absolute(path) {
			return errConfiguration
		}
		real, err := filepath.EvalSymlinks(path)
		if err != nil {
			real = filepath.Clean(path)
		}
		if contains(real, j.options.Root) || contains(j.options.Root, real) {
			return errProtected
		}
	}
	if _, err := j.layoutNames(); err != nil {
		return err
	}
	if err := check(); err != nil {
		return err
	}
	if err := j.lock(); err != nil {
		return err
	}
	known, err := j.layoutNames()
	if err != nil {
		return err
	}
	if err := j.openMarker(root.Dev, known); err != nil {
		return err
	}
	if err := j.checkRoot(); err != nil {
		return err
	}
	if err := unix.Mkdirat(int(j.root.Fd()), itemsName, 0o700); err != nil && !errors.Is(err, unix.EEXIST) {
		return errOpen
	}
	j.items, err = fileeffects.OpenDirectory(j.root, itemsName)
	if err != nil || checkDirectoryEntry(j.root, j.items, itemsName) != nil {
		return errItems
	}
	j.log, err = fileeffects.OpenAppendJournal(j.root, journalName)
	if err != nil {
		return errOpen
	}
	j.logState, err = fileeffects.Descriptor(j.log)
	if err != nil || !regular(j.logState) || j.logState.Mode&0o077 != 0 || j.logState.Size > bounds.Bytes {
		return errJournalFile
	}
	data, err := fileeffects.ReadStable(j.root, journalName, bounds.Bytes, true)
	if err != nil || int64(len(data)) != j.logState.Size {
		return errors.New("Quarantine journal changed while opening.")
	}
	if err := j.history.read(data, j.options.Instance, j.options.Library); err != nil {
		return err
	}
	witness := j.options.Witness
	if witness.Sequence < 0 || witness.Sequence >= len(j.history.hashes) || j.history.hashes[witness.Sequence] != witness.Hash {
		return ErrWitness
	}
	j.reconciled = witness == j.history.head()
	if j.log.Sync() != nil || j.root.Sync() != nil {
		return errOpen
	}
	if err := j.assertCurrent(); err != nil {
		return err
	}
	return check()
}

func (j *Journal) layoutNames() (bool, error) {
	if _, err := j.root.Seek(0, 0); err != nil {
		return false, errOpen
	}
	names, err := j.root.Readdirnames(5)
	if err != nil && !errors.Is(err, io.EOF) {
		return false, errOpen
	}
	known := slices.Contains(names, markerName)
	for _, name := range names {
		switch name {
		case guardName, markerName:
		case journalName, itemsName:
			if !known {
				return false, errForeign
			}
		default:
			return false, errForeign
		}
	}
	return known, nil
}

func (j *Journal) lock() error {
	guard, err := fileeffects.OpenGuard(j.root, guardName)
	if err != nil {
		return errors.New("Live cache ownership could not be verified.")
	}
	j.guard = guard
	if _, err := j.guardState(); err != nil {
		return err
	}
	if err := unix.Flock(int(j.guard.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		if errors.Is(err, unix.EWOULDBLOCK) {
			return ErrBusy
		}
		return errOpen
	}
	data, err := fileeffects.ReadStable(j.root, guardName, 4096, false)
	held, heldErr := j.guardState()
	if err != nil || heldErr != nil || int64(len(data)) != held.Size {
		return errors.New("Live cache ownership could not be verified.")
	}
	if len(data) == 0 {
		return nil
	}
	match := formerGuard.FindSubmatch(data)
	if match == nil {
		return errors.New("The live cache lock is invalid.")
	}
	pid, err := strconv.ParseUint(string(match[1]), 10, 53)
	if err != nil || pid == 0 || j.guard.Truncate(0) != nil || j.guard.Sync() != nil {
		return errors.New("The live cache lock is invalid.")
	}
	_, err = j.guardState()
	return err
}

func (j *Journal) openMarker(device uint64, known bool) error {
	marker, err := jsjson.Marshal(struct {
		Format   string `json:"format"`
		Instance string `json:"instance"`
		Library  string `json:"library"`
		Device   string `json:"device"`
	}{FormatV1, j.options.Instance, j.options.Library, strconv.FormatUint(device, 10)})
	if err != nil {
		return errOpen
	}
	j.markerContent = append(marker, '\n')
	if !known {
		file, err := fileeffects.CreatePrivate(j.root, markerName)
		if err != nil {
			return errOpen
		}
		write := fileeffects.AppendSynced(file, j.markerContent)
		if errors.Join(write, file.Close()) != nil || j.root.Sync() != nil {
			return errOpen
		}
	}
	j.marker, err = fileeffects.OpenRead(j.root, markerName)
	if err != nil {
		return errMarker
	}
	return nil
}

func regular(s unix.Stat_t) bool {
	return s.Mode&unix.S_IFMT == unix.S_IFREG && s.Nlink == 1
}

func sameFile(a, b unix.Stat_t) bool {
	return a.Dev == b.Dev && a.Ino == b.Ino && a.Mode == b.Mode
}

func sameState(a, b unix.Stat_t) bool {
	return sameFile(a, b) && a.Size == b.Size && a.Mtim == b.Mtim && a.Ctim == b.Ctim && a.Nlink == b.Nlink
}

func checkedEntry(parent, file *os.File, name string) (unix.Stat_t, error) {
	held, err := fileeffects.Descriptor(file)
	if err != nil {
		return unix.Stat_t{}, err
	}
	named, err := fileeffects.Entry(parent, name)
	if err != nil || !sameState(held, named) {
		return unix.Stat_t{}, fileeffects.ErrUnsafe
	}
	return held, nil
}

func checkDirectoryEntry(parent, file *os.File, name string) error {
	observed, err := checkedEntry(parent, file, name)
	if err != nil || observed.Mode&unix.S_IFMT != unix.S_IFDIR || observed.Mode&0o077 != 0 {
		return errItems
	}
	return nil
}

func (j *Journal) guardState() (unix.Stat_t, error) {
	held, err := checkedEntry(j.root, j.guard, guardName)
	if err != nil || !regular(held) || held.Size > 4096 {
		return held, errors.New("Live cache ownership could not be verified.")
	}
	return held, nil
}

func (j *Journal) checkRoot() error {
	if _, err := j.guardState(); err != nil {
		return err
	}
	if _, err := checkPath(j.options.Root, j.root, true); err != nil {
		return errRootChanged
	}
	if _, err := checkPath(j.options.SourceRoot, j.source, false); err != nil {
		return errSourceRoot
	}
	marker, err := checkedEntry(j.root, j.marker, markerName)
	if err != nil || !regular(marker) {
		return errMarker
	}
	content, err := fileeffects.ReadStable(j.root, markerName, 4096, true)
	if err != nil || !bytes.Equal(content, j.markerContent) {
		return errMarker
	}
	after, err := checkedEntry(j.root, j.marker, markerName)
	if err != nil || !sameState(marker, after) {
		return errMarker
	}
	return nil
}

func (j *Journal) assertCurrent() error {
	if j.closed || j.poisoned {
		return ErrNeedsReview
	}
	if err := j.checkRoot(); err != nil {
		return err
	}
	if err := checkDirectoryEntry(j.root, j.items, itemsName); err != nil {
		return err
	}
	actual, err := checkedEntry(j.root, j.log, journalName)
	if err != nil || !sameState(actual, j.logState) {
		return errJournalOwner
	}
	return nil
}

func (j *Journal) Head() (Head, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.closed || j.poisoned {
		return Head{}, ErrNeedsReview
	}
	return j.history.head(), nil
}

func (j *Journal) Verify() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.assertCurrent()
}

func (j *Journal) AcceptReconciledHead(expected Head, check Guard) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := check(); err != nil {
		return err
	}
	if err := j.assertCurrent(); err != nil {
		return err
	}
	if expected != j.history.head() {
		return ErrReconcileChange
	}
	if err := check(); err != nil {
		return err
	}
	j.reconciled = true
	return nil
}

func (j *Journal) EffectLease(check Guard) (*os.File, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.closed {
		return nil, errClosing
	}
	if err := check(); err != nil {
		return nil, err
	}
	if err := j.assertCurrent(); err != nil {
		return nil, err
	}
	stat, err := j.guardState()
	if err != nil || stat.Size != 0 || stat.Mode&0o077 != 0 {
		return nil, fileeffects.ErrUnsafe
	}
	if err := check(); err != nil {
		return nil, err
	}
	fd, err := unix.FcntlInt(j.guard.Fd(), unix.F_DUPFD_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), guardName), nil
}

func (j *Journal) WriteIntent(intent Intent, expected Head, at int64, check Guard) (Head, bool, error) {
	record, err := makeIntent(intent)
	if err != nil {
		return Head{}, false, err
	}
	return j.append(record, expected, at, check)
}

func (j *Journal) WriteOutcome(outcome Outcome, expected Head, at int64, check Guard) (Head, bool, error) {
	record, err := makeOutcome(outcome)
	if err != nil {
		return Head{}, false, err
	}
	return j.append(record, expected, at, check)
}

func (j *Journal) WriteReceipt(receipt Receipt, expected Head, at int64, check Guard) (Head, bool, error) {
	record, err := makeReceipt(receipt)
	if err != nil {
		return Head{}, false, err
	}
	return j.append(record, expected, at, check)
}

func (j *Journal) append(next record, expected Head, at int64, check Guard) (Head, bool, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.closed {
		return Head{}, false, errClosing
	}
	if err := check(); err != nil {
		return Head{}, false, err
	}
	if err := j.assertCurrent(); err != nil {
		return Head{}, false, err
	}
	if expected.Sequence < 0 || !fileeffects.ValidHash(expected.Hash) || at < 0 || at > maxSafe {
		return Head{}, false, ErrEvidence
	}
	var err error
	next.raw, err = jsjson.Marshal(next.payload)
	if err != nil {
		return Head{}, false, err
	}
	if prior, err := j.history.validate(next); err != nil || prior.kind != "" {
		return prior.head, prior.kind != "", err
	}
	if !j.reconciled {
		return Head{}, false, ErrAhead
	}
	head := j.history.head()
	if expected != head {
		return Head{}, false, ErrHeadChanged
	}
	if head.Sequence >= bounds.Records {
		return Head{}, false, errRecordLimit
	}
	body := journalBody{j.history.format(next), head.Sequence + 1, head.Hash, j.options.Instance, j.options.Library, at, next.payload}
	encoded, err := jsjson.Marshal(body)
	if err != nil {
		return Head{}, false, err
	}
	next.head, next.at = Head{body.Sequence, fileeffects.Digest(encoded)}, at
	line, err := jsjson.Marshal(journalRecord{body, next.head.Hash})
	if err != nil {
		return Head{}, false, err
	}
	line = append(line, '\n')
	if len(line) > bounds.Line || int64(len(line))+j.logState.Size > bounds.Bytes {
		return Head{}, false, errSizeLimit
	}
	if err := check(); err != nil {
		return Head{}, false, err
	}
	if err := fileeffects.AppendSynced(j.log, line); err != nil {
		j.poisoned = true
		return Head{}, false, err
	}
	stat, err := fileeffects.Descriptor(j.log)
	if err != nil || !sameFile(j.logState, stat) || stat.Size != j.logState.Size+int64(len(line)) {
		j.poisoned = true
		return Head{}, false, errJournalOwner
	}
	j.logState = stat
	if err := j.assertCurrent(); err != nil {
		j.poisoned = true
		return Head{}, false, err
	}
	j.history.accept(next)
	return next.head, false, check()
}

func (j *Journal) Items() ([]Item, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.closed || j.poisoned {
		return nil, ErrNeedsReview
	}
	entries := make([]Item, 0, len(j.history.keys))
	for _, key := range j.history.keys {
		item := j.history.items[key]
		view := Item{Intent: item.intent.intent, Removed: []string{}, At: item.intent.at, Sequence: item.intent.head.Sequence}
		view.Intent.Entries = slices.Clone(view.Intent.Entries)
		view.Intent.PurgeEntries = slices.Clone(view.Intent.PurgeEntries)
		if item.outcome != nil {
			outcome := item.outcome.outcome
			view.Outcome = &outcome
			view.Sequence = max(view.Sequence, item.outcome.head.Sequence)
		}
		for slot, receipt := range item.receipts {
			view.Removed = append(view.Removed, slot)
			view.Sequence = max(view.Sequence, receipt.head.Sequence)
		}
		slices.Sort(view.Removed)
		entries = append(entries, view)
	}
	return entries, nil
}

func (j *Journal) Close() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.closed {
		return nil
	}
	j.closed = true
	var errorsFound []error
	for _, file := range []*os.File{j.log, j.items, j.marker, j.guard, j.source, j.root} {
		if file != nil {
			errorsFound = append(errorsFound, file.Close())
		}
	}
	return errors.Join(errorsFound...)
}
