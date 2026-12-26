package routes

import (
	"bytes"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"io"
	"math"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	applePlistBytes   = 1 << 20
	applePlistDepth   = 16
	applePlistObjects = 16384
)

var errApplePlist = errors.New("malformed property list")

type applePlistData []byte

type applePlistDate float64

func parseApplePlist(raw []byte) (map[string]any, error) {
	if len(raw) == 0 || len(raw) > applePlistBytes {
		return nil, errApplePlist
	}
	var value any
	var err error
	if bytes.HasPrefix(raw, []byte("bplist00")) {
		value, err = parseAppleBinaryPlist(raw)
	} else {
		value, err = parseAppleXMLPlist(raw)
	}
	if err != nil {
		return nil, err
	}
	object, ok := value.(map[string]any)
	if !ok {
		return nil, errApplePlist
	}
	return object, nil
}

type appleBinaryPlist struct {
	raw        []byte
	offsets    []uint64
	refSize    int
	tableStart uint64
	visiting   map[uint64]bool
	budget     int
}

func parseAppleBinaryPlist(raw []byte) (any, error) {
	if len(raw) < 8+32 {
		return nil, errApplePlist
	}
	trailer := raw[len(raw)-32:]
	offsetSize := int(trailer[6])
	refSize := int(trailer[7])
	count := binary.BigEndian.Uint64(trailer[8:16])
	top := binary.BigEndian.Uint64(trailer[16:24])
	tableStart := binary.BigEndian.Uint64(trailer[24:32])
	limit := uint64(len(raw) - 32)
	if offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8 || count == 0 || count > applePlistObjects ||
		top >= count || tableStart < 8 || tableStart > limit || count > (limit-tableStart)/uint64(offsetSize) {
		return nil, errApplePlist
	}
	offsets := make([]uint64, count)
	for i := range offsets {
		start := tableStart + uint64(i)*uint64(offsetSize)
		offset := appleBigEndian(raw[start : start+uint64(offsetSize)])
		if offset < 8 || offset >= tableStart {
			return nil, errApplePlist
		}
		offsets[i] = offset
	}
	parser := &appleBinaryPlist{raw: raw, offsets: offsets, refSize: refSize, tableStart: tableStart, visiting: map[uint64]bool{}, budget: applePlistObjects}
	return parser.object(top, 0)
}

func appleBigEndian(raw []byte) uint64 {
	var value uint64
	for _, b := range raw {
		value = value<<8 | uint64(b)
	}
	return value
}

func (p *appleBinaryPlist) take(offset, size uint64) ([]byte, error) {
	if size > p.tableStart || offset > p.tableStart-size {
		return nil, errApplePlist
	}
	return p.raw[offset : offset+size], nil
}

func (p *appleBinaryPlist) length(offset uint64, info byte) (uint64, uint64, error) {
	if info != 0x0f {
		return uint64(info), offset, nil
	}
	marker, err := p.take(offset, 1)
	if err != nil || marker[0]&0xf0 != 0x10 {
		return 0, 0, errApplePlist
	}
	width := uint64(1) << (marker[0] & 0x0f)
	if width > 8 {
		return 0, 0, errApplePlist
	}
	raw, err := p.take(offset+1, width)
	if err != nil {
		return 0, 0, errApplePlist
	}
	value := appleBigEndian(raw)
	if value > applePlistBytes {
		return 0, 0, errApplePlist
	}
	return value, offset + 1 + width, nil
}

func (p *appleBinaryPlist) reference(offset uint64) (uint64, error) {
	raw, err := p.take(offset, uint64(p.refSize))
	if err != nil {
		return 0, err
	}
	index := appleBigEndian(raw)
	if index >= uint64(len(p.offsets)) {
		return 0, errApplePlist
	}
	return index, nil
}

func (p *appleBinaryPlist) object(index uint64, depth int) (any, error) {
	if depth > applePlistDepth || p.visiting[index] {
		return nil, errApplePlist
	}
	p.budget--
	if p.budget < 0 {
		return nil, errApplePlist
	}
	offset := p.offsets[index]
	marker, err := p.take(offset, 1)
	if err != nil {
		return nil, err
	}
	kind, info := marker[0]&0xf0, marker[0]&0x0f
	offset++
	switch kind {
	case 0x00:
		switch info {
		case 0x08:
			return false, nil
		case 0x09:
			return true, nil
		}
		return nil, errApplePlist
	case 0x10:
		width := uint64(1) << info
		if width > 16 {
			return nil, errApplePlist
		}
		raw, err := p.take(offset, width)
		if err != nil {
			return nil, err
		}
		if width == 16 {
			raw = raw[8:]
		}
		return int64(appleBigEndian(raw)), nil
	case 0x20:
		switch info {
		case 2:
			raw, err := p.take(offset, 4)
			if err != nil {
				return nil, err
			}
			return float64(math.Float32frombits(binary.BigEndian.Uint32(raw))), nil
		case 3:
			raw, err := p.take(offset, 8)
			if err != nil {
				return nil, err
			}
			return math.Float64frombits(binary.BigEndian.Uint64(raw)), nil
		}
		return nil, errApplePlist
	case 0x30:
		if info != 3 {
			return nil, errApplePlist
		}
		raw, err := p.take(offset, 8)
		if err != nil {
			return nil, err
		}
		return applePlistDate(math.Float64frombits(binary.BigEndian.Uint64(raw))), nil
	case 0x40, 0x50, 0x60, 0x70:
		count, start, err := p.length(offset, info)
		if err != nil {
			return nil, err
		}
		size := count
		if kind == 0x60 {
			size = count * 2
		}
		raw, err := p.take(start, size)
		if err != nil {
			return nil, err
		}
		switch kind {
		case 0x40:
			return applePlistData(bytes.Clone(raw)), nil
		case 0x50:
			for _, b := range raw {
				if b >= 0x80 {
					return nil, errApplePlist
				}
			}
			return string(raw), nil
		case 0x70:
			if !utf8.Valid(raw) {
				return nil, errApplePlist
			}
			return string(raw), nil
		}
		units := make([]uint16, count)
		for i := range units {
			units[i] = binary.BigEndian.Uint16(raw[2*i:])
		}
		text := string(utf16.Decode(units))
		if strings.ContainsRune(text, utf8.RuneError) {
			return nil, errApplePlist
		}
		return text, nil
	case 0xa0:
		count, start, err := p.length(offset, info)
		if err != nil {
			return nil, err
		}
		p.visiting[index] = true
		defer delete(p.visiting, index)
		items := make([]any, 0, min(count, 64))
		for i := uint64(0); i < count; i++ {
			ref, err := p.reference(start + i*uint64(p.refSize))
			if err != nil {
				return nil, err
			}
			item, err := p.object(ref, depth+1)
			if err != nil {
				return nil, err
			}
			items = append(items, item)
		}
		return items, nil
	case 0xd0:
		count, start, err := p.length(offset, info)
		if err != nil {
			return nil, err
		}
		p.visiting[index] = true
		defer delete(p.visiting, index)
		object := make(map[string]any, min(count, 64))
		for i := uint64(0); i < count; i++ {
			keyRef, err := p.reference(start + i*uint64(p.refSize))
			if err != nil {
				return nil, err
			}
			valueRef, err := p.reference(start + (count+i)*uint64(p.refSize))
			if err != nil {
				return nil, err
			}
			keyValue, err := p.object(keyRef, depth+1)
			if err != nil {
				return nil, err
			}
			key, ok := keyValue.(string)
			if !ok {
				return nil, errApplePlist
			}
			if _, exists := object[key]; exists {
				return nil, errApplePlist
			}
			value, err := p.object(valueRef, depth+1)
			if err != nil {
				return nil, err
			}
			object[key] = value
		}
		return object, nil
	}
	return nil, errApplePlist
}

type appleXMLPlist struct {
	decoder *xml.Decoder
	budget  int
}

func parseAppleXMLPlist(raw []byte) (any, error) {
	if !utf8.Valid(raw) {
		return nil, errApplePlist
	}
	parser := &appleXMLPlist{decoder: xml.NewDecoder(bytes.NewReader(raw)), budget: applePlistObjects}
	parser.decoder.Strict = true
	root, err := parser.start()
	if err != nil || root.Name.Local != "plist" {
		return nil, errApplePlist
	}
	first, err := parser.start()
	if err != nil {
		return nil, errApplePlist
	}
	value, err := parser.value(first, 0)
	if err != nil {
		return nil, errApplePlist
	}
	if err := parser.end(); err != nil {
		return nil, errApplePlist
	}
	for {
		token, err := parser.decoder.Token()
		if err == io.EOF {
			return value, nil
		}
		if err != nil {
			return nil, errApplePlist
		}
		switch item := token.(type) {
		case xml.CharData:
			if strings.TrimSpace(string(item)) != "" {
				return nil, errApplePlist
			}
		case xml.Comment:
		default:
			return nil, errApplePlist
		}
	}
}

func (p *appleXMLPlist) next() (xml.Token, error) {
	for {
		token, err := p.decoder.Token()
		if err != nil {
			return nil, errApplePlist
		}
		switch item := token.(type) {
		case xml.CharData:
			if strings.TrimSpace(string(item)) != "" {
				return nil, errApplePlist
			}
		case xml.Comment, xml.ProcInst, xml.Directive:
		default:
			return token, nil
		}
	}
}

func (p *appleXMLPlist) start() (xml.StartElement, error) {
	token, err := p.next()
	if err != nil {
		return xml.StartElement{}, err
	}
	element, ok := token.(xml.StartElement)
	if !ok {
		return xml.StartElement{}, errApplePlist
	}
	return element, nil
}

func (p *appleXMLPlist) end() error {
	token, err := p.next()
	if err != nil {
		return err
	}
	if _, ok := token.(xml.EndElement); !ok {
		return errApplePlist
	}
	return nil
}

func (p *appleXMLPlist) text() (string, error) {
	var builder strings.Builder
	for {
		token, err := p.decoder.Token()
		if err != nil {
			return "", errApplePlist
		}
		switch item := token.(type) {
		case xml.CharData:
			builder.Write(item)
			if builder.Len() > applePlistBytes {
				return "", errApplePlist
			}
		case xml.Comment:
		case xml.EndElement:
			return builder.String(), nil
		default:
			return "", errApplePlist
		}
	}
}

func (p *appleXMLPlist) value(element xml.StartElement, depth int) (any, error) {
	if depth > applePlistDepth {
		return nil, errApplePlist
	}
	p.budget--
	if p.budget < 0 {
		return nil, errApplePlist
	}
	switch element.Name.Local {
	case "string":
		return p.text()
	case "integer":
		text, err := p.text()
		if err != nil {
			return nil, err
		}
		value, err := strconv.ParseInt(strings.TrimSpace(text), 10, 64)
		if err != nil {
			return nil, errApplePlist
		}
		return value, nil
	case "real":
		text, err := p.text()
		if err != nil {
			return nil, err
		}
		value, err := strconv.ParseFloat(strings.TrimSpace(text), 64)
		if err != nil {
			return nil, errApplePlist
		}
		return value, nil
	case "true", "false":
		text, err := p.text()
		if err != nil || text != "" {
			return nil, errApplePlist
		}
		return element.Name.Local == "true", nil
	case "date":
		text, err := p.text()
		if err != nil {
			return nil, err
		}
		return strings.TrimSpace(text), nil
	case "data":
		text, err := p.text()
		if err != nil {
			return nil, err
		}
		return applePlistData(text), nil
	case "array":
		items := []any{}
		for {
			token, err := p.next()
			if err != nil {
				return nil, err
			}
			if _, ok := token.(xml.EndElement); ok {
				return items, nil
			}
			child, ok := token.(xml.StartElement)
			if !ok {
				return nil, errApplePlist
			}
			item, err := p.value(child, depth+1)
			if err != nil {
				return nil, err
			}
			items = append(items, item)
		}
	case "dict":
		object := map[string]any{}
		for {
			token, err := p.next()
			if err != nil {
				return nil, err
			}
			if _, ok := token.(xml.EndElement); ok {
				return object, nil
			}
			keyElement, ok := token.(xml.StartElement)
			if !ok || keyElement.Name.Local != "key" {
				return nil, errApplePlist
			}
			key, err := p.text()
			if err != nil {
				return nil, err
			}
			if _, exists := object[key]; exists {
				return nil, errApplePlist
			}
			child, err := p.start()
			if err != nil {
				return nil, err
			}
			value, err := p.value(child, depth+1)
			if err != nil {
				return nil, err
			}
			object[key] = value
		}
	}
	return nil, errApplePlist
}
