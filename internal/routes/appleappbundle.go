package routes

import (
	"archive/zip"
	"debug/macho"
	"encoding/binary"
	"errors"
	"io"
	"maps"
	"path"
	"slices"
	"strconv"
	"strings"
)

const (
	appleBundleEntries        = 16384
	appleBundleCentralDirMax  = 8 << 20
	appleBundleMemberPathMax  = 512
	appleBundleMemberDepthMax = 32
	appleBundleMemberBytes    = 128 << 20
	appleBundleTotalBytes     = 512 << 20
	appleMachOCommandBytes    = 1 << 20
	appleMachOSlices          = 16
	appleCoreBundleID         = "local.lantern.core"
	appleCoreFramework        = "Frameworks/LanternCore.framework"

	appleLoadCodeSignature    = 0x1d
	appleLoadEncryptionInfo   = 0x21
	appleLoadVersionMinMacOS  = 0x24
	appleLoadVersionMinIOS    = 0x25
	appleLoadEncryptionInfo64 = 0x2c
	appleLoadVersionMinTVOS   = 0x2f
	appleLoadVersionMinWatch  = 0x30
	appleLoadBuildVersion     = 0x32
	applePlatformIOS          = 2
	applePlatformIOSSimulator = 7
	appleMagicFat64           = 0xcafebabf
	appleUnixTypeMask         = 0o170000
	appleUnixRegular          = 0o100000
	appleUnixDirectory        = 0o040000
)

var (
	appleNestedCodeTypes = map[string]macho.Type{
		".framework": macho.TypeDylib,
		".appex":     macho.TypeExec,
		".app":       macho.TypeExec,
		".xpc":       macho.TypeExec,
	}
	appleSigningEntitlementKeys = map[string]struct{}{
		"application-identifier":              {},
		"com.apple.developer.team-identifier": {},
		"keychain-access-groups":              {},
		"get-task-allow":                      {},
	}
	appleSigningMaterialNames = []string{"embedded.mobileprovision", "embedded.provisionprofile", "archived-expanded-entitlements.xcent"}
	appleSigningMaterialTypes = []string{".mobileprovision", ".provisionprofile", ".entitlements", ".xcent"}
)

type appleBundlePath struct {
	exact     string
	directory bool
	explicit  bool
}

type appleBundle struct {
	root  string
	files map[string]*zip.File
	order []string
}

func appleBundleFailure(reason string) error {
	return errors.New("Apple package " + reason)
}

func appleBundleName(name string) (string, bool, bool) {
	if name == "" || name[0] == '/' || len(name) > appleBundleMemberPathMax {
		return "", false, false
	}
	for i := 0; i < len(name); i++ {
		if name[i] < 0x20 || name[i] > 0x7e || name[i] == '\\' {
			return "", false, false
		}
	}
	directory := strings.HasSuffix(name, "/")
	trimmed := strings.TrimSuffix(name, "/")
	depth := 0
	for part := range strings.SplitSeq(trimmed, "/") {
		if part == "" || part == "." || part == ".." {
			return "", false, false
		}
		depth++
		if depth > appleBundleMemberDepthMax {
			return "", false, false
		}
	}
	return trimmed, directory, true
}

func inspectAppleZIPBudget(source io.ReaderAt, size int64) error {
	if size < 22 || size > appleIPALimit {
		return appleBundleFailure("is not a valid archive")
	}
	tailSize := min(size, int64(22+65535+20))
	tail := make([]byte, tailSize)
	if _, err := source.ReadAt(tail, size-tailSize); err != nil {
		return appleBundleFailure("is not a valid archive")
	}
	eocdPos := -1
	for i := len(tail) - 22; i >= 0; i-- {
		if binary.LittleEndian.Uint32(tail[i:i+4]) == 0x06054b50 {
			commentLen := int(binary.LittleEndian.Uint16(tail[i+20 : i+22]))
			if i+22+commentLen == len(tail) {
				eocdPos = i
				break
			}
		}
	}
	if eocdPos < 0 {
		return appleBundleFailure("is not a valid archive")
	}
	disk := uint32(binary.LittleEndian.Uint16(tail[eocdPos+4 : eocdPos+6]))
	cdDisk := uint32(binary.LittleEndian.Uint16(tail[eocdPos+6 : eocdPos+8]))
	diskEntries := uint64(binary.LittleEndian.Uint16(tail[eocdPos+8 : eocdPos+10]))
	totalEntries := uint64(binary.LittleEndian.Uint16(tail[eocdPos+10 : eocdPos+12]))
	cdSize := uint64(binary.LittleEndian.Uint32(tail[eocdPos+12 : eocdPos+16]))
	cdOffset := uint64(binary.LittleEndian.Uint32(tail[eocdPos+16 : eocdPos+20]))
	eocdAbs := uint64(size-tailSize) + uint64(eocdPos)
	endRecordStart := eocdAbs
	hasLocator := eocdPos >= 20 && binary.LittleEndian.Uint32(tail[eocdPos-20:eocdPos-16]) == 0x07064b50
	needsZip64 := disk == 0xffff || cdDisk == 0xffff || diskEntries == 0xffff || totalEntries == 0xffff || cdSize == 0xffffffff || cdOffset == 0xffffffff
	if hasLocator || needsZip64 {
		if !hasLocator {
			return appleBundleFailure("is not a valid archive")
		}
		locatorDisk := binary.LittleEndian.Uint32(tail[eocdPos-16 : eocdPos-12])
		z64Offset := binary.LittleEndian.Uint64(tail[eocdPos-12 : eocdPos-4])
		totalDisks := binary.LittleEndian.Uint32(tail[eocdPos-4 : eocdPos])
		locatorAbs := eocdAbs - 20
		if locatorDisk != 0 || totalDisks != 1 || z64Offset > locatorAbs || locatorAbs-z64Offset != 56 {
			return appleBundleFailure("is not a valid archive")
		}
		var header [56]byte
		if _, err := source.ReadAt(header[:], int64(z64Offset)); err != nil {
			return appleBundleFailure("is not a valid archive")
		}
		if binary.LittleEndian.Uint32(header[0:4]) != 0x06064b50 || binary.LittleEndian.Uint64(header[4:12]) != 44 {
			return appleBundleFailure("is not a valid archive")
		}
		zDisk := binary.LittleEndian.Uint32(header[16:20])
		zCDDisk := binary.LittleEndian.Uint32(header[20:24])
		zDiskEntries := binary.LittleEndian.Uint64(header[24:32])
		zTotalEntries := binary.LittleEndian.Uint64(header[32:40])
		zCDSize := binary.LittleEndian.Uint64(header[40:48])
		zCDOffset := binary.LittleEndian.Uint64(header[48:56])
		if (disk != 0xffff && uint64(disk) != uint64(zDisk)) ||
			(cdDisk != 0xffff && uint64(cdDisk) != uint64(zCDDisk)) ||
			(diskEntries != 0xffff && diskEntries != zDiskEntries) ||
			(totalEntries != 0xffff && totalEntries != zTotalEntries) ||
			(cdSize != 0xffffffff && cdSize != zCDSize) ||
			(cdOffset != 0xffffffff && cdOffset != zCDOffset) {
			return appleBundleFailure("is not a valid archive")
		}
		disk, cdDisk, diskEntries, totalEntries, cdSize, cdOffset = zDisk, zCDDisk, zDiskEntries, zTotalEntries, zCDSize, zCDOffset
		endRecordStart = z64Offset
	}
	if disk != 0 || cdDisk != 0 {
		return appleBundleFailure("is not a valid archive")
	}
	if totalEntries == 0 || totalEntries > appleBundleEntries || diskEntries != totalEntries {
		return appleBundleFailure("has an unsupported number of members")
	}
	if cdSize == 0 || cdSize > appleBundleCentralDirMax || cdOffset > endRecordStart || endRecordStart-cdOffset != cdSize {
		return appleBundleFailure("has an unsupported central directory")
	}
	directory := make([]byte, cdSize)
	if _, err := source.ReadAt(directory, int64(cdOffset)); err != nil {
		return appleBundleFailure("is not a valid archive")
	}
	var pos uint64
	var actual uint64
	for pos < cdSize {
		if cdSize-pos < 46 || binary.LittleEndian.Uint32(directory[pos:pos+4]) != 0x02014b50 {
			return appleBundleFailure("has an unsupported central directory")
		}
		nameLen := uint64(binary.LittleEndian.Uint16(directory[pos+28 : pos+30]))
		extraLen := uint64(binary.LittleEndian.Uint16(directory[pos+30 : pos+32]))
		commentLen := uint64(binary.LittleEndian.Uint16(directory[pos+32 : pos+34]))
		recordLen := 46 + nameLen + extraLen + commentLen
		if recordLen > cdSize-pos {
			return appleBundleFailure("has an unsupported central directory")
		}
		pos += recordLen
		actual++
		if actual > appleBundleEntries {
			return appleBundleFailure("has an unsupported number of members")
		}
	}
	if actual != totalEntries {
		return appleBundleFailure("has an unsupported central directory")
	}
	return nil
}

func readAppleBundle(reader *zip.Reader) (appleBundle, error) {
	bundle := appleBundle{files: map[string]*zip.File{}}
	if len(reader.File) == 0 || len(reader.File) > appleBundleEntries {
		return bundle, appleBundleFailure("has an unsupported number of members")
	}
	seen := map[string]appleBundlePath{}
	claim := func(exact string, directory, explicit bool) error {
		key := strings.ToLower(exact)
		previous, exists := seen[key]
		if !exists {
			seen[key] = appleBundlePath{exact: exact, directory: directory, explicit: explicit}
			return nil
		}
		if previous.directory != directory {
			return appleBundleFailure("uses one path as both a file and a directory")
		}
		if previous.exact != exact {
			return appleBundleFailure("has member paths that differ only by case")
		}
		if !directory || (explicit && previous.explicit) {
			return appleBundleFailure("has duplicate member paths")
		}
		if explicit {
			previous.explicit = true
			seen[key] = previous
		}
		return nil
	}
	apps := map[string]struct{}{}
	var total uint64
	for _, file := range reader.File {
		trimmed, directory, ok := appleBundleName(file.Name)
		if !ok {
			return bundle, appleBundleFailure("has an unsafe member path")
		}
		kind := (file.ExternalAttrs >> 16) & appleUnixTypeMask
		if (directory && kind != 0 && kind != appleUnixDirectory) || (!directory && kind != 0 && kind != appleUnixRegular) {
			return bundle, appleBundleFailure("has an unsupported member type")
		}
		if file.Flags&0x1 != 0 {
			return bundle, appleBundleFailure("has encrypted members")
		}
		if file.Method != zip.Store && file.Method != zip.Deflate {
			return bundle, appleBundleFailure("uses an unsupported compression method")
		}
		parts := strings.Split(trimmed, "/")
		if parts[0] != "Payload" || (len(parts) == 1 && !directory) {
			return bundle, appleBundleFailure("must contain a single Payload app bundle")
		}
		if len(parts) >= 2 {
			if !strings.HasSuffix(parts[1], ".app") || len(parts[1]) <= len(".app") || (len(parts) == 2 && !directory) {
				return bundle, appleBundleFailure("must contain a single Payload app bundle")
			}
			apps[parts[1]] = struct{}{}
		}
		for depth := 1; depth < len(parts); depth++ {
			if err := claim(strings.Join(parts[:depth], "/"), true, false); err != nil {
				return bundle, err
			}
		}
		if err := claim(trimmed, directory, true); err != nil {
			return bundle, err
		}
		if directory {
			if file.UncompressedSize64 != 0 {
				return bundle, appleBundleFailure("has an unsupported member type")
			}
			continue
		}
		if file.UncompressedSize64 > appleBundleMemberBytes {
			return bundle, appleBundleFailure("has a member that is too large")
		}
		total += file.UncompressedSize64
		if total > appleBundleTotalBytes {
			return bundle, appleBundleFailure("expands beyond the supported size")
		}
		bundle.files[trimmed] = file
		bundle.order = append(bundle.order, trimmed)
	}
	if len(apps) != 1 || len(bundle.order) == 0 {
		return bundle, appleBundleFailure("must contain a single Payload app bundle")
	}
	for name := range apps {
		bundle.root = "Payload/" + name + "/"
	}
	return bundle, nil
}

func (b appleBundle) read(name string, limit uint64) ([]byte, error) {
	file, ok := b.files[name]
	if !ok {
		return nil, appleBundleFailure("is missing a required member")
	}
	if file.UncompressedSize64 > limit {
		return nil, appleBundleFailure("has a member that is too large")
	}
	stream, err := file.Open()
	if err != nil {
		return nil, appleBundleFailure("has an unreadable member")
	}
	defer stream.Close()
	raw, err := io.ReadAll(io.LimitReader(stream, int64(limit)+1))
	if err != nil || uint64(len(raw)) != file.UncompressedSize64 {
		return nil, appleBundleFailure("has an unreadable member")
	}
	return raw, nil
}

func (b appleBundle) plist(name string) (map[string]any, error) {
	raw, err := b.read(name, applePlistBytes)
	if err != nil {
		return nil, err
	}
	object, err := parseApplePlist(raw)
	if err != nil {
		return nil, appleBundleFailure("has a malformed Info.plist")
	}
	return object, nil
}

func appleExecutableName(info map[string]any) (string, bool, error) {
	value, declared := info["CFBundleExecutable"]
	if !declared {
		return "", false, nil
	}
	name, ok := value.(string)
	if !ok || name == "" || name == "." || name == ".." || strings.Contains(name, "/") {
		return "", true, appleBundleFailure("declares an invalid executable name")
	}
	return name, true, nil
}

type appleMachOSlice struct {
	cpu       macho.Cpu
	kind      macho.Type
	platforms []uint32
	legacy    bool
	foreign   bool
	encrypted bool
	signed    bool
}

type appleCountingReader struct {
	reader io.Reader
	offset uint64
}

func (r *appleCountingReader) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	r.offset += uint64(n)
	return n, err
}

func appleMachOMagic(prefix []byte) bool {
	if len(prefix) < 4 {
		return false
	}
	big := binary.BigEndian.Uint32(prefix)
	little := binary.LittleEndian.Uint32(prefix)
	return big == macho.Magic32 || big == macho.Magic64 || little == macho.Magic32 || little == macho.Magic64 ||
		big == macho.MagicFat || big == appleMagicFat64
}

func readAppleMachOSlice(reader io.Reader, magic []byte, size uint64) (appleMachOSlice, error) {
	var slice appleMachOSlice
	var order binary.ByteOrder
	switch {
	case binary.LittleEndian.Uint32(magic) == macho.Magic64:
		order = binary.LittleEndian
	case binary.BigEndian.Uint32(magic) == macho.Magic64:
		order = binary.BigEndian
	default:
		return slice, appleBundleFailure("contains code that is not a 64-bit Mach-O binary")
	}
	var header [28]byte
	if size < 32 {
		return slice, appleBundleFailure("contains a truncated Mach-O binary")
	}
	if _, err := io.ReadFull(reader, header[:]); err != nil {
		return slice, appleBundleFailure("contains a truncated Mach-O binary")
	}
	slice.cpu = macho.Cpu(order.Uint32(header[0:4]))
	slice.kind = macho.Type(order.Uint32(header[8:12]))
	count := order.Uint32(header[12:16])
	commandBytes := uint64(order.Uint32(header[16:20]))
	if commandBytes > appleMachOCommandBytes || commandBytes > size-32 || uint64(count) > commandBytes/8 {
		return slice, appleBundleFailure("contains a malformed Mach-O load command table")
	}
	commands := make([]byte, commandBytes)
	if _, err := io.ReadFull(reader, commands); err != nil {
		return slice, appleBundleFailure("contains a truncated Mach-O binary")
	}
	offset := uint64(0)
	for range count {
		if offset+8 > commandBytes {
			return slice, appleBundleFailure("contains a malformed Mach-O load command")
		}
		command := order.Uint32(commands[offset:])
		length := uint64(order.Uint32(commands[offset+4:]))
		if length < 8 || length > commandBytes-offset {
			return slice, appleBundleFailure("contains a malformed Mach-O load command")
		}
		body := commands[offset : offset+length]
		switch command {
		case appleLoadEncryptionInfo, appleLoadEncryptionInfo64:
			if length < 20 {
				return slice, appleBundleFailure("contains a malformed Mach-O load command")
			}
			if order.Uint32(body[16:]) != 0 {
				slice.encrypted = true
			}
		case appleLoadCodeSignature:
			if length < 16 {
				return slice, appleBundleFailure("contains a malformed Mach-O load command")
			}
			slice.signed = true
		case appleLoadBuildVersion:
			if length < 24 {
				return slice, appleBundleFailure("contains a malformed Mach-O load command")
			}
			slice.platforms = append(slice.platforms, order.Uint32(body[8:]))
		case appleLoadVersionMinIOS:
			slice.legacy = true
		case appleLoadVersionMinMacOS, appleLoadVersionMinTVOS, appleLoadVersionMinWatch:
			slice.foreign = true
		}
		offset += length
	}
	return slice, nil
}

func readAppleMachO(reader io.Reader, prefix []byte, size uint64) ([]appleMachOSlice, error) {
	big := binary.BigEndian.Uint32(prefix)
	if big != macho.MagicFat && big != appleMagicFat64 {
		slice, err := readAppleMachOSlice(reader, prefix, size)
		if err != nil {
			return nil, err
		}
		return []appleMachOSlice{slice}, nil
	}
	counting := &appleCountingReader{reader: reader, offset: 4}
	var word [4]byte
	if _, err := io.ReadFull(counting, word[:]); err != nil {
		return nil, appleBundleFailure("contains a truncated universal binary")
	}
	count := binary.BigEndian.Uint32(word[:])
	if count == 0 || count > appleMachOSlices {
		return nil, appleBundleFailure("contains a malformed universal binary")
	}
	entryBytes := 20
	if big == appleMagicFat64 {
		entryBytes = 32
	}
	table := make([]byte, int(count)*entryBytes)
	if _, err := io.ReadFull(counting, table); err != nil {
		return nil, appleBundleFailure("contains a truncated universal binary")
	}
	type span struct{ start, length uint64 }
	spans := make([]span, 0, count)
	for index := range int(count) {
		entry := table[index*entryBytes:]
		var item span
		if big == appleMagicFat64 {
			item = span{binary.BigEndian.Uint64(entry[8:]), binary.BigEndian.Uint64(entry[16:])}
		} else {
			item = span{uint64(binary.BigEndian.Uint32(entry[8:])), uint64(binary.BigEndian.Uint32(entry[12:]))}
		}
		if item.length < 32 || item.start > size || item.length > size-item.start {
			return nil, appleBundleFailure("contains a malformed universal binary")
		}
		spans = append(spans, item)
	}
	slices.SortFunc(spans, func(a, b span) int {
		switch {
		case a.start < b.start:
			return -1
		case a.start > b.start:
			return 1
		}
		return 0
	})
	result := make([]appleMachOSlice, 0, count)
	for _, item := range spans {
		if item.start < counting.offset {
			return nil, appleBundleFailure("contains a malformed universal binary")
		}
		if _, err := io.CopyN(io.Discard, counting, int64(item.start-counting.offset)); err != nil {
			return nil, appleBundleFailure("contains a truncated universal binary")
		}
		var magic [4]byte
		if _, err := io.ReadFull(counting, magic[:]); err != nil {
			return nil, appleBundleFailure("contains a truncated universal binary")
		}
		slice, err := readAppleMachOSlice(counting, magic[:], item.length)
		if err != nil {
			return nil, err
		}
		result = append(result, slice)
	}
	return result, nil
}

func checkAppleMachO(found []appleMachOSlice, expected macho.Type, sideload bool) error {
	if len(found) == 0 {
		return appleBundleFailure("contains code that is not a Mach-O binary")
	}
	for _, slice := range found {
		if slice.cpu != macho.CpuArm64 {
			return appleBundleFailure("contains code that is not built for arm64")
		}
		if slice.kind != expected {
			return appleBundleFailure("contains code with an unexpected Mach-O file type")
		}
		if slice.foreign {
			return appleBundleFailure("contains code that is not built for iOS devices")
		}
		for _, platform := range slice.platforms {
			if platform == applePlatformIOSSimulator {
				return appleBundleFailure("contains code built for the simulator")
			}
			if platform != applePlatformIOS {
				return appleBundleFailure("contains code that is not built for iOS devices")
			}
		}
		if len(slice.platforms) == 0 {
			return appleBundleFailure("contains code without an iOS device build version")
		}
		if slice.encrypted {
			return appleBundleFailure("contains encrypted code")
		}
		if sideload && slice.signed {
			return appleBundleFailure("contains signed code in a sideload release")
		}
		if !sideload && !slice.signed {
			return appleBundleFailure("contains unsigned code in a signed release")
		}
	}
	return nil
}

func appleUsageDescriptions(info map[string]any) (map[string]string, error) {
	usage := map[string]string{}
	for key, value := range info {
		if !strings.HasSuffix(key, "UsageDescription") {
			continue
		}
		text, ok := value.(string)
		if _, allowed := appleAllowedPrivacy[key]; !allowed || !ok || strings.TrimSpace(text) == "" {
			return nil, appleBundleFailure("declares an unapproved usage description")
		}
		usage[key] = text
	}
	return usage, nil
}

func appleSigningMaterial(relative string) bool {
	base := path.Base(relative)
	if slices.Contains(appleSigningMaterialNames, base) {
		return true
	}
	for _, suffix := range appleSigningMaterialTypes {
		if strings.HasSuffix(relative, suffix) {
			return true
		}
	}
	return slices.Contains(strings.Split(relative, "/"), "_CodeSignature")
}

func inspectAppleIPA(source io.ReaderAt, size int64, release appleRelease) error {
	if err := inspectAppleZIPBudget(source, size); err != nil {
		return err
	}
	reader, err := zip.NewReader(source, size)
	if err != nil {
		return appleBundleFailure("is not a valid archive")
	}
	bundle, err := readAppleBundle(reader)
	if err != nil {
		return err
	}
	sideload := release.DistributionKind == "sideload"
	infoName := bundle.root + "Info.plist"
	if _, ok := bundle.files[infoName]; !ok {
		return appleBundleFailure("is missing its Info.plist")
	}
	info, err := bundle.plist(infoName)
	if err != nil {
		return err
	}
	if platforms, ok := info["CFBundleSupportedPlatforms"].([]any); !ok || len(platforms) != 1 || platforms[0] != "iPhoneOS" {
		return appleBundleFailure("is not built for the iPhoneOS device platform")
	}
	for _, key := range []string{"DTPlatformName", "DTSDKName"} {
		if text, ok := info[key].(string); ok && strings.Contains(strings.ToLower(text), "simulator") {
			return appleBundleFailure("was built against a simulator SDK")
		}
	}
	for key, expected := range map[string]string{
		"CFBundleIdentifier":         release.BundleID,
		"CFBundleShortVersionString": release.VersionName,
		"CFBundleVersion":            strconv.Itoa(release.BuildNumber),
		"MinimumOSVersion":           release.MinOSVersion,
		"LanternDistributionKind":    release.DistributionKind,
		"LanternHomeServer":          release.HomeServer,
	} {
		if value, ok := info[key].(string); !ok || value != expected {
			return appleBundleFailure("does not match the release description")
		}
	}
	executable, declared, err := appleExecutableName(info)
	if err != nil {
		return err
	}
	if !declared {
		return appleBundleFailure("declares an invalid executable name")
	}
	code := map[string]macho.Type{bundle.root + executable: macho.TypeExec}
	privacy, err := appleUsageDescriptions(info)
	if err != nil {
		return err
	}
	if _, ok := privacy["NSLocalNetworkUsageDescription"]; !ok {
		return appleBundleFailure("is missing the local network usage description")
	}
	infos := map[string]map[string]any{infoName: info}
	declaring := map[string]struct{}{}
	for _, name := range bundle.order {
		if name == infoName || path.Base(name) != "Info.plist" {
			continue
		}
		nested, err := bundle.plist(name)
		if err != nil {
			return err
		}
		infos[name] = nested
		usage, err := appleUsageDescriptions(nested)
		if err != nil {
			return err
		}
		for key, text := range usage {
			if _, exists := privacy[key]; !exists {
				privacy[key] = text
			}
		}
		nestedExecutable, declared, err := appleExecutableName(nested)
		if err != nil {
			return err
		}
		if !declared {
			continue
		}
		directory := path.Dir(name)
		expected, recognized := appleNestedCodeTypes[path.Ext(directory)]
		if !recognized {
			return appleBundleFailure("declares code in an unrecognized nested bundle")
		}
		code[directory+"/"+nestedExecutable] = expected
		declaring[directory] = struct{}{}
	}
	core := infos[bundle.root+appleCoreFramework+"/Info.plist"]
	if core == nil || core["CFBundleIdentifier"] != appleCoreBundleID || core["CFBundleExecutable"] != "LanternCore" {
		return appleBundleFailure("is missing the embedded LanternCore framework identity")
	}
	for _, name := range bundle.order {
		parts := strings.Split(strings.TrimPrefix(name, bundle.root), "/")
		for depth := 1; depth < len(parts); depth++ {
			directory := bundle.root + strings.Join(parts[:depth], "/")
			if _, recognized := appleNestedCodeTypes[path.Ext(directory)]; !recognized {
				continue
			}
			if _, declared := declaring[directory]; !declared {
				return appleBundleFailure("contains a nested bundle that does not declare its executable")
			}
		}
	}
	if sideload {
		for _, plist := range infos {
			for key := range plist {
				if _, signing := appleSigningEntitlementKeys[key]; signing || strings.HasPrefix(key, "com.apple.developer.") {
					return appleBundleFailure("declares an unapproved entitlement")
				}
			}
		}
		if release.AppPermissions == nil || len(release.AppPermissions.Entitlements) != 0 ||
			!maps.Equal(release.AppPermissions.Privacy, privacy) {
			return appleBundleFailure("permissions do not match the release description")
		}
	} else {
		for _, required := range []string{"embedded.mobileprovision", "_CodeSignature/CodeResources"} {
			if _, ok := bundle.files[bundle.root+required]; !ok {
				return appleBundleFailure("is missing its signing material")
			}
		}
	}
	verified := map[string]bool{}
	for _, name := range bundle.order {
		relative := strings.TrimPrefix(name, bundle.root)
		if sideload && appleSigningMaterial(relative) {
			return appleBundleFailure("contains signing material in a sideload release")
		}
		file := bundle.files[name]
		stream, err := file.Open()
		if err != nil {
			return appleBundleFailure("has an unreadable member")
		}
		err = inspectAppleMember(stream, file.UncompressedSize64, name, code, sideload, verified)
		closeErr := stream.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return appleBundleFailure("has an unreadable member")
		}
	}
	for name := range code {
		if !verified[name] {
			return appleBundleFailure("is missing declared code")
		}
	}
	return nil
}

func inspectAppleMember(stream io.Reader, size uint64, name string, code map[string]macho.Type, sideload bool, verified map[string]bool) error {
	limited := io.LimitReader(stream, int64(size)+1)
	var prefix [4]byte
	read, err := io.ReadFull(limited, prefix[:])
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return appleBundleFailure("has an unreadable member")
	}
	expected, declared := code[name]
	if appleMachOMagic(prefix[:read]) {
		if !declared {
			if !strings.HasSuffix(name, ".dylib") {
				return appleBundleFailure("contains unexpected code")
			}
			expected = macho.TypeDylib
		}
		found, err := readAppleMachO(limited, prefix[:], size)
		if err != nil {
			return err
		}
		if err := checkAppleMachO(found, expected, sideload); err != nil {
			return err
		}
		verified[name] = true
	} else if declared {
		return appleBundleFailure("declares code that is not a Mach-O binary")
	}
	if _, err := io.Copy(io.Discard, limited); err != nil {
		return appleBundleFailure("has an unreadable member")
	}
	return nil
}
