package subtitleevidence

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
	"math/big"
	"os"
	"regexp"
	"strconv"
	"strings"
	"syscall"

	"lantern/internal/jsjson"
)

const MaxCaptionBytes = 2_000_000

type Identity [4]string

func FileIdentity(path string) (Identity, bool) {
	var stat syscall.Stat_t
	if syscall.Stat(path, &stat) != nil {
		return Identity{}, false
	}
	return statIdentity(stat)
}

func descriptorIdentity(file *os.File) (Identity, bool) {
	var stat syscall.Stat_t
	if syscall.Fstat(int(file.Fd()), &stat) != nil {
		return Identity{}, false
	}
	return statIdentity(stat)
}

func statIdentity(stat syscall.Stat_t) (Identity, bool) {
	mtime := new(big.Int).Mul(big.NewInt(stat.Mtim.Sec), big.NewInt(1_000_000_000))
	mtime.Add(mtime, big.NewInt(stat.Mtim.Nsec))
	return Identity{strconv.FormatUint(stat.Dev, 10), strconv.FormatUint(stat.Ino, 10), strconv.FormatInt(stat.Size, 10),
		mtime.String()}, stat.Mode&syscall.S_IFMT == syscall.S_IFREG
}

var decimal = regexp.MustCompile(`^[0-9]{1,20}$`)

func ParseFingerprint(value any) (Identity, bool) {
	var identity Identity
	text, ok := value.(string)
	if !ok {
		return identity, false
	}
	parts := strings.Split(text, ":")
	if len(parts) != len(identity) {
		return identity, false
	}
	for i, part := range parts {
		if !decimal.MatchString(part) {
			return identity, false
		}
		identity[i] = strings.TrimLeft(part, "0")
		if identity[i] == "" {
			identity[i] = "0"
		}
	}
	return identity, true
}

type CaptionRead struct {
	SHA      string
	Identity Identity
	Reason   string
}

func ReadCaption(file *os.File, path string) CaptionRead {
	unreadable := CaptionRead{Reason: "caption_unreadable"}
	if file == nil {
		return unreadable
	}
	before, ok := descriptorIdentity(file)
	if !ok {
		return unreadable
	}
	size, _ := strconv.ParseInt(before[2], 10, 64)
	if size < 0 || size > MaxCaptionBytes {
		return unreadable
	}
	hash := sha256.New()
	count, err := io.Copy(hash, io.LimitReader(file, size+1))
	if err != nil {
		return unreadable
	}
	after, stillOpen := descriptorIdentity(file)
	named, namedOK := FileIdentity(path)
	if count != size || !stillOpen || !namedOK || before != after || after != named {
		return CaptionRead{Reason: "changed"}
	}
	return CaptionRead{SHA: hex.EncodeToString(hash.Sum(nil)), Identity: after}
}

type Caption struct {
	ID, Language, Path string
}

type Evidence struct {
	CaptionID string  `json:"captionId"`
	Status    string  `json:"status"`
	Timing    string  `json:"timing"`
	Reason    *string `json:"reason"`
}

func Unavailable(captionID, reason string) Evidence {
	return Evidence{captionID, "unavailable", "unknown", &reason}
}

var captionSHA = regexp.MustCompile(`^[0-9a-f]{64}$`)

func Evaluate(config MappingSet, caption Caption, media Identity, read CaptionRead, owner OwnerCaption) Evidence {
	id := caption.ID
	if owner.Match == Missing {
		return Unavailable(id, "no_record")
	}
	if owner.Match == Ambiguous {
		return Unavailable(id, "catalogue_unavailable")
	}
	mediaFingerprint, mediaOK := ParseFingerprint(owner.MediaFingerprint)
	captionFingerprint, captionOK := ParseFingerprint(owner.Fingerprint)
	if !mediaOK || !captionOK {
		return Unavailable(id, "catalogue_unavailable")
	}
	if mediaFingerprint != media || captionFingerprint != media {
		return Unavailable(id, "changed")
	}
	sha, shaOK := owner.SHA.(string)
	record, recordOK := owner.Data.(string)
	if !shaOK || !captionSHA.MatchString(sha) || !recordOK {
		return Unavailable(id, "catalogue_unavailable")
	}
	value, err := jsjson.Parse(record)
	data, ok := value.(*jsjson.Object)
	if err != nil || !ok || get(data, "sha") != sha {
		return Unavailable(id, "catalogue_unavailable")
	}
	path, ok := get(data, "output").(string)
	if get(data, "internal_source") == true || !ok || config.ToLocal(path) != caption.Path {
		return Unavailable(id, "no_record")
	}
	if read.Reason != "" {
		return Unavailable(id, read.Reason)
	}
	if read.SHA != sha {
		return Unavailable(id, "changed")
	}
	if owner.Reported {
		return Unavailable(id, "reported")
	}
	status, timing := projectClaims(data)
	return Evidence{id, status, timing, nil}
}

func get(value any, key string) any {
	object, ok := value.(*jsjson.Object)
	if !ok {
		return nil
	}
	result, _ := object.Get(key)
	return result
}

func projectClaims(data *jsjson.Object) (string, string) {
	timing := "unknown"
	switch get(get(data, "timing"), "method") {
	case "sampled_word_timestamps", "sampled_text_audio_alignment":
		timing = "sampled"
	case "ffsubsync_vad":
		timing = "speech_aligned"
	case "ffsubsync_subtitle_reference":
		timing = "reference_aligned"
	case "inherited_accepted_source_timestamps":
		timing = "inherited"
	}
	content := get(data, "content")
	claim := get(content, "status")
	if claim == "translated_text_unverified" || claim == "translated_from_accepted_subtitle" || get(content, "translation_words_unverified") == true {
		if timing == "sampled" {
			timing = "unknown"
		}
		return "translated_unverified", timing
	}
	if claim == "verified_samples" {
		return "sampled", timing
	}
	if claim == "not_checked" && timing != "unknown" && timing != "sampled" {
		return "timing_only", timing
	}
	return "unverified", "unknown"
}
