package routes

import (
	"errors"
	"strings"

	"lantern/internal/api"
	"lantern/internal/catalogue"
)

func committedMetadataError(err error) error {
	if errors.Is(err, catalogue.ErrUnprovenDate) {
		return api.ErrUnproven
	}
	return err
}

func replaceFirstSpace(text string) string {
	if at := strings.IndexByte(text, ' '); at >= 0 {
		return text[:at] + "T" + text[at+1:]
	}
	return text
}
