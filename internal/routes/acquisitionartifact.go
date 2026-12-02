package routes

import (
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base32"
	"encoding/hex"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/vod"
)

const maximumSafeInteger = 1<<53 - 1

type torrentArtifact struct {
	identity downloadIdentity
	evidence []downloadHashEvidence
	magnet   string
	body     []byte
}

type bencodedNode struct {
	kind       byte
	start, end int
	value      []byte
	list       []*bencodedNode
	dictionary map[string]*bencodedNode
	keys       []string
	canonical  bool
}

type bencodeReader struct {
	data          []byte
	offset, count int
}

var (
	bencodeInteger = regexp.MustCompile(`^(?:0|-?[1-9]\d*)$`)
	bencodeLength  = regexp.MustCompile(`^(?:0|[1-9]\d*)$`)
	magnetTopic    = regexp.MustCompile(`(?i)^urn:(btih|btmh):(.+)$`)
	magnetExact    = regexp.MustCompile(`^xt(?:\.\d+)?$`)
	magnetHex      = regexp.MustCompile(`^[a-f0-9]+$`)
)

func invalidTorrent(reason string) error {
	if reason != "" {
		reason = " " + reason
	}
	return api.Fail(502, "Invalid torrent metadata."+reason)
}

func (r *bencodeReader) readString() ([]byte, error) {
	before := r.data[r.offset:]
	colon := bytes.IndexByte(before, ':')
	if colon < 0 || colon > 10 {
		return nil, invalidTorrent("Malformed string length.")
	}
	if !bencodeLength.Match(before[:colon]) {
		return nil, invalidTorrent("Non-canonical string length.")
	}
	n, _ := strconv.ParseInt(string(before[:colon]), 10, 64)
	start := colon + 1
	if n > int64(len(before)-start) {
		return nil, invalidTorrent("Truncated string.")
	}
	end := start + int(n)
	r.offset += end
	return before[start:end], nil
}

func (r *bencodeReader) decode(depth int) (*bencodedNode, error) {
	r.count++
	if depth > 64 || r.count > 250000 || r.offset >= len(r.data) {
		return nil, invalidTorrent("Metadata is truncated or too deeply nested.")
	}
	n := &bencodedNode{kind: r.data[r.offset], start: r.offset, canonical: true}
	var err error
	switch {
	case sourceDigit(n.kind):
		n.kind = 's'
		n.value, err = r.readString()
	case n.kind == 'i':
		after := r.data[r.offset+1:]
		end := bytes.IndexByte(after, 'e')
		if end < 0 || end+1 > 40 {
			return nil, invalidTorrent("Malformed integer.")
		}
		n.value = after[:end]
		if !bencodeInteger.Match(n.value) {
			return nil, invalidTorrent("Non-canonical integer.")
		}
		r.offset += end + 2
	case n.kind == 'l' || n.kind == 'd':
		err = r.decodeChildren(n, depth)
	default:
		return nil, invalidTorrent("")
	}
	n.end = r.offset
	return n, err
}

func (r *bencodeReader) decodeChildren(n *bencodedNode, depth int) error {
	r.offset++
	if n.kind == 'd' {
		n.dictionary = make(map[string]*bencodedNode)
	}
	for r.offset < len(r.data) && r.data[r.offset] != 'e' {
		var key string
		if n.kind == 'd' {
			if !sourceDigit(r.data[r.offset]) {
				return invalidTorrent("Dictionary keys must be strings.")
			}
			raw, err := r.readString()
			if err != nil {
				return err
			}
			key = string(raw)
			if n.dictionary[key] != nil {
				return invalidTorrent("Duplicate dictionary key.")
			}
			if len(n.keys) != 0 && n.keys[len(n.keys)-1] >= key {
				n.canonical = false
			}
			n.keys = append(n.keys, key)
		}
		child, err := r.decode(depth + 1)
		if err != nil {
			return err
		}
		n.canonical = n.canonical && child.canonical
		if n.kind == 'd' {
			n.dictionary[key] = child
		} else {
			n.list = append(n.list, child)
		}
	}
	if r.offset == len(r.data) {
		if n.kind == 'd' {
			return invalidTorrent("Unterminated dictionary.")
		}
		return invalidTorrent("Unterminated list.")
	}
	r.offset++
	return nil
}

func bencodeDictionary(n *bencodedNode, name string) (map[string]*bencodedNode, error) {
	if n == nil || n.kind != 'd' {
		return nil, invalidTorrent(name + " must be a dictionary.")
	}
	return n.dictionary, nil
}

func bencodeString(n *bencodedNode, name string) ([]byte, error) {
	if n == nil || n.kind != 's' {
		return nil, invalidTorrent(name + " must be a string.")
	}
	return n.value, nil
}

func bencodeNumber(n *bencodedNode, name string, minimum int64) (int64, error) {
	if n != nil && n.kind == 'i' {
		value, err := strconv.ParseInt(string(n.value), 10, 64)
		if err == nil && value >= minimum && value <= maximumSafeInteger {
			return value, nil
		}
	}
	return 0, invalidTorrent(name + " must be a bounded integer.")
}

func torrentPathPart(raw []byte) (string, error) {
	name := jsstring.Decode(raw)
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "\x00/") {
		return "", invalidTorrent("Unsafe file path element.")
	}
	return name, nil
}

type torrentFileEntry struct {
	name   string
	length int64
	pad    bool
	root   []byte
}

func torrentSize(files []torrentFileEntry) (int64, error) {
	var total int64
	for _, file := range files {
		total += file.length
		if total > maximumSafeInteger {
			return 0, invalidTorrent("The torrent describes no data.")
		}
	}
	if total == 0 {
		return 0, invalidTorrent("The torrent describes no data.")
	}
	return total, nil
}

func torrentV1Files(info map[string]*bencodedNode, name string, pieceLength int64) ([]torrentFileEntry, error) {
	pieces, err := bencodeString(info["pieces"], "pieces")
	if err != nil {
		return nil, err
	}
	if len(pieces) == 0 || len(pieces)%20 != 0 {
		return nil, invalidTorrent("v1 pieces must be whole SHA-1 hashes.")
	}
	single, multi := info["length"], info["files"]
	if (single == nil) == (multi == nil) {
		return nil, invalidTorrent("A v1 torrent needs exactly one of length or files.")
	}
	var files []torrentFileEntry
	if single != nil {
		length, err := bencodeNumber(single, "length", 0)
		if err != nil {
			return nil, err
		}
		files = append(files, torrentFileEntry{name: name, length: length})
	} else {
		if multi.kind != 'l' || len(multi.list) == 0 {
			return nil, invalidTorrent("files must be a non-empty list.")
		}
		for _, raw := range multi.list {
			file, err := bencodeDictionary(raw, "A file entry")
			if err != nil {
				return nil, err
			}
			path := file["path"]
			if path == nil || path.kind != 'l' || len(path.list) == 0 {
				return nil, invalidTorrent("A file path must be a non-empty list.")
			}
			parts := []string{name}
			for _, entry := range path.list {
				raw, err := bencodeString(entry, "path")
				if err != nil {
					return nil, err
				}
				part, err := torrentPathPart(raw)
				if err != nil {
					return nil, err
				}
				parts = append(parts, part)
			}
			length, err := bencodeNumber(file["length"], "file length", 0)
			if err != nil {
				return nil, err
			}
			attr := file["attr"]
			files = append(files, torrentFileEntry{name: strings.Join(parts, "/"), length: length,
				pad: attr != nil && attr.kind == 's' && bytes.ContainsRune(attr.value, 'p')})
		}
	}
	total, err := torrentSize(files)
	if err != nil {
		return nil, err
	}
	if int64(len(pieces)/20) != 1+(total-1)/pieceLength {
		return nil, invalidTorrent("The v1 piece count does not match the content length.")
	}
	return files, nil
}

func torrentV2Tree(node *bencodedNode, prefix string, files *[]torrentFileEntry) error {
	if len(node.keys) == 0 {
		return invalidTorrent("Empty file tree directory.")
	}
	for _, key := range node.keys {
		part, err := torrentPathPart([]byte(key))
		if err != nil {
			return err
		}
		name := prefix + part
		child := node.dictionary[key]
		entry, err := bencodeDictionary(child, "A file tree entry")
		if err != nil {
			return err
		}
		leaf := entry[""]
		if leaf == nil {
			if err := torrentV2Tree(child, name+"/", files); err != nil {
				return err
			}
			continue
		}
		if len(entry) != 1 {
			return invalidTorrent("A file tree file must not have siblings.")
		}
		props, err := bencodeDictionary(leaf, "File properties")
		if err != nil {
			return err
		}
		length, err := bencodeNumber(props["length"], "file tree length", 0)
		if err != nil {
			return err
		}
		var root []byte
		if length > 0 {
			root, err = bencodeString(props["pieces root"], "pieces root")
			if err != nil {
				return err
			}
			if len(root) != 32 {
				return invalidTorrent("pieces root must be 32 bytes.")
			}
		} else if props["pieces root"] != nil {
			return invalidTorrent("Empty files must not carry a pieces root.")
		}
		*files = append(*files, torrentFileEntry{name: name, length: length, root: root})
	}
	return nil
}

func torrentMerkleRoot(layer []byte, pieceLength int64) []byte {
	pair := func(a, b [32]byte) [32]byte {
		var data [64]byte
		copy(data[:32], a[:])
		copy(data[32:], b[:])
		return sha256.Sum256(data[:])
	}
	var zero [32]byte
	for blocks := pieceLength / 16384; blocks > 1; blocks /= 2 {
		zero = pair(zero, zero)
	}
	count := len(layer) / 32
	width := 1
	for width < count {
		width *= 2
	}
	nodes := make([][32]byte, width)
	for i := range nodes {
		if i >= count {
			nodes[i] = zero
		} else {
			copy(nodes[i][:], layer[i*32:(i+1)*32])
		}
	}
	for width > 1 {
		for i := 0; i < width; i += 2 {
			nodes[i/2] = pair(nodes[i], nodes[i+1])
		}
		width /= 2
	}
	return nodes[0][:]
}

func torrentV2Files(root, info map[string]*bencodedNode, name string, pieceLength int64) ([]torrentFileEntry, error) {
	jsLength := uint32(pieceLength)
	if pieceLength < 16384 || jsLength&(jsLength-1) != 0 {
		return nil, invalidTorrent("v2 piece length must be a power of two of at least 16 KiB.")
	}
	tree, err := bencodeDictionary(info["file tree"], "file tree")
	if err != nil {
		return nil, err
	}
	if tree[""] != nil {
		return nil, invalidTorrent("The file tree root must be a directory.")
	}
	var layers map[string]*bencodedNode
	if n := root["piece layers"]; n != nil {
		layers, err = bencodeDictionary(n, "piece layers")
		if err != nil {
			return nil, err
		}
	}
	var files []torrentFileEntry
	if err := torrentV2Tree(info["file tree"], "", &files); err != nil {
		return nil, err
	}
	if _, err := torrentSize(files); err != nil {
		return nil, err
	}
	needed := make(map[string]int64)
	for _, f := range files {
		if f.length > pieceLength {
			needed[string(f.root)] = 1 + (f.length-1)/pieceLength
		}
	}
	if len(needed) != 0 && layers == nil {
		return nil, invalidTorrent("piece layers are required for files larger than a piece.")
	}
	if layers != nil {
		for _, key := range root["piece layers"].keys {
			count, exists := needed[key]
			if !exists {
				return nil, invalidTorrent("piece layers contains an entry for no large file.")
			}
			hashes, err := bencodeString(layers[key], "piece layer")
			if err != nil {
				return nil, err
			}
			if int64(len(hashes)) != count*32 {
				return nil, invalidTorrent("A piece layer has the wrong length.")
			}
			if !bytes.Equal(torrentMerkleRoot(hashes, pieceLength), []byte(key)) {
				return nil, invalidTorrent("A piece layer does not match its pieces root.")
			}
			delete(needed, key)
		}
	}
	if len(needed) != 0 {
		return nil, invalidTorrent("A file larger than one piece is missing its piece layer.")
	}
	if len(files) != 1 || strings.ContainsRune(files[0].name, '/') || info["files"] != nil {
		for i := range files {
			files[i].name = name + "/" + files[i].name
		}
	}
	return files, nil
}

func parseTorrentArtifact(data []byte) (downloadIdentity, error) {
	var identity downloadIdentity
	if len(data) == 0 || data[0] != 'd' {
		return identity, invalidTorrent("")
	}
	reader := bencodeReader{data: data}
	node, err := reader.decode(0)
	if err != nil {
		return identity, err
	}
	if reader.offset != len(data) {
		return identity, invalidTorrent("Trailing data after the metainfo dictionary.")
	}
	root := node.dictionary
	infoNode := root["info"]
	info, err := bencodeDictionary(infoNode, "info")
	if err != nil {
		return identity, err
	}
	meta := info["meta version"]
	if meta != nil {
		if meta.kind != 'i' {
			return identity, invalidTorrent("meta version must be an integer.")
		}
		version, err := strconv.ParseInt(string(meta.value), 10, 64)
		if version > 2 || err != nil && meta.value[0] != '-' {
			return identity, api.Fail(502, "This torrent uses a newer BitTorrent metadata version than Lantern supports.")
		}
		if version != 2 {
			return identity, invalidTorrent("Unsupported meta version.")
		}
	}
	if !infoNode.canonical {
		return identity, invalidTorrent("The info dictionary is not canonically encoded.")
	}
	name, err := bencodeString(info["name"], "name")
	if err != nil {
		return identity, err
	}
	pieceLength, err := bencodeNumber(info["piece length"], "piece length", 1)
	if err != nil {
		return identity, err
	}
	hasV1 := info["pieces"] != nil
	if meta == nil && !hasV1 {
		return identity, invalidTorrent("A BitTorrent v1 torrent needs pieces.")
	}
	raw := data[infoNode.start:infoNode.end]
	var v2Files []torrentFileEntry
	if meta != nil {
		v2Files, err = torrentV2Files(root, info, jsstring.Decode(name), pieceLength)
		if err != nil {
			return identity, err
		}
		sum := sha256.Sum256(raw)
		identity.v2 = hex.EncodeToString(sum[:])
	} else if info["file tree"] != nil {
		return identity, invalidTorrent("A file tree requires meta version 2.")
	}
	if hasV1 {
		v1Files, err := torrentV1Files(info, jsstring.Decode(name), pieceLength)
		if err != nil {
			return identity, err
		}
		if v2Files != nil {
			if err := validateHybridTorrent(v1Files, v2Files, pieceLength); err != nil {
				return identity, err
			}
		}
		sum := sha1.Sum(raw)
		identity.v1 = hex.EncodeToString(sum[:])
	}
	identity.complete = true
	return identity, nil
}

func validateHybridTorrent(v1, v2 []torrentFileEntry, pieceLength int64) error {
	real := slices.DeleteFunc(slices.Clone(v1), func(file torrentFileEntry) bool { return file.pad })
	mismatch := invalidTorrent("The hybrid v1 and v2 file descriptions differ.")
	if len(real) != len(v2) {
		return mismatch
	}
	for i, file := range real {
		if file.length != v2[i].length || file.name != v2[i].name {
			return mismatch
		}
	}
	var offset int64
	for _, file := range v1 {
		if !file.pad && file.length > 0 && offset%pieceLength != 0 {
			return invalidTorrent("Hybrid files must be piece-aligned with pad files.")
		}
		offset += file.length
	}
	return nil
}

func acquisitionV1Hash(text string) string {
	text = strings.ToLower(text)
	if downloadHex40.MatchString(text) {
		return text
	}
	if len(text) == 32 {
		raw, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(strings.ToUpper(text))
		if err == nil && len(raw) == 20 {
			return hex.EncodeToString(raw)
		}
	}
	return ""
}

func parseAcquisitionMagnet(uri string) (downloadIdentity, error) {
	var identity downloadIdentity
	address, err := url.Parse(strings.NewReplacer("\t", "", "\r", "", "\n", "").Replace(jsstring.Trim(uri)))
	if err != nil || address.Scheme == "" {
		return identity, api.Fail(502, "Invalid magnet link.")
	}
	if !strings.EqualFold(address.Scheme, "magnet") {
		return identity, api.Fail(502, "Unsupported download artifact.")
	}
	conflicting := false
	for _, entry := range strings.Split(address.RawQuery, "&") {
		key, value, _ := strings.Cut(entry, "=")
		key, _ = url.QueryUnescape(key)
		if !magnetExact.MatchString(key) {
			continue
		}
		value, _ = url.QueryUnescape(value)
		match := magnetTopic.FindStringSubmatch(value)
		if match == nil {
			continue
		}
		switch strings.ToLower(match[1]) {
		case "btih":
			hash := acquisitionV1Hash(match[2])
			if hash == "" {
				return identity, api.Fail(502, "The magnet link has a malformed BitTorrent v1 info hash.")
			}
			conflicting = conflicting || identity.v1 != "" && identity.v1 != hash
			identity.v1 = hash
		case "btmh":
			hash := strings.ToLower(match[2])
			if len(hash)%2 == 0 && magnetHex.MatchString(hash) && !strings.HasPrefix(hash, "12") {
				return identity, api.Fail(502, "The magnet link uses an unsupported BitTorrent v2 hash function.")
			}
			if len(hash) != 68 || !strings.HasPrefix(hash, "1220") || !downloadHex64.MatchString(hash[4:]) {
				return identity, api.Fail(502, "The magnet link has a malformed BitTorrent v2 multihash.")
			}
			hash = hash[4:]
			conflicting = conflicting || identity.v2 != "" && identity.v2 != hash
			identity.v2 = hash
		}
	}
	if conflicting {
		return identity, api.Fail(502, "The magnet link declares conflicting BitTorrent info hashes.")
	}
	if identity.v1 == "" && identity.v2 == "" {
		return identity, api.Fail(502, "A BitTorrent info hash (btih or btmh) is required for tracked dispatch.")
	}
	return identity, nil
}

func (a *torrentArtifact) recordArtifactClaim(value any) error {
	source := "torrent-file"
	if a.magnet != "" {
		source = "magnet"
	}
	for _, field := range []struct{ key, hash string }{{"v1", a.identity.v1}, {"v2", a.identity.v2}} {
		if field.hash != "" {
			a.evidence = append(a.evidence, downloadHashEvidence{field.key, field.hash, source, source == "torrent-file", jsjson.Optional[string]{}})
		}
	}
	claim, _ := value.(string)
	claim = strings.ToLower(jsstring.Trim(claim))
	claim = strings.TrimPrefix(strings.TrimPrefix(claim, "urn:btih:"), "urn:btmh:")
	if len(claim) == 68 && strings.HasPrefix(claim, "1220") {
		claim = claim[4:]
	}
	mismatch := api.Fail(502, "The downloaded torrent hash does not match the selected release.")
	if downloadHex64.MatchString(claim) {
		if a.identity.v2 != "" && a.identity.v2 != claim || a.identity.v2 == "" && a.identity.complete {
			return mismatch
		}
		verified := a.identity.v2 != ""
		if !verified {
			a.identity.claim2 = claim
		}
		a.evidence = append(a.evidence, downloadHashEvidence{"v2", claim, "prowlarr-release", verified, jsjson.Optional[string]{}})
	} else if claim := acquisitionV1Hash(claim); claim != "" {
		switch {
		case a.identity.v1 == claim:
			a.evidence = append(a.evidence, downloadHashEvidence{"v1", claim, "prowlarr-release", true, jsjson.Optional[string]{}})
		case strings.HasPrefix(a.identity.v2, claim):
			a.evidence = append(a.evidence, downloadHashEvidence{"v2", claim, "prowlarr-release", false, jsjson.Some("Truncated v2 identifier; consistent but not proof of the full hash.")})
		case a.identity.v1 != "" || a.identity.complete:
			return mismatch
		default:
			a.identity.claim1 = claim
			a.evidence = append(a.evidence, downloadHashEvidence{"v1", claim, "prowlarr-release", false, jsjson.Optional[string]{}})
		}
	}
	return nil
}

func (a *acquisitionRoutes) downloadArtifact(ctx context.Context, release *jsjson.Object) (torrentArtifact, error) {
	var out torrentArtifact
	value := vod.Optional(release, "downloadUrl")
	if !vod.Truthy(value) {
		value = vod.Optional(release, "magnetUrl")
	}
	address, valid := value.(string)
	if !valid {
		return out, api.Fail(502, "This release has no downloadable artifact.")
	}
	if strings.HasPrefix(address, "magnet:") {
		out.magnet = address
	} else {
		target, err := url.Parse(address)
		if err != nil || target.Scheme == "" {
			return out, api.Fail(502, "Invalid provider download address.")
		}
		base, err := acquisitionServiceBase(a.env.ProwlarrURL)
		if err != nil {
			return out, err
		}
		indexer := api.JSString(vod.Optional(release, "indexerId"))
		path := target.EscapedPath()
		if !sameAcquisitionOrigin(base, target) || target.User != nil ||
			(path != base.EscapedPath()+indexer+"/download" && path != base.EscapedPath()+"api/v1/indexer/"+indexer+"/download") {
			return out, api.Fail(502, "The download must use the configured Prowlarr proxy.")
		}
		response, err := a.client.send(ctx, http.MethodGet, target.String(), "", downloadQBUnreachable, "X-Api-Key", a.env.ProwlarrKey)
		if err != nil {
			return out, err
		}
		switch {
		case slices.Contains([]int{301, 302, 303, 307, 308}, response.StatusCode):
			response.Body.Close()
			out.magnet = response.Header.Get("Location")
			if !strings.HasPrefix(out.magnet, "magnet:") {
				return out, api.Fail(502, "Configure this Prowlarr indexer to proxy torrent downloads; external HTTP redirects are not followed.")
			}
		case response.StatusCode < 200 || response.StatusCode >= 300:
			response.Body.Close()
			return out, api.Fail(502, "Prowlarr could not retrieve this release.")
		default:
			out.body, err = downloadRead(response, 4000000, "Prowlarr could not retrieve this release.")
			if err != nil {
				return out, err
			}
			if bytes.HasPrefix(out.body, []byte("magnet:")) {
				out.magnet, out.body = jsstring.Trim(jsstring.Decode(out.body)), nil
			}
		}
	}
	var err error
	if out.magnet != "" {
		out.identity, err = parseAcquisitionMagnet(out.magnet)
	} else {
		out.identity, err = parseTorrentArtifact(out.body)
	}
	if err != nil {
		return out, err
	}
	return out, out.recordArtifactClaim(vod.Optional(release, "infoHash"))
}

func sameAcquisitionOrigin(a, b *url.URL) bool {
	port := func(u *url.URL) string {
		if u.Port() != "" {
			return u.Port()
		}
		if u.Scheme == "https" {
			return "443"
		}
		return "80"
	}
	return a.Scheme == b.Scheme && strings.EqualFold(a.Hostname(), b.Hostname()) && port(a) == port(b)
}
