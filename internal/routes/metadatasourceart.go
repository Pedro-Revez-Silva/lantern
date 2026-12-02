package routes

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"lantern/internal/api"
)

type metadataImageFile struct {
	sha, mime     string
	width, height int
	data          []byte
}

func jpegMetadataDimensions(b []byte) (int, int) {
	if len(b) < 4 || b[0] != 0xff || b[1] != 0xd8 || b[2] != 0xff {
		return 0, 0
	}
	i := 2
	for range 4096 {
		if i+3 >= len(b) || b[i] != 0xff {
			return 0, 0
		}
		marker := b[i+1]
		for marker == 0xff && i+2 < len(b) {
			i++
			marker = b[i+1]
		}
		i += 2
		if marker == 0xd8 || marker == 0x01 || (marker >= 0xd0 && marker <= 0xd7) {
			continue
		}
		if marker == 0xd9 || marker == 0xda || i+1 >= len(b) {
			return 0, 0
		}
		n := int(binary.BigEndian.Uint16(b[i : i+2]))
		if n < 2 {
			return 0, 0
		}
		if marker >= 0xc0 && marker <= 0xcf && marker != 0xc4 && marker != 0xc8 && marker != 0xcc {
			if i+7 > len(b) || n < 7 {
				return 0, 0
			}
			return int(binary.BigEndian.Uint16(b[i+5 : i+7])), int(binary.BigEndian.Uint16(b[i+3 : i+5]))
		}
		i += n
	}
	return 0, 0
}

func pngMetadataDimensions(b []byte) (int, int) {
	if len(b) < 33 || !bytes.Equal(b[:8], []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}) ||
		binary.BigEndian.Uint32(b[8:12]) != 13 || string(b[12:16]) != "IHDR" {
		return 0, 0
	}
	return int(binary.BigEndian.Uint32(b[16:20])), int(binary.BigEndian.Uint32(b[20:24]))
}

func webpMetadataDimensions(b []byte) (int, int) {
	if len(b) < 30 || string(b[:4]) != "RIFF" || string(b[8:12]) != "WEBP" {
		return 0, 0
	}
	switch string(b[12:16]) {
	case "VP8 ":
		if b[23] != 0x9d || b[24] != 0x01 || b[25] != 0x2a {
			return 0, 0
		}
		return int(binary.LittleEndian.Uint16(b[26:28]) & 0x3fff), int(binary.LittleEndian.Uint16(b[28:30]) & 0x3fff)
	case "VP8L":
		if b[20] != 0x2f {
			return 0, 0
		}
		v := binary.LittleEndian.Uint32(b[21:25])
		return int(v&0x3fff) + 1, int((v>>14)&0x3fff) + 1
	case "VP8X":
		u24 := func(v []byte) int { return int(v[0]) | int(v[1])<<8 | int(v[2])<<16 }
		return u24(b[24:27]) + 1, u24(b[27:30]) + 1
	}
	return 0, 0
}

func checkMetadataImage(data []byte, declared string) *metadataImageFile {
	if len(data) < 24 || len(data) > jellyfinImageLimit {
		return nil
	}
	contentType, _, _ := strings.Cut(declared, ";")
	contentType = strings.ToLower(strings.TrimSpace(contentType))
	for _, format := range []struct {
		mime string
		size func([]byte) (int, int)
	}{
		{"image/jpeg", jpegMetadataDimensions}, {"image/png", pngMetadataDimensions}, {"image/webp", webpMetadataDimensions},
	} {
		width, height := format.size(data)
		if width == 0 && height == 0 {
			continue
		}
		if contentType != "" && contentType != format.mime && !(format.mime == "image/jpeg" && contentType == "image/jpg") {
			return nil
		}
		if width < 16 || height < 16 || width > 8192 || height > 8192 || int64(width)*int64(height) > 40000000 {
			return nil
		}
		hash := sha256.Sum256(data)
		return &metadataImageFile{sha: hex.EncodeToString(hash[:]), mime: format.mime, width: width, height: height, data: data}
	}
	return nil
}

func (c jellyfinMetadataConfig) image(ctx context.Context, item, slot, tag string) (string, *metadataImageFile, error) {
	if tag == "" {
		return "none", nil, nil
	}
	if !metadataReviewID.MatchString(item) || !jellyfinMetadataTag.MatchString(tag) {
		return "unavailable", nil, nil
	}
	resource, width := "Primary", "780"
	if slot == "backdrop" {
		resource, width = "Backdrop/0", "1920"
	}
	status, declared, data, err := c.get(ctx, "Items/"+item+"/Images/"+resource,
		[]metadataParameter{{"tag", tag}, {"quality", "90"}, {"maxWidth", width}}, "image/jpeg, image/png, image/webp", jellyfinImageLimit)
	if status == 401 || status == 403 {
		return "", nil, api.Fail(502, jellyfinMetadataRefused)
	}
	if err != nil || status != 200 {
		return "unavailable", nil, nil
	}
	image := checkMetadataImage(data, declared)
	if image == nil {
		return "unavailable", nil, nil
	}
	return "ok", image, nil
}

func importedArtURL(titleID, slot, hash string) (string, error) {
	encoded, err := encodeURIComponent(titleID)
	if err != nil || len(hash) < 32 {
		return "", api.ErrUnproven
	}
	return "/api/artwork/" + encoded + "/" + slot + "/" + hash[:32], nil
}

func publishMetadataArtwork(w *api.Writing, titleID, slot, server, item, changeID string, at int64, image metadataImageFile) (string, error) {
	return publishImportedArtwork(w, titleID, slot, "jellyfin", server, item, changeID, at, image)
}

func publishImportedArtwork(w *api.Writing, titleID, slot, source, server, item, changeID string, at int64, image metadataImageFile) (string, error) {
	if _, err := w.Exec(`INSERT OR IGNORE INTO artwork_blobs(sha256,mime,width,height,size,bytes,created_at) VALUES(?,?,?,?,?,?,?)`,
		image.sha, image.mime, image.width, image.height, len(image.data), image.data, at); err != nil {
		return "", err
	}
	var previous string
	err := w.QueryRow("SELECT sha256 FROM title_artwork WHERE title_id=? AND slot=?", titleID, slot).Scan(&previous)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	if _, err := w.Exec(`INSERT INTO title_artwork(title_id,slot,sha256,source,source_server,source_item,change_id,at)
		VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(title_id,slot) DO UPDATE SET sha256=excluded.sha256,source=excluded.source,
		source_server=excluded.source_server,source_item=excluded.source_item,change_id=excluded.change_id,at=excluded.at`,
		titleID, slot, image.sha, source, server, item, changeID, at); err != nil {
		return "", err
	}
	if previous != "" && previous != image.sha {
		if _, err := w.Exec(`DELETE FROM artwork_blobs WHERE sha256=? AND NOT EXISTS(SELECT 1 FROM title_artwork WHERE sha256=?)`, previous, previous); err != nil {
			return "", err
		}
	}
	return importedArtURL(titleID, slot, image.sha)
}

func (h MetadataService) metadataSourceReviewArt(r *api.Request, reviewID, ref, slot string) (api.Response, error) {
	var image metadataImageFile
	err := r.Read(func(s *api.Scope) error {
		row, err := ownMetadataReview(s, reviewID)
		if err != nil {
			return err
		}
		if row.state != "pending" || row.expires <= s.Now() {
			return api.Fail(404, "This image is not available.")
		}
		err = s.QueryRow("SELECT mime,bytes FROM metadata_source_review_art WHERE review_id=? AND ref=? AND slot=?", reviewID, ref, slot).Scan(&image.mime, &image.data)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(404, "This image is not available.")
		}
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.Response{
		Status: 200, ContentType: image.mime, CacheControl: "private, no-store",
		Stream: func(w http.ResponseWriter, status int) {
			w.Header().Set("Content-Length", strconv.Itoa(len(image.data)))
			w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
			w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
			w.WriteHeader(status)
			_, _ = w.Write(image.data)
		},
	}, nil
}
