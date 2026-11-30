package livetv

import (
	"bytes"
	"encoding/binary"

	"lantern/internal/api"
)

const (
	programmeFormat    = "This channel’s programme selection needs a 188-byte MPEG transport stream. Ask the server operator to review the source."
	programmeMissing   = "The selected programme was not found in this channel’s source. An administrator must review the programme selection."
	programmeAmbiguous = "The selected programme is listed ambiguously or invalidly in this channel’s source. An administrator must review the programme selection."
	programmeChanged   = "The selected programme’s stream tables changed. Retry the channel; if this repeats, an administrator must review the programme selection."
)

type programmeSections struct {
	part []byte
	cc   int
	emit func([]byte) error
}

func (s *programmeSections) reset() {
	s.part, s.cc = nil, -1
}

func (s *programmeSections) payload(data []byte, start bool, cc int, discontinuity bool) error {
	if s.cc >= 0 && !discontinuity {
		if cc == s.cc {
			return nil
		}
		if cc != (s.cc+1)&15 {
			s.part = nil
		}
	}
	s.cc = cc
	if !start {
		if s.part != nil {
			_, err := s.append(data)
			return err
		}
		return nil
	}
	if len(data) == 0 || 1+int(data[0]) > len(data) {
		s.part = nil
		return nil
	}
	pointer := 1 + int(data[0])
	if s.part != nil {
		if _, err := s.append(data[1:pointer]); err != nil {
			return err
		}
	}
	s.part = nil
	data = data[pointer:]
	for len(data) > 0 && data[0] != 0xff {
		s.part = make([]byte, 0, 1024)
		consumed, err := s.append(data)
		if err != nil || consumed < 0 || s.part != nil {
			return err
		}
		data = data[consumed:]
	}
	return nil
}

func (s *programmeSections) append(data []byte) (int, error) {
	header := min(max(0, 3-len(s.part)), len(data))
	s.part = append(s.part, data[:header]...)
	if len(s.part) < 3 {
		return header, nil
	}
	field := binary.BigEndian.Uint16(s.part[1:])
	total := 3 + int(field&0x0fff)
	if field&0x0c00 != 0 || total < 12 || total > 1024 {
		s.part = nil
		return -1, nil
	}
	read := min(total-len(s.part), len(data)-header)
	s.part = append(s.part, data[header:header+read]...)
	if len(s.part) == total {
		section := s.part
		s.part = nil
		return header + read, s.emit(section)
	}
	return header + read, nil
}

type programmePATEntry struct {
	number, pid uint16
}

type programmePAT struct {
	version, last byte
	tsid          uint16
	parts         map[byte][]programmePATEntry
}

type programmeBinding struct {
	tsid, pmt          uint16
	pids               map[uint16]bool
	streams            map[uint16]bool
	canonical, section []byte
}

type ProgrammeFilter struct {
	programme  uint16
	synced     bool
	carry, out []byte
	failure    error
	pat, pmt   programmeSections
	table      programmePAT
	latest     []programmePATEntry
	latestTSID uint16
	candidate  uint16
	bound      *programmeBinding
	counters   map[uint16]byte
}

func NewProgrammeFilter(programme int) *ProgrammeFilter {
	f := &ProgrammeFilter{programme: uint16(programme), counters: map[uint16]byte{}}
	f.pat = programmeSections{cc: -1, emit: f.onPAT}
	f.pmt = programmeSections{cc: -1, emit: f.onPMT}
	return f
}

func programmeUsablePID(pid uint16) bool {
	return pid >= 0x10 && pid <= 0x1ffe
}

func programmeValidSection(section []byte, table byte) bool {
	return section[0] == table && section[1]&0x80 != 0 && section[5]&1 != 0 && mpegCRC32(section) == 0
}

func (f *ProgrammeFilter) RequireLocked() error {
	if f.failure != nil {
		return f.failure
	}
	if f.bound == nil {
		f.failure = api.Fail(502, programmeMissing)
	}
	return f.failure
}

func (f *ProgrammeFilter) containsStream(pid int64) bool {
	return f.bound != nil && pid >= 0 && pid <= 0x1ffe && f.bound.streams[uint16(pid)]
}

func (f *ProgrammeFilter) Push(chunk []byte) ([]byte, error) {
	if f.failure != nil {
		return nil, f.failure
	}
	data := chunk
	if len(f.carry) != 0 {
		data = append(f.carry, chunk...)
	}
	if !f.synced {
		if len(data) < transportPacket*5 {
			f.carry = bytes.Clone(data)
			return nil, nil
		}
		aligned := -1
		for i := 0; i < transportPacket; i++ {
			if data[i] == 0x47 && data[i+transportPacket] == 0x47 && data[i+2*transportPacket] == 0x47 &&
				data[i+3*transportPacket] == 0x47 && data[i+4*transportPacket] == 0x47 {
				aligned = i
				break
			}
		}
		if aligned < 0 {
			f.failure = api.Fail(502, programmeFormat)
			return nil, f.failure
		}
		data, f.synced = data[aligned:], true
	}
	for len(data) >= transportPacket {
		if err := f.packet(data[:transportPacket]); err != nil {
			f.failure, f.out = err, nil
			return nil, err
		}
		data = data[transportPacket:]
	}
	f.carry = bytes.Clone(data)
	out := f.out
	f.out = nil
	return out, nil
}

func (f *ProgrammeFilter) packet(p []byte) error {
	if p[0] != 0x47 {
		return api.Fail(502, programmeChanged)
	}
	control := (p[3] >> 4) & 3
	if p[1]&0x80 != 0 || control == 0 {
		return nil
	}
	pid := uint16(p[1]&31)<<8 | uint16(p[2])
	section := (*programmeSections)(nil)
	if pid == 0 {
		section = &f.pat
	} else if pid == f.candidate {
		section = &f.pmt
	}
	offset, discontinuity := 4, false
	if control&2 != 0 {
		length := int(p[4])
		if control == 2 && length != 183 || control == 3 && length > 182 {
			if section != nil {
				section.reset()
			}
			return nil
		}
		offset, discontinuity = 5+length, length > 0 && p[5]&0x80 != 0
	}
	if section != nil {
		if control&1 != 0 {
			return section.payload(p[offset:], p[1]&0x40 != 0, int(p[3]&15), discontinuity)
		}
		return nil
	}
	if f.bound != nil && f.bound.pids[pid] {
		f.out = append(f.out, p...)
	}
	return nil
}

func (f *ProgrammeFilter) collides(binding *programmeBinding) bool {
	for _, entry := range f.latest {
		if entry.number != f.programme && binding.pids[entry.pid] {
			return true
		}
	}
	return false
}

func (f *ProgrammeFilter) onPAT(section []byte) error {
	if !programmeValidSection(section, 0x00) || (len(section)-12)%4 != 0 || section[6] > section[7] {
		return nil
	}
	tsid, version, number, last := binary.BigEndian.Uint16(section[3:]), (section[5]>>1)&31, section[6], section[7]
	table := &f.table
	if table.parts == nil || table.version != version || table.tsid != tsid || table.last != last {
		*table = programmePAT{version: version, tsid: tsid, last: last, parts: map[byte][]programmePATEntry{}}
	}
	var entries []programmePATEntry
	for i := 8; i < len(section)-4; i += 4 {
		entries = append(entries, programmePATEntry{binary.BigEndian.Uint16(section[i:]), binary.BigEndian.Uint16(section[i+2:]) & 0x1fff})
	}
	table.parts[number] = entries
	if len(table.parts) != int(last)+1 {
		return nil
	}
	f.latest = f.latest[:0]
	for i := 0; i <= int(last); i++ {
		f.latest = append(f.latest, table.parts[byte(i)]...)
	}
	clear(table.parts)
	f.latestTSID = tsid
	var own int
	var pid uint16
	for _, entry := range f.latest {
		if entry.number == f.programme {
			own++
			pid = entry.pid
		}
	}
	if f.bound != nil {
		if own != 1 || pid != f.bound.pmt || tsid != f.bound.tsid || f.collides(f.bound) {
			return api.Fail(502, programmeChanged)
		}
		f.emitTables()
		return nil
	}
	if own > 1 || own == 1 && !programmeUsablePID(pid) {
		return api.Fail(502, programmeChanged)
	}
	if f.candidate != pid {
		f.candidate = pid
		f.pmt.reset()
	}
	return nil
}

func (f *ProgrammeFilter) onPMT(section []byte) error {
	if !programmeValidSection(section, 0x02) || binary.BigEndian.Uint16(section[3:]) != f.programme ||
		len(section) < 16 || section[6] != 0 || section[7] != 0 {
		return nil
	}
	end := len(section) - 4
	pcr := binary.BigEndian.Uint16(section[8:]) & 0x1fff
	field := binary.BigEndian.Uint16(section[10:])
	cursor := 12 + int(field&0x0fff)
	if field&0x0c00 != 0 || cursor > end {
		return nil
	}
	streams := map[uint16]bool{}
	ambiguous := false
	for cursor < end {
		if cursor+5 > end {
			return nil
		}
		pid := binary.BigEndian.Uint16(section[cursor+1:]) & 0x1fff
		size := binary.BigEndian.Uint16(section[cursor+3:])
		if size&0x0c00 != 0 {
			return nil
		}
		cursor += 5 + int(size&0x0fff)
		ambiguous = ambiguous || streams[pid] || !programmeUsablePID(pid) || pid == f.candidate
		streams[pid] = true
	}
	if cursor != end {
		return nil
	}
	canonical := bytes.Clone(section[:end])
	canonical[5] &= 0xc1
	if f.bound != nil {
		if !bytes.Equal(canonical, f.bound.canonical) {
			return api.Fail(502, programmeChanged)
		}
		f.emitTables()
		return nil
	}
	if ambiguous || len(streams) == 0 || pcr != 0x1fff && (!programmeUsablePID(pcr) || pcr == f.candidate) {
		return api.Fail(502, programmeChanged)
	}
	pids := make(map[uint16]bool, len(streams)+1)
	for pid := range streams {
		pids[pid] = true
	}
	if pcr != 0x1fff {
		pids[pcr] = true
	}
	binding := &programmeBinding{tsid: f.latestTSID, pmt: f.candidate, pids: pids, streams: streams, canonical: canonical, section: section}
	if f.collides(binding) {
		return api.Fail(502, programmeChanged)
	}
	f.bound = binding
	f.emitTables()
	return nil
}

func (f *ProgrammeFilter) emitTables() {
	b := f.bound
	pat := []byte{0, 0xb0, 13, byte(b.tsid >> 8), byte(b.tsid), 0xc1, 0, 0,
		byte(f.programme >> 8), byte(f.programme), 0xe0 | byte(b.pmt>>8), byte(b.pmt)}
	f.packetize(0, binary.BigEndian.AppendUint32(pat, mpegCRC32(pat)))
	f.packetize(b.pmt, b.section)
}

func (f *ProgrammeFilter) packetize(pid uint16, section []byte) {
	writer := transportWriter{data: f.out, counters: f.counters, limit: int(^uint(0) >> 1)}
	for first := true; len(section) > 0; first = false {
		packet := writer.packet(pid, first)
		start := 4
		if first {
			packet[start] = 0
			start++
		}
		section = section[copy(packet[start:], section):]
	}
	f.out = writer.data
}
