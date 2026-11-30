package livetv

import "slices"

type spsBits struct {
	data   []byte
	offset int
}

func (b *spsBits) bit() int {
	requireMP4(b.offset < len(b.data)*8, mp4Format)
	value := int(b.data[b.offset/8] >> uint(7-b.offset%8) & 1)
	b.offset++
	return value
}

func (b *spsBits) bits(n int) int {
	value := 0
	for range n {
		value = value<<1 | b.bit()
	}
	return value
}

func (b *spsBits) unsigned() int {
	zeroes := 0
	for b.bit() == 0 {
		zeroes++
		requireMP4(zeroes <= 30, mp4Format)
	}
	return (1 << zeroes) - 1 + b.bits(zeroes)
}

func (b *spsBits) signed() int {
	value := b.unsigned()
	if value&1 != 0 {
		return (value + 1) / 2
	}
	return -value / 2
}

func (b *spsBits) chroma() {
	requireMP4(b.unsigned() == 1 && b.unsigned() == 0 && b.unsigned() == 0 && b.bit() == 0, mp4Format)
	if b.bit() == 0 {
		return
	}
	for matrix := range 8 {
		if b.bit() == 0 {
			continue
		}
		size := 16
		if matrix >= 6 {
			size = 64
		}
		last, next := 8, 8
		for range size {
			if next != 0 {
				next = (last + b.signed()) & 255
			}
			if next != 0 {
				last = next
			}
		}
	}
}

func (b *spsBits) ordering() {
	requireMP4(b.unsigned() <= 12, mp4Format)
	switch b.unsigned() {
	case 0:
		requireMP4(b.unsigned() <= 12, mp4Format)
	case 1:
		b.bit()
		b.signed()
		b.signed()
		cycle := b.unsigned()
		requireMP4(cycle <= 255, mp4Format)
		for range cycle {
			b.signed()
		}
	case 2:
	default:
		panic(mp4Format)
	}
}

func checkProviderSPS(nal []byte) (err error) {
	defer rejectedMP4(&err)
	requireMP4(len(nal) >= 5 && len(nal) <= 65536 && nal[0]&31 == 7, mp4Format)
	b := spsBits{data: make([]byte, 0, len(nal)-1)}
	for i, v := range nal {
		if i == 0 {
			continue
		}
		if i >= 3 && v == 3 && nal[i-1] == 0 && nal[i-2] == 0 {
			requireMP4(i+1 < len(nal) && nal[i+1] <= 3, mp4Format)
			continue
		}
		b.data = append(b.data, v)
	}
	profile, constraints, level := b.bits(8), b.bits(8), b.bits(8)
	requireMP4(slices.Contains([]int{66, 77, 100}, profile) && constraints&3 == 0 && b.unsigned() <= 31, mp4Format)
	if profile == 100 {
		b.chroma()
	}
	b.ordering()
	references := b.unsigned()
	b.bit()
	columns, rows := b.unsigned()+1, b.unsigned()+1
	requireMP4(columns <= 256 && rows <= 144 && b.bit() == 1, mp4Format)
	b.bit()
	if b.bit() != 0 {
		horizontal, vertical := b.unsigned()+b.unsigned(), b.unsigned()+b.unsigned()
		requireMP4(horizontal*2 < columns*16 && vertical*2 < rows*16, mp4Format)
	}
	budgets := map[int]int{
		10: 396, 11: 900, 12: 2376, 13: 2376, 20: 2376, 21: 4752, 22: 8100, 30: 8100, 31: 18000,
		32: 20480, 40: 32768, 41: 32768, 42: 34816, 50: 110400, 51: 184320,
	}
	budget := budgets[level]
	if level == 11 && constraints&16 != 0 {
		budget = 396
	}
	requireMP4(budget != 0 && references <= min(16, budget/(columns*rows)), mp4Format)
	return nil
}
