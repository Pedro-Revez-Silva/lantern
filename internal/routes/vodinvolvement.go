package routes

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

const (
	maxInvolvementRequest = 65536
	involvementClients    = 16
	involvementDeadline   = 500 * time.Millisecond
)

type involvementQuery struct {
	FileIDs    []string `json:"fileIds"`
	Paths      []string `json:"paths"`
	EpisodeIDs []string `json:"episodeIds"`
}

func (query involvementQuery) valid() bool {
	total := 0
	for _, values := range [][]string{query.FileIDs, query.Paths, query.EpisodeIDs} {
		if len(values) > 16 {
			return false
		}
		total += len(values)
		for _, value := range values {
			if value == "" || len(value) > 4096 || strings.IndexByte(value, 0) >= 0 {
				return false
			}
		}
	}
	return total > 0
}

func (query involvementQuery) matches(target playbackTarget) bool {
	episode, _ := target.episodeID.(string)
	return slices.Contains(query.FileIDs, target.fileID) || slices.Contains(query.Paths, target.path) || slices.Contains(query.EpisodeIDs, episode)
}

func (v vodRoutes) involves(now int64, query involvementQuery) bool {
	m := v.manager
	m.mu.Lock()
	defer m.mu.Unlock()
	v.ownership.mu.Lock()
	defer v.ownership.mu.Unlock()
	for _, session := range m.sessions {
		if session.dto.expiresAt < float64(now) && session.owner.reads == 0 {
			continue
		}
		if session.parts == nil {
			if query.matches(session.target) {
				return true
			}
		} else {
			_, members := session.parts.ownerResources()
			if slices.ContainsFunc(members, query.matches) {
				return true
			}
		}
	}
	for _, pending := range m.pending {
		if slices.ContainsFunc(pending, query.matches) {
			return true
		}
	}
	for owner, draining := range m.draining {
		select {
		case <-owner.settled:
		default:
			if slices.ContainsFunc(draining, query.matches) {
				return true
			}
		}
	}
	return false
}

type involvementListener struct {
	*net.UnixListener
	dir      *os.File
	name     string
	identity unix.Stat_t
}

func listenForInvolvement(path string) (*involvementListener, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || len(path) > 107 {
		return nil, errors.New("playback involvement needs a short absolute socket path")
	}
	parent := filepath.Dir(path)
	if err := os.Mkdir(parent, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	fd, err := unix.Open(parent, unix.O_DIRECTORY|unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	dir := os.NewFile(uintptr(fd), parent)
	succeeded := false
	defer func() {
		if !succeeded {
			dir.Close()
		}
	}()
	var stat unix.Stat_t
	if err := unix.Fstat(fd, &stat); err != nil {
		return nil, err
	}
	if stat.Mode&07777 != 0700 || stat.Uid != uint32(os.Geteuid()) {
		return nil, errors.New("playback involvement socket directory must belong to lanternd and have mode 0700")
	}
	if err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return nil, err
	}
	name := filepath.Base(path)
	anchored := "/proc/self/fd/" + strconv.Itoa(fd) + "/" + name
	switch err := unix.Fstatat(fd, name, &stat, unix.AT_SYMLINK_NOFOLLOW); {
	case err == nil:
		if stat.Uid != uint32(os.Geteuid()) || stat.Mode&unix.S_IFMT != unix.S_IFSOCK {
			return nil, errors.New("the configured playback involvement path is not a socket owned by lanternd")
		}
		active, err := net.DialTimeout("unix", anchored, involvementDeadline)
		if err == nil {
			active.Close()
			return nil, errors.New("a listener is already using the playback involvement socket path")
		}
		if !errors.Is(err, unix.ECONNREFUSED) {
			return nil, err
		}
		if err := unix.Unlinkat(fd, name, 0); err != nil {
			return nil, err
		}
	case !errors.Is(err, unix.ENOENT):
		return nil, err
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: anchored, Net: "unix"})
	if err != nil {
		return nil, err
	}
	listener.SetUnlinkOnClose(false)
	if err := unix.Fchmodat(fd, name, 0600, 0); err != nil {
		listener.Close()
		unix.Unlinkat(fd, name, 0)
		return nil, err
	}
	if err := unix.Fstatat(fd, name, &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		listener.Close()
		return nil, err
	}
	succeeded = true
	return &involvementListener{listener, dir, name, stat}, nil
}

func (l *involvementListener) release() {
	fd := int(l.dir.Fd())
	var stat unix.Stat_t
	if unix.Fstatat(fd, l.name, &stat, unix.AT_SYMLINK_NOFOLLOW) == nil &&
		stat.Dev == l.identity.Dev && stat.Ino == l.identity.Ino && stat.Mode&unix.S_IFMT == unix.S_IFSOCK {
		unix.Unlinkat(fd, l.name, 0)
	}
	l.dir.Close()
}

func (v vodRoutes) serveInvolvement(listener *involvementListener) {
	workers := v.kernel.Tasks()
	defer listener.release()
	var mu sync.Mutex
	active := make(map[*net.UnixConn]bool)
	defer func() {
		mu.Lock()
		for conn := range active {
			conn.Close()
		}
		mu.Unlock()
		workers.Wait()
	}()
	remove := func(conn *net.UnixConn) {
		mu.Lock()
		delete(active, conn)
		mu.Unlock()
	}
	for {
		conn, err := listener.AcceptUnix()
		if err != nil {
			return
		}
		mu.Lock()
		if len(active) == involvementClients {
			mu.Unlock()
			conn.Close()
			continue
		}
		active[conn] = true
		mu.Unlock()
		if !workers.Go(func() {
			defer remove(conn)
			v.answerInvolvement(conn)
		}) {
			remove(conn)
			conn.Close()
		}
	}
}

func (v vodRoutes) answerInvolvement(conn *net.UnixConn) {
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(involvementDeadline)); err != nil {
		return
	}
	data, err := io.ReadAll(io.LimitReader(conn, maxInvolvementRequest+1))
	if err != nil || len(data) > maxInvolvementRequest {
		return
	}
	reader := json.NewDecoder(bytes.NewReader(data))
	reader.DisallowUnknownFields()
	var query involvementQuery
	if reader.Decode(&query) != nil || reader.Decode(new(any)) != io.EOF || !query.valid() {
		return
	}
	answer := "no\n"
	if v.involves(v.kernel.Now(), query) {
		answer = "yes\n"
	}
	_, _ = io.WriteString(conn, answer)
}
