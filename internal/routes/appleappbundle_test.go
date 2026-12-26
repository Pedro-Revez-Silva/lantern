package routes

import (
	"archive/zip"
	"bytes"
	"debug/macho"
	"encoding/binary"
	"fmt"
	"maps"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/origin"
)

const (
	appleTestApp        = "Payload/Lantern.app/"
	appleTestExecutable = appleTestApp + "Lantern"
	appleTestCore       = appleTestApp + "Frameworks/LanternCore.framework/"
	appleTestUsage      = "Lantern connects to the Lantern server you enter when it is on your local network. It does not browse or scan your network."
)

type appleMachOOptions struct {
	CPU        macho.Cpu
	Platform   uint32
	LegacyOnly bool
	Foreign    bool
	Signed     bool
	Encrypted  bool
	BigEndian  bool
	Thin32     bool
}

func appleTestMachO(kind macho.Type, o appleMachOOptions) []byte {
	var order binary.ByteOrder = binary.LittleEndian
	if o.BigEndian {
		order = binary.BigEndian
	}
	cpu := o.CPU
	if cpu == 0 {
		cpu = macho.CpuArm64
	}
	platform := o.Platform
	if platform == 0 {
		platform = applePlatformIOS
	}
	command := func(code uint32, words ...uint32) []byte {
		raw := make([]byte, 8+4*len(words))
		order.PutUint32(raw, code)
		order.PutUint32(raw[4:], uint32(len(raw)))
		for i, word := range words {
			order.PutUint32(raw[8+4*i:], word)
		}
		return raw
	}
	var commands [][]byte
	if o.LegacyOnly {
		commands = append(commands, command(appleLoadVersionMinIOS, 0x00110000, 0x00110000))
	} else {
		commands = append(commands, command(appleLoadBuildVersion, platform, 0x00110000, 0x00110000, 0))
	}
	if o.Foreign {
		commands = append(commands, command(appleLoadVersionMinMacOS, 0x000e0000, 0x000e0000))
	}
	if o.Encrypted {
		commands = append(commands, command(appleLoadEncryptionInfo64, 0x4000, 0x4000, 1, 0))
	}
	if o.Signed {
		commands = append(commands, command(appleLoadCodeSignature, 0x8000, 0x100))
	}
	body := bytes.Join(commands, nil)
	header := make([]byte, 32)
	magic := uint32(macho.Magic64)
	if o.Thin32 {
		magic = macho.Magic32
	}
	order.PutUint32(header, magic)
	order.PutUint32(header[4:], uint32(cpu))
	order.PutUint32(header[12:], uint32(kind))
	order.PutUint32(header[16:], uint32(len(commands)))
	order.PutUint32(header[20:], uint32(len(body)))
	return append(append(header, body...), make([]byte, 64)...)
}

func appleTestFat(slices ...[]byte) []byte {
	header := make([]byte, 8+20*len(slices))
	binary.BigEndian.PutUint32(header, macho.MagicFat)
	binary.BigEndian.PutUint32(header[4:], uint32(len(slices)))
	offset := len(header)
	var body []byte
	for i, slice := range slices {
		entry := header[8+20*i:]
		binary.BigEndian.PutUint32(entry, uint32(macho.CpuArm64))
		binary.BigEndian.PutUint32(entry[8:], uint32(offset))
		binary.BigEndian.PutUint32(entry[12:], uint32(len(slice)))
		body = append(body, slice...)
		offset += len(slice)
	}
	return append(header, body...)
}

func appleTestPlistXML(values map[string]any) []byte {
	var out strings.Builder
	out.WriteString("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n")
	var write func(value any)
	write = func(value any) {
		switch item := value.(type) {
		case string:
			out.WriteString("<string>" + xmlEscape(item) + "</string>\n")
		case int:
			fmt.Fprintf(&out, "<integer>%d</integer>\n", item)
		case bool:
			fmt.Fprintf(&out, "<%t/>\n", item)
		case []any:
			out.WriteString("<array>\n")
			for _, child := range item {
				write(child)
			}
			out.WriteString("</array>\n")
		case map[string]any:
			out.WriteString("<dict>\n")
			for _, key := range slices.Sorted(maps.Keys(item)) {
				out.WriteString("<key>" + xmlEscape(key) + "</key>\n")
				write(item[key])
			}
			out.WriteString("</dict>\n")
		default:
			panic(fmt.Sprintf("unsupported plist value %T", value))
		}
	}
	write(values)
	out.WriteString("</plist>\n")
	return []byte(out.String())
}

func appleTestPlistBinary(values map[string]any) []byte {
	var objects [][]byte
	var add func(value any) int
	sized := func(marker byte, count int) []byte {
		if count < 15 {
			return []byte{marker | byte(count)}
		}
		return []byte{marker | 0x0f, 0x11, byte(count >> 8), byte(count)}
	}
	add = func(value any) int {
		index := len(objects)
		objects = append(objects, nil)
		switch item := value.(type) {
		case string:
			objects[index] = append(sized(0x50, len(item)), item...)
		case int:
			objects[index] = []byte{0x13, 0, 0, 0, 0, byte(item >> 24), byte(item >> 16), byte(item >> 8), byte(item)}
		case bool:
			objects[index] = []byte{0x08}
			if item {
				objects[index] = []byte{0x09}
			}
		case []any:
			refs := make([]byte, 0, 2*len(item))
			for _, child := range item {
				ref := add(child)
				refs = append(refs, byte(ref>>8), byte(ref))
			}
			objects[index] = append(sized(0xa0, len(item)), refs...)
		case map[string]any:
			keys := slices.Sorted(maps.Keys(item))
			refs := make([]byte, 0, 4*len(keys))
			for _, key := range keys {
				ref := add(key)
				refs = append(refs, byte(ref>>8), byte(ref))
			}
			for _, key := range keys {
				ref := add(item[key])
				refs = append(refs, byte(ref>>8), byte(ref))
			}
			objects[index] = append(sized(0xd0, len(keys)), refs...)
		default:
			panic(fmt.Sprintf("unsupported plist value %T", value))
		}
		return index
	}
	add(values)
	out := []byte("bplist00")
	offsets := make([]int, len(objects))
	for i, object := range objects {
		offsets[i] = len(out)
		out = append(out, object...)
	}
	table := len(out)
	for _, offset := range offsets {
		out = append(out, byte(offset>>24), byte(offset>>16), byte(offset>>8), byte(offset))
	}
	trailer := make([]byte, 32)
	trailer[6], trailer[7] = 4, 2
	binary.BigEndian.PutUint64(trailer[8:], uint64(len(objects)))
	binary.BigEndian.PutUint64(trailer[24:], uint64(table))
	return append(out, trailer...)
}

type appleIPAMember struct {
	Name string
	Data []byte
	Mode uint32
}

type appleIPAOptions struct {
	Kind    string
	Build   int
	Version string
	MinOS   string
	Home    string
	Binary  bool
	Info    func(map[string]any)
	Core    func(map[string]any)
	App     *appleMachOOptions
	Library *appleMachOOptions
	AppType macho.Type
	LibType macho.Type
}

func appleTestInfo(o appleIPAOptions) map[string]any {
	return map[string]any{
		"CFBundleIdentifier":             appleBundleID,
		"CFBundleExecutable":             "Lantern",
		"CFBundleShortVersionString":     o.Version,
		"CFBundleVersion":                fmt.Sprint(o.Build),
		"MinimumOSVersion":               o.MinOS,
		"CFBundleSupportedPlatforms":     []any{"iPhoneOS"},
		"UIDeviceFamily":                 []any{1, 2},
		"DTPlatformName":                 "iphoneos",
		"DTSDKName":                      "iphoneos26.0",
		"LanternDistributionKind":        o.Kind,
		"LanternHomeServer":              o.Home,
		"NSLocalNetworkUsageDescription": appleTestUsage,
	}
}

func appleIPAMembers(o appleIPAOptions) []appleIPAMember {
	if o.Kind == "" {
		o.Kind = "adhoc"
	}
	if o.Build == 0 {
		o.Build = 9
	}
	if o.Version == "" {
		o.Version = "2026.12.9"
	}
	if o.MinOS == "" {
		o.MinOS = "17.0"
	}
	if o.Home == "" {
		o.Home = appleTestOriginString
	}
	signed := o.Kind != "sideload"
	app := appleMachOOptions{Signed: signed}
	if o.App != nil {
		app = *o.App
	}
	library := appleMachOOptions{Signed: signed}
	if o.Library != nil {
		library = *o.Library
	}
	appType, libType := o.AppType, o.LibType
	if appType == 0 {
		appType = macho.TypeExec
	}
	if libType == 0 {
		libType = macho.TypeDylib
	}
	info := appleTestInfo(o)
	if o.Info != nil {
		o.Info(info)
	}
	core := map[string]any{"CFBundleIdentifier": appleCoreBundleID, "CFBundleExecutable": "LanternCore"}
	if o.Core != nil {
		o.Core(core)
	}
	encode := appleTestPlistXML
	if o.Binary {
		encode = appleTestPlistBinary
	}
	members := []appleIPAMember{
		{Name: "Payload/"},
		{Name: appleTestApp},
		{Name: appleTestApp + "Info.plist", Data: encode(info)},
		{Name: appleTestExecutable, Data: appleTestMachO(appType, app)},
		{Name: appleTestApp + "PkgInfo", Data: []byte("APPL????")},
		{Name: appleTestCore + "Info.plist", Data: encode(core)},
		{Name: appleTestCore + "LanternCore", Data: appleTestMachO(libType, library)},
	}
	if signed {
		members = append(members,
			appleIPAMember{Name: appleTestApp + "embedded.mobileprovision", Data: []byte("synthetic-profile")},
			appleIPAMember{Name: appleTestApp + "_CodeSignature/CodeResources", Data: []byte("synthetic-resources")},
			appleIPAMember{Name: appleTestCore + "_CodeSignature/CodeResources", Data: []byte("synthetic-resources")},
		)
	}
	return members
}

func packAppleIPA(members []appleIPAMember) string {
	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	for _, member := range members {
		header := &zip.FileHeader{Name: member.Name, Method: zip.Store}
		if member.Mode != 0 {
			header.CreatorVersion = 3<<8 | 20
			header.ExternalAttrs = member.Mode << 16
		}
		entry, err := writer.CreateHeader(header)
		if err != nil {
			panic(err)
		}
		if _, err := entry.Write(member.Data); err != nil {
			panic(err)
		}
	}
	if err := writer.Close(); err != nil {
		panic(err)
	}
	return buffer.String()
}

func appleIPA(o appleIPAOptions) string {
	return packAppleIPA(appleIPAMembers(o))
}

func appleBuild(kind string, build int, version string) (map[string]any, string) {
	data := appleIPA(appleIPAOptions{Kind: kind, Build: build, Version: version})
	fields := appleReleaseFields(data)
	if kind == "sideload" {
		fields = appleSideloadFields(data)
	}
	fields["distributionKind"] = kind
	fields["buildNumber"] = build
	fields["versionName"] = version
	return fields, data
}

func replaceAppleMember(members []appleIPAMember, name string, data []byte) []appleIPAMember {
	out := slices.Clone(members)
	for i := range out {
		if out[i].Name == name {
			out[i].Data = data
			return out
		}
	}
	panic("missing member " + name)
}

func withoutAppleMember(members []appleIPAMember, name string) []appleIPAMember {
	return slices.DeleteFunc(slices.Clone(members), func(member appleIPAMember) bool { return member.Name == name })
}

func loadAppleIPA(t *testing.T, fields map[string]any, data string) error {
	t.Helper()
	fields["sha256"] = api.Digest(data)
	fields["sizeBytes"] = len(data)
	app := NewAppleApp(AppleOptions{PublicOrigin: appleTestOrigin})
	t.Cleanup(app.Close)
	err := app.Load(writeAppleRelease(t, fields, data))
	if (err == nil) != (app.file != nil) {
		t.Fatalf("load state disagrees with its error: %v", err)
	}
	return err
}

func TestAppleLoadAcceptsRepresentativeBundles(t *testing.T) {
	fat := appleTestFat(appleTestMachO(macho.TypeExec, appleMachOOptions{Signed: true}), appleTestMachO(macho.TypeExec, appleMachOOptions{Signed: true, BigEndian: true}))
	swift := appleIPAMember{Name: appleTestApp + "Frameworks/libswiftCore.dylib", Data: appleTestMachO(macho.TypeDylib, appleMachOOptions{})}
	extension := []appleIPAMember{
		{Name: appleTestApp + "PlugIns/Share.appex/Info.plist", Data: appleTestPlistXML(map[string]any{"CFBundleExecutable": "Share", "CFBundleIdentifier": "local.lantern.apple.share"})},
		{Name: appleTestApp + "PlugIns/Share.appex/Share", Data: appleTestMachO(macho.TypeExec, appleMachOOptions{})},
	}
	for name, test := range map[string]struct {
		fields map[string]any
		data   string
	}{
		"adhoc":              {appleReleaseFields(appleTestData), appleTestData},
		"sideload":           {appleSideloadFields(appleSideloadData), appleSideloadData},
		"binary plist":       {appleSideloadFields(""), appleIPA(appleIPAOptions{Kind: "sideload", Binary: true})},
		"universal arm64":    {appleReleaseFields(""), packAppleIPA(replaceAppleMember(appleIPAMembers(appleIPAOptions{}), appleTestExecutable, fat))},
		"swift runtime":      {appleSideloadFields(""), packAppleIPA(append(appleIPAMembers(appleIPAOptions{Kind: "sideload"}), swift))},
		"declared extension": {appleSideloadFields(""), packAppleIPA(append(appleIPAMembers(appleIPAOptions{Kind: "sideload"}), extension...))},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if err := loadAppleIPA(t, test.fields, test.data); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestAppleLoadRejectsBundlesThatDoNotProveTheirBinaries(t *testing.T) {
	sideload := func(edit func([]appleIPAMember) []appleIPAMember) string {
		return packAppleIPA(edit(appleIPAMembers(appleIPAOptions{Kind: "sideload"})))
	}
	adhoc := func(edit func([]appleIPAMember) []appleIPAMember) string {
		return packAppleIPA(edit(appleIPAMembers(appleIPAOptions{})))
	}
	binary := func(kind macho.Type, o appleMachOOptions) func([]appleIPAMember) []appleIPAMember {
		return func(members []appleIPAMember) []appleIPAMember {
			return replaceAppleMember(members, appleTestExecutable, appleTestMachO(kind, o))
		}
	}
	library := func(kind macho.Type, o appleMachOOptions) func([]appleIPAMember) []appleIPAMember {
		return func(members []appleIPAMember) []appleIPAMember {
			return replaceAppleMember(members, appleTestCore+"LanternCore", appleTestMachO(kind, o))
		}
	}
	add := func(extra ...appleIPAMember) func([]appleIPAMember) []appleIPAMember {
		return func(members []appleIPAMember) []appleIPAMember { return append(members, extra...) }
	}
	info := func(edit func(map[string]any)) string {
		return appleIPA(appleIPAOptions{Kind: "sideload", Info: edit})
	}
	for name, test := range map[string]struct {
		sideload bool
		data     string
		want     string
	}{
		"opaque bytes":                 {true, "apple-ipa-bytes", "not a valid archive"},
		"simulator executable":         {true, sideload(binary(macho.TypeExec, appleMachOOptions{Platform: applePlatformIOSSimulator})), "simulator"},
		"simulator framework":          {true, sideload(library(macho.TypeDylib, appleMachOOptions{Platform: applePlatformIOSSimulator})), "simulator"},
		"mac catalyst executable":      {true, sideload(binary(macho.TypeExec, appleMachOOptions{Platform: 6})), "not built for iOS devices"},
		"legacy version only":          {true, sideload(binary(macho.TypeExec, appleMachOOptions{LegacyOnly: true})), "without an iOS device build version"},
		"foreign version command":      {true, sideload(binary(macho.TypeExec, appleMachOOptions{Foreign: true})), "not built for iOS devices"},
		"dylib as executable":          {true, sideload(binary(macho.TypeDylib, appleMachOOptions{})), "unexpected Mach-O file type"},
		"executable as framework":      {true, sideload(library(macho.TypeExec, appleMachOOptions{})), "unexpected Mach-O file type"},
		"x86 executable":               {true, sideload(binary(macho.TypeExec, appleMachOOptions{CPU: macho.CpuAmd64})), "not built for arm64"},
		"32-bit executable":            {true, sideload(binary(macho.TypeExec, appleMachOOptions{Thin32: true})), "not a 64-bit Mach-O"},
		"encrypted executable":         {true, sideload(binary(macho.TypeExec, appleMachOOptions{Encrypted: true})), "encrypted code"},
		"encrypted signed executable":  {false, adhoc(binary(macho.TypeExec, appleMachOOptions{Signed: true, Encrypted: true})), "encrypted code"},
		"signed sideload executable":   {true, sideload(binary(macho.TypeExec, appleMachOOptions{Signed: true})), "signed code in a sideload release"},
		"signed sideload framework":    {true, sideload(library(macho.TypeDylib, appleMachOOptions{Signed: true})), "signed code in a sideload release"},
		"sideload with profile":        {true, sideload(add(appleIPAMember{Name: appleTestApp + "embedded.mobileprovision", Data: []byte("profile")})), "signing material in a sideload release"},
		"sideload with code resources": {true, sideload(add(appleIPAMember{Name: appleTestApp + "_CodeSignature/CodeResources", Data: []byte("resources")})), "signing material in a sideload release"},
		"unsigned adhoc executable":    {false, adhoc(binary(macho.TypeExec, appleMachOOptions{})), "unsigned code in a signed release"},
		"adhoc without profile": {false, adhoc(func(members []appleIPAMember) []appleIPAMember {
			return withoutAppleMember(members, appleTestApp+"embedded.mobileprovision")
		}), "missing its signing material"},
		"sideload bundle as adhoc":  {false, appleSideloadData, "does not match the release description"},
		"adhoc bundle as sideload":  {true, appleTestData, "does not match the release description"},
		"other build":               {true, appleIPA(appleIPAOptions{Kind: "sideload", Build: 10}), "does not match the release description"},
		"other version":             {true, appleIPA(appleIPAOptions{Kind: "sideload", Version: "2026.12.10"}), "does not match the release description"},
		"other minimum OS":          {true, appleIPA(appleIPAOptions{Kind: "sideload", MinOS: "18.0"}), "does not match the release description"},
		"other home":                {true, appleIPA(appleIPAOptions{Kind: "sideload", Home: "https://other.example.net"}), "does not match the release description"},
		"other bundle identifier":   {true, info(func(values map[string]any) { values["CFBundleIdentifier"] = "local.lantern.other" }), "does not match the release description"},
		"simulator SDK":             {true, info(func(values map[string]any) { values["DTSDKName"] = "iphonesimulator26.0" }), "simulator SDK"},
		"simulator platform":        {true, info(func(values map[string]any) { values["CFBundleSupportedPlatforms"] = []any{"iPhoneSimulator"} }), "iPhoneOS device platform"},
		"mismatched usage text":     {true, info(func(values map[string]any) { values["NSLocalNetworkUsageDescription"] = "Other text" }), "permissions do not match"},
		"undeclared usage key":      {true, info(func(values map[string]any) { values["NSCameraUsageDescription"] = "Camera" }), "unapproved usage description"},
		"missing usage description": {true, info(func(values map[string]any) { delete(values, "NSLocalNetworkUsageDescription") }), "local network usage description"},
		"entitlement key in plist":  {true, info(func(values map[string]any) { values["com.apple.developer.networking.multicast"] = true }), "unapproved entitlement"},
		"missing executable name":   {true, info(func(values map[string]any) { delete(values, "CFBundleExecutable") }), "invalid executable name"},
		"traversing executable":     {true, info(func(values map[string]any) { values["CFBundleExecutable"] = "../Lantern" }), "invalid executable name"},
		"missing executable": {true, sideload(func(members []appleIPAMember) []appleIPAMember {
			return withoutAppleMember(members, appleTestExecutable)
		}), "missing declared code"},
		"missing framework binary": {true, sideload(func(members []appleIPAMember) []appleIPAMember {
			return withoutAppleMember(members, appleTestCore+"LanternCore")
		}), "missing declared code"},
		"missing framework plist": {true, sideload(func(members []appleIPAMember) []appleIPAMember {
			return withoutAppleMember(members, appleTestCore+"Info.plist")
		}), "LanternCore framework identity"},
		"wrong framework identity": {true, appleIPA(appleIPAOptions{Kind: "sideload", Core: func(values map[string]any) { values["CFBundleIdentifier"] = "local.lantern.other" }}), "LanternCore framework identity"},
		"text executable": {true, sideload(func(members []appleIPAMember) []appleIPAMember {
			return replaceAppleMember(members, appleTestExecutable, []byte("#!/bin/sh\n"))
		}), "not a Mach-O binary"},
		"undeclared nested code": {true, sideload(add(appleIPAMember{Name: appleTestApp + "Resources/helper", Data: appleTestMachO(macho.TypeExec, appleMachOOptions{})})), "unexpected code"},
		"undeclared framework":   {true, sideload(add(appleIPAMember{Name: appleTestApp + "Frameworks/Other.framework/Other", Data: appleTestMachO(macho.TypeDylib, appleMachOOptions{})})), "does not declare its executable"},
		"extension without an executable name": {true, sideload(add(
			appleIPAMember{Name: appleTestApp + "PlugIns/Share.appex/Info.plist", Data: appleTestPlistXML(map[string]any{"CFBundleIdentifier": "local.lantern.apple.share"})},
			appleIPAMember{Name: appleTestApp + "PlugIns/Share.appex/Share", Data: []byte("not code")},
		)), "does not declare its executable"},
		"simulator swift runtime":    {true, sideload(add(appleIPAMember{Name: appleTestApp + "Frameworks/libswiftCore.dylib", Data: appleTestMachO(macho.TypeDylib, appleMachOOptions{Platform: applePlatformIOSSimulator})})), "simulator"},
		"declared extension missing": {true, sideload(add(appleIPAMember{Name: appleTestApp + "PlugIns/Share.appex/Info.plist", Data: appleTestPlistXML(map[string]any{"CFBundleExecutable": "Share"})})), "missing declared code"},
		"declared extension is text": {true, sideload(add(
			appleIPAMember{Name: appleTestApp + "PlugIns/Share.appex/Info.plist", Data: appleTestPlistXML(map[string]any{"CFBundleExecutable": "Share"})},
			appleIPAMember{Name: appleTestApp + "PlugIns/Share.appex/Share", Data: []byte("not code")},
		)), "not a Mach-O binary"},
		"code in an unrecognized bundle": {true, sideload(add(
			appleIPAMember{Name: appleTestApp + "Resources/Tools.bundle/Info.plist", Data: appleTestPlistXML(map[string]any{"CFBundleExecutable": "Tools"})},
			appleIPAMember{Name: appleTestApp + "Resources/Tools.bundle/Tools", Data: appleTestMachO(macho.TypeExec, appleMachOOptions{})},
		)), "unrecognized nested bundle"},
		"malformed plist": {true, sideload(func(members []appleIPAMember) []appleIPAMember {
			return replaceAppleMember(members, appleTestApp+"Info.plist", []byte("<plist><dict><key>a</key></dict></plist>"))
		}), "malformed Info.plist"},
		"truncated load commands": {true, sideload(func(members []appleIPAMember) []appleIPAMember {
			return replaceAppleMember(members, appleTestExecutable, appleTestMachO(macho.TypeExec, appleMachOOptions{})[:40])
		}), "malformed Mach-O load command table"},
		"universal with a simulator slice": {true, sideload(func(members []appleIPAMember) []appleIPAMember {
			return replaceAppleMember(members, appleTestExecutable, appleTestFat(appleTestMachO(macho.TypeExec, appleMachOOptions{}), appleTestMachO(macho.TypeExec, appleMachOOptions{Platform: applePlatformIOSSimulator})))
		}), "simulator"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			fields := appleReleaseFields("")
			if test.sideload {
				fields = appleSideloadFields("")
			}
			err := loadAppleIPA(t, fields, test.data)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("got %v, want an error containing %q", err, test.want)
			}
		})
	}
}

func TestAppleLoadRejectsSideloadPermissionsThatDifferFromTheBundle(t *testing.T) {
	for name, edit := range map[string]func(map[string]any){
		"different text": func(permissions map[string]any) {
			permissions["privacy"] = map[string]any{"NSLocalNetworkUsageDescription": "Lantern uses your network."}
		},
		"empty privacy": func(permissions map[string]any) { permissions["privacy"] = map[string]any{} },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			fields := appleSideloadFields("")
			edit(fields["appPermissions"].(map[string]any))
			err := loadAppleIPA(t, fields, appleSideloadData)
			if err == nil || !strings.Contains(err.Error(), "permissions do not match") {
				t.Fatalf("got %v", err)
			}
		})
	}
}

func TestAppleLoadRejectsUnsafeArchiveStructure(t *testing.T) {
	base := func() []appleIPAMember { return appleIPAMembers(appleIPAOptions{Kind: "sideload"}) }
	file := func(name string) appleIPAMember { return appleIPAMember{Name: name, Data: []byte("welcome")} }
	prepend := func(first ...appleIPAMember) []appleIPAMember { return append(first, base()...) }
	for name, test := range map[string]struct {
		members []appleIPAMember
		want    string
	}{
		"file then folded directory":          {append(base(), file(appleTestApp+"Resources"), file(appleTestApp+"resources/welcome.txt")), "both a file and a directory"},
		"folded directory then file":          {append(base(), file(appleTestApp+"resources/welcome.txt"), file(appleTestApp+"Resources")), "both a file and a directory"},
		"file then explicit folded directory": {append(base(), file(appleTestApp+"Resources"), appleIPAMember{Name: appleTestApp + "resources/"}), "both a file and a directory"},
		"explicit folded directory then file": {append(base(), appleIPAMember{Name: appleTestApp + "resources/"}, file(appleTestApp+"Resources")), "both a file and a directory"},
		"file then exact directory":           {append(base(), file(appleTestApp+"Resources"), file(appleTestApp+"Resources/welcome.txt")), "both a file and a directory"},
		"exact directory then file":           {append(base(), file(appleTestApp+"Resources/welcome.txt"), file(appleTestApp+"Resources")), "both a file and a directory"},
		"deep folded ancestor":                {append(base(), file(appleTestApp+"Assets/Icons"), file(appleTestApp+"assets/icons/light/icon.png")), "differ only by case"},
		"folded files":                        {append(base(), file(appleTestApp+"Welcome.txt"), file(appleTestApp+"welcome.TXT")), "differ only by case"},
		"folded directories":                  {append(base(), file(appleTestApp+"Resources/a.txt"), file(appleTestApp+"resources/b.txt")), "differ only by case"},
		"folded explicit directories":         {append(base(), appleIPAMember{Name: appleTestApp + "Resources/"}, appleIPAMember{Name: appleTestApp + "RESOURCES/"}), "differ only by case"},
		"folded app root":                     {append(base(), file("payload/Lantern.app/welcome.txt")), "single Payload app bundle"},
		"duplicate file":                      {append(base(), file(appleTestApp+"PkgInfo")), "duplicate member paths"},
		"duplicate directory":                 {append(base(), appleIPAMember{Name: appleTestApp}), "duplicate member paths"},
		"second app":                          {append(base(), file("Payload/Other.app/Info.plist")), "single Payload app bundle"},
		"file outside the app":                {append(base(), file("Payload/readme.txt")), "single Payload app bundle"},
		"file outside the payload":            {append(base(), file("iTunesMetadata.plist")), "single Payload app bundle"},
		"directory outside the payload":       {append(base(), appleIPAMember{Name: "Symbols/"}), "single Payload app bundle"},
		"parent traversal":                    {append(base(), file(appleTestApp+"../escape.txt")), "unsafe member path"},
		"absolute path":                       {prepend(file("/Payload/Lantern.app/absolute.txt")), "unsafe member path"},
		"backslash path":                      {append(base(), file(appleTestApp+"a\\b.txt")), "unsafe member path"},
		"empty component":                     {append(base(), file(appleTestApp+"a//b.txt")), "unsafe member path"},
		"control character":                   {append(base(), file(appleTestApp+"a\nb.txt")), "unsafe member path"},
		"non-ASCII name":                      {append(base(), file(appleTestApp+"café.txt")), "unsafe member path"},
		"symbolic link":                       {append(base(), appleIPAMember{Name: appleTestApp + "link", Data: []byte("Info.plist"), Mode: 0o120777}), "unsupported member type"},
		"character device":                    {append(base(), appleIPAMember{Name: appleTestApp + "device", Mode: 0o020600}), "unsupported member type"},
		"file typed as a directory":           {append(base(), appleIPAMember{Name: appleTestApp + "typed", Data: []byte("x"), Mode: 0o040755}), "unsupported member type"},
		"directory typed as a file":           {append(base(), appleIPAMember{Name: appleTestApp + "typed/", Mode: 0o100644}), "unsupported member type"},
		"only directories":                    {[]appleIPAMember{{Name: "Payload/"}, {Name: appleTestApp}}, "single Payload app bundle"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			err := loadAppleIPA(t, appleSideloadFields(""), packAppleIPA(test.members))
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("got %v, want an error containing %q", err, test.want)
			}
		})
	}
}

func TestApplePlistParsersAgreeAndStayBounded(t *testing.T) {
	values := map[string]any{
		"CFBundleExecutable":         "Lantern",
		"CFBundleSupportedPlatforms": []any{"iPhoneOS"},
		"UIDeviceFamily":             []any{1, 2},
		"UIRequiresFullScreen":       true,
		"Nested":                     map[string]any{"Long": strings.Repeat("a", 300), "Flag": false},
	}
	fromXML, err := parseApplePlist(appleTestPlistXML(values))
	if err != nil {
		t.Fatal(err)
	}
	fromBinary, err := parseApplePlist(appleTestPlistBinary(values))
	if err != nil {
		t.Fatal(err)
	}
	for _, parsed := range []map[string]any{fromXML, fromBinary} {
		nested, _ := parsed["Nested"].(map[string]any)
		family, _ := parsed["UIDeviceFamily"].([]any)
		if parsed["CFBundleExecutable"] != "Lantern" || parsed["UIRequiresFullScreen"] != true || len(family) != 2 || family[1] != int64(2) ||
			nested["Long"] != strings.Repeat("a", 300) || nested["Flag"] != false {
			t.Fatalf("parsed %v", parsed)
		}
	}
	deep := "<plist>" + strings.Repeat("<array>", applePlistDepth+2) + strings.Repeat("</array>", applePlistDepth+2) + "</plist>"
	cyclic := []byte("bplist00\xa1\x00")
	cyclic = append(cyclic, 8)
	trailer := make([]byte, 32)
	trailer[6], trailer[7] = 1, 1
	binary.BigEndian.PutUint64(trailer[8:], 1)
	binary.BigEndian.PutUint64(trailer[24:], 10)
	cyclic = append(cyclic, trailer...)
	names := []string{"empty", "array root", "duplicate key", "deep", "cyclic", "truncated binary", "oversized", "unterminated"}
	sort.Strings(names)
	inputs := map[string][]byte{
		"empty":            nil,
		"array root":       []byte("<plist><array/></plist>"),
		"duplicate key":    []byte("<plist><dict><key>a</key><true/><key>a</key><false/></dict></plist>"),
		"deep":             []byte(deep),
		"cyclic":           cyclic,
		"truncated binary": []byte("bplist00"),
		"oversized":        bytes.Repeat([]byte(" "), applePlistBytes+1),
		"unterminated":     []byte("<plist><dict><key>a</key><string>b</string>"),
	}
	for _, name := range names {
		if parsed, err := parseApplePlist(inputs[name]); err == nil {
			t.Errorf("%s parsed as %v", name, parsed)
		}
	}
}

func TestAppleLoadAndServeCanonicalAuthoritiesWithPorts(t *testing.T) {
	for _, authority := range []string{"lantern.example.net:8443", "[2001:db8::1]:8443", "[2001:db8::1]", "192.0.2.10:8443"} {
		t.Run(authority, func(t *testing.T) {
			t.Parallel()
			home := "https://" + authority
			data := appleIPA(appleIPAOptions{Kind: "sideload", Home: home})
			fields := appleSideloadFields(data)
			fields["homeServer"] = home
			f := newAppleFixture(t, AppleOptions{PublicOrigin: origin.Origin{Scheme: "https", Host: authority}})
			if err := f.app.Load(writeAppleRelease(t, fields, data)); err != nil {
				t.Fatal(err)
			}
			w := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "", [2]string{"Host", authority})
			if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"homeServer":"`+home+`"`) {
				t.Fatalf("release on %s: %d %s", authority, w.Code, w.Body)
			}
			if w := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "", [2]string{"Host", "lantern.example.net"}); w.Code != http.StatusNotFound {
				t.Fatalf("release on another authority: %d %s", w.Code, w.Body)
			}
		})
	}
	for _, authority := range []string{
		"lantern.example.net.", "lantern.example.net.:8443", "lantern.example.net:443", "lantern.example.net:08443",
		"Lantern.example.net:8443", "lantern_app.example.net:8443", "[2001:0db8::1]:8443", "lantern.example.net:0",
	} {
		t.Run("rejects "+authority, func(t *testing.T) {
			t.Parallel()
			home := "https://" + authority
			data := appleIPA(appleIPAOptions{Kind: "sideload", Home: home})
			fields := appleSideloadFields(data)
			fields["homeServer"] = home
			app := NewAppleApp(AppleOptions{PublicOrigin: origin.Origin{Scheme: "https", Host: authority}})
			defer app.Close()
			if err := app.Load(writeAppleRelease(t, fields, data)); err == nil || app.file != nil {
				t.Fatalf("accepted the noncanonical authority %q", authority)
			}
		})
	}
}

func TestAppleBundleNamesAcceptOnlySafePrintableASCII(t *testing.T) {
	for name, want := range map[string]struct {
		trimmed   string
		directory bool
		ok        bool
	}{
		"":                           {},
		"/Payload/Lantern.app":       {},
		"Payload/Lantern.app/a\x1fb": {},
		"Payload/Lantern.app/a\x7fb": {},
		"Payload/Lantern.app/a\\b":   {},
		"Payload//Lantern.app":       {},
		"Payload/./Lantern.app":      {},
		"Payload/../Lantern.app":     {},
		"Payload/Lantern.app/a b~":   {trimmed: "Payload/Lantern.app/a b~", ok: true},
		"Payload/Lantern.app/":       {trimmed: "Payload/Lantern.app", directory: true, ok: true},
	} {
		trimmed, directory, ok := appleBundleName(name)
		if trimmed != want.trimmed || directory != want.directory || ok != want.ok {
			t.Errorf("%q: got %q %v %v", name, trimmed, directory, ok)
		}
	}
}

func TestApplePlistSizeLimitIsExact(t *testing.T) {
	document := appleTestPlistXML(map[string]any{"CFBundleExecutable": "Lantern"})
	atLimit := append(append([]byte(nil), document...), bytes.Repeat([]byte(" "), applePlistBytes-len(document))...)
	parsed, err := parseApplePlist(atLimit)
	if err != nil || parsed["CFBundleExecutable"] != "Lantern" {
		t.Fatalf("property list at the limit: %v %v", parsed, err)
	}
	if parsed, err := parseApplePlist(append(atLimit, ' ')); err == nil {
		t.Fatalf("property list past the limit parsed as %v", parsed)
	}
}

func TestApplePublishAndLoadPlistEncoding(t *testing.T) {
	root := t.TempDir()
	state := filepath.Join(root, "state")
	ipa := filepath.Join(root, "app.ipa")
	publish := func(build int, output string, bom bool) ([]byte, error) {
		t.Helper()
		version := fmt.Sprintf("2026.12.%d", build)
		members := appleIPAMembers(appleIPAOptions{
			Kind: "sideload", Build: build, Version: version,
			Info: func(info map[string]any) { info["CFBundleIconName"] = "AppIcon" },
		})
		members = append(members, appleIPAMember{Name: appleTestApp + "Assets.car", Data: []byte("asset")})
		for i, member := range members {
			if bom && member.Name == appleTestApp+"Info.plist" {
				members[i].Data = append([]byte("\ufeff"), member.Data...)
			}
		}
		if err := os.WriteFile(ipa, []byte(packAppleIPA(members)), 0600); err != nil {
			t.Fatal(err)
		}
		return exec.Command("python3", "-B", "../../scripts/build-apple-release.py", "publish",
			"--kind", "sideload", "--version", version, "--build", fmt.Sprint(build),
			"--home-server", appleTestOriginString, "--ipa", ipa, "--state-dir", state,
			"--output", output).CombinedOutput()
	}
	release := filepath.Join(root, "release")
	if out, err := publish(9, release, false); err != nil {
		t.Fatalf("publish: %v: %s", err, out)
	}
	app := NewAppleApp(AppleOptions{PublicOrigin: appleTestOrigin})
	t.Cleanup(app.Close)
	if err := app.Load(release); err != nil {
		t.Fatal(err)
	}
	ledger := filepath.Join(state, "versions-local.lantern.apple.json")
	before, err := os.ReadFile(ledger)
	if err != nil {
		t.Fatal(err)
	}
	next := filepath.Join(root, "next")
	if out, err := publish(10, next, true); err == nil || !bytes.Contains(out, []byte("Info.plist is malformed")) {
		t.Fatalf("expected rejection of UTF-8 BOM, got %v: %s", err, out)
	}
	if _, err := os.Stat(next); !os.IsNotExist(err) {
		t.Fatalf("unexpected release directory: %v", err)
	}
	if after, err := os.ReadFile(ledger); err != nil || !bytes.Equal(before, after) {
		t.Fatalf("publication ledger changed after rejection: %v", err)
	}
}

func TestAppleLoadRejectsZIPWithDecoyEndRecord(t *testing.T) {
	decoy := []byte(packAppleIPA([]appleIPAMember{{Name: "decoy"}}))
	hidden := appleSideloadData + "x"
	binary.LittleEndian.PutUint16(decoy[len(decoy)-2:], uint16(len(hidden)))
	data := string(decoy) + hidden
	err := loadAppleIPA(t, appleSideloadFields(""), data)
	if err == nil || !strings.Contains(err.Error(), "invalid ZIP end record") {
		t.Fatalf("expected rejection before ZIP indexing, got %v", err)
	}
}

func TestAppleZIPBudgetRejectsOversizedIndexAndDeepPaths(t *testing.T) {
	eocd := func(entries uint16, cdSize uint32, cdOffset uint32) []byte {
		buf := make([]byte, 22)
		binary.LittleEndian.PutUint32(buf[0:4], 0x06054b50)
		binary.LittleEndian.PutUint16(buf[8:10], entries)
		binary.LittleEndian.PutUint16(buf[10:12], entries)
		binary.LittleEndian.PutUint32(buf[12:16], cdSize)
		binary.LittleEndian.PutUint32(buf[16:20], cdOffset)
		return buf
	}
	tooMany := eocd(appleBundleEntries+1, 100, 0)
	if err := inspectAppleZIPBudget(bytes.NewReader(tooMany), int64(len(tooMany))); err == nil || !strings.Contains(err.Error(), "members") {
		t.Fatalf("expected member cap error, got %v", err)
	}
	hugeCD := make([]byte, appleBundleCentralDirMax+1+22)
	copy(hugeCD[len(hugeCD)-22:], eocd(1, appleBundleCentralDirMax+1, 0))
	if err := inspectAppleZIPBudget(bytes.NewReader(hugeCD), int64(len(hugeCD))); err == nil || !strings.Contains(err.Error(), "central directory") {
		t.Fatalf("expected central directory cap error, got %v", err)
	}
	longName := "Payload/Lantern.app/" + strings.Repeat("a", appleBundleMemberPathMax)
	if _, _, ok := appleBundleName(longName); ok {
		t.Fatalf("accepted overlong member path (%d bytes)", len(longName))
	}
	deepName := "Payload/Lantern.app/" + strings.Repeat("d/", appleBundleMemberDepthMax) + "f"
	if _, _, ok := appleBundleName(deepName); ok {
		t.Fatalf("accepted over-deep member path")
	}
	cdHeader := make([]byte, 46)
	binary.LittleEndian.PutUint32(cdHeader[0:4], 0x02014b50)
	lied := append(append(append([]byte(nil), cdHeader...), cdHeader...), eocd(1, uint32(len(cdHeader)*2), 0)...)
	if err := inspectAppleZIPBudget(bytes.NewReader(lied), int64(len(lied))); err == nil || !strings.Contains(err.Error(), "central directory") {
		t.Fatalf("expected lied central-directory count error, got %v", err)
	}
	gapped := append(append(append([]byte(nil), cdHeader...), cdHeader...), eocd(1, uint32(len(cdHeader)), 0)...)
	if err := inspectAppleZIPBudget(bytes.NewReader(gapped), int64(len(gapped))); err == nil || !strings.Contains(err.Error(), "central directory") {
		t.Fatalf("expected central-directory gap error, got %v", err)
	}
}
