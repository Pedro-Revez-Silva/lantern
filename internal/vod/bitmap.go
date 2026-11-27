package vod

import (
	"context"
	"encoding/binary"
	"math"
	"sort"
)

const (
	BitmapScreensPerChunk = 48
	BitmapChunkPixels     = 4 * 1048576
	bitmapDecodedPixels   = 4 * 1048576
)

type BitmapSelection string

const (
	BitmapAll    BitmapSelection = "all"
	BitmapForced BitmapSelection = "forced-only"
)

type BitmapSize struct {
	Width  int `json:"width"`
	Height int `json:"height"`
}

type bitmapPoint struct{ x, y int }

func captionUint16(data []byte) int { return int(binary.BigEndian.Uint16(data)) }

type captionRect struct{ x, y, width, height uint16 }

type captionPlacement struct {
	object, palette, x, y int
	crop                  captionRect
	forced                bool
}

func (c captionPlacement) rectangle(o captionObject) captionRect {
	if c.crop.width != 0 {
		return c.crop
	}
	return captionRect{width: uint16(o.width), height: uint16(o.height)}
}

type captionPalette [256 * 4]byte

type captionObject struct {
	width, height int
	rle           []byte
	decode        func(context.Context, []byte) error
}

func (o captionObject) pixels(ctx context.Context, pixels []byte) error {
	if o.decode != nil {
		return o.decode(ctx, pixels)
	}
	return walkPGS(ctx, o, pixels)
}

type captionScreen struct {
	at      float64
	palette int
	objects []captionPlacement
}

type BitmapTrack struct {
	width, height int
	forced, bytes int
	screens       []captionScreen
	objects       []captionObject
	palettes      []*captionPalette
}

func (t *BitmapTrack) Size() (width, height int) { return t.width, t.height }

func (t *BitmapTrack) Bytes() int { return t.bytes }

func (t *BitmapTrack) ForcedObjects() int { return t.forced }

type BitmapOverlay struct {
	From, To      float64
	X, Y          int
	Width, Height int
	Row           int
}

type BitmapAtlas struct {
	Pixels        []byte
	Width, Height int
	Overlays      []BitmapOverlay
}

type visibleCaption struct {
	screen   captionScreen
	from, to float64
}

func visuallyEqual(a, b captionScreen) bool {
	if a.palette != b.palette || len(a.objects) != len(b.objects) {
		return false
	}
	for i, left := range a.objects {
		right := b.objects[i]
		left.forced, right.forced = false, false
		if left != right {
			return false
		}
	}
	return true
}

func (t *BitmapTrack) visible(start, length float64, selection BitmapSelection) ([]visibleCaption, error) {
	end := start + length
	if !finite(start, end) || length <= 0 || (selection != BitmapAll && selection != BitmapForced) {
		return nil, ErrPlan
	}
	first := sort.Search(len(t.screens), func(i int) bool { return t.screens[i].at > start })
	var visible []visibleCaption
	for i := max(0, first-1); i < len(t.screens) && t.screens[i].at < end; i++ {
		screen := t.screens[i]
		from, to := math.Max(screen.at, start), end
		if i+1 < len(t.screens) {
			to = math.Min(end, t.screens[i+1].at)
		}
		if to <= from || len(screen.objects) == 0 {
			continue
		}
		if selection == BitmapForced {
			var selected []captionPlacement
			for _, object := range screen.objects {
				if object.forced {
					selected = append(selected, object)
				}
			}
			if len(selected) == 0 {
				continue
			}
			screen.objects = selected
		}
		if n := len(visible); n > 0 {
			previous := &visible[n-1]
			if previous.to == from && visuallyEqual(previous.screen, screen) {
				previous.to = to
				continue
			}
		}
		visible = append(visible, visibleCaption{screen: screen, from: from, to: to})
		if len(visible) > BitmapScreensPerChunk {
			return nil, &Failure{Status: 503, Message: "These burned-in captions change too often for the bounded renderer."}
		}
	}
	return visible, nil
}

func (t *BitmapTrack) HasCaptions(start, length float64, selection BitmapSelection) (bool, error) {
	screens, err := t.visible(start, length, selection)
	return len(screens) != 0, err
}

func (t *BitmapTrack) Render(ctx context.Context, start, length float64, selection BitmapSelection) (*BitmapAtlas, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	screens, err := t.visible(start, length, selection)
	if err != nil || len(screens) == 0 {
		return nil, err
	}
	decoded := make(map[int][]byte)
	decodedPixels := 0
	for _, screen := range screens {
		for _, placement := range screen.screen.objects {
			if _, exists := decoded[placement.object]; exists {
				continue
			}
			decoded[placement.object] = nil
			object := t.objects[placement.object]
			decodedPixels += object.width * object.height
			if decodedPixels > bitmapDecodedPixels {
				return nil, &Failure{Status: 503, Message: "These burned-in captions exceed the decoded image memory budget."}
			}
		}
	}
	atlas := &BitmapAtlas{Overlays: make([]BitmapOverlay, 0, len(screens))}
	for _, screen := range screens {
		overlay := t.overlay(screen, start, atlas.Height)
		atlas.Width = max(atlas.Width, overlay.Width)
		atlas.Height += overlay.Height
		atlas.Overlays = append(atlas.Overlays, overlay)
	}
	if atlas.Height > BitmapChunkPixels/atlas.Width {
		return nil, &Failure{Status: 503, Message: "These burned-in captions are too large for the bounded renderer."}
	}
	plane := atlas.Width * atlas.Height
	atlas.Pixels = make([]byte, plane*4)
	for i := 0; i < plane; i++ {
		atlas.Pixels[i] = 16
		atlas.Pixels[plane+i] = 128
		atlas.Pixels[2*plane+i] = 128
	}
	for i, screen := range screens {
		for _, placement := range screen.screen.objects {
			object := t.objects[placement.object]
			pixels := decoded[placement.object]
			if pixels == nil {
				pixels = make([]byte, object.width*object.height)
				if err := object.pixels(ctx, pixels); err != nil {
					return nil, err
				}
				decoded[placement.object] = pixels
			}
			palette := placement.palette
			if palette < 0 {
				palette = screen.screen.palette
			}
			if err := t.draw(ctx, atlas, atlas.Overlays[i], placement, object, pixels, t.palettes[palette]); err != nil {
				return nil, err
			}
		}
	}
	return atlas, nil
}

func (t *BitmapTrack) overlay(c visibleCaption, start float64, row int) BitmapOverlay {
	left, top, right, bottom := t.width, t.height, 0, 0
	for _, placement := range c.screen.objects {
		rect := placement.rectangle(t.objects[placement.object])
		left = min(left, placement.x)
		top = min(top, placement.y)
		right = max(right, min(t.width, placement.x+int(rect.width)))
		bottom = max(bottom, min(t.height, placement.y+int(rect.height)))
	}
	left = min(left, t.width-1) &^ 1
	top = min(top, t.height-1) &^ 1
	return BitmapOverlay{From: c.from - start, To: c.to - start, X: left, Y: top,
		Width: max(2, (right-left+1)&^1), Height: max(2, (bottom-top+1)&^1), Row: row}
}

func (t *BitmapTrack) draw(ctx context.Context, atlas *BitmapAtlas, overlay BitmapOverlay, c captionPlacement, object captionObject, pixels []byte, palette *captionPalette) error {
	plane := atlas.Width * atlas.Height
	rect := c.rectangle(object)
	left, top := c.x-overlay.X, c.y-overlay.Y
	x0, y0 := max(0, -left), max(0, -top)
	x1 := min(int(rect.width), overlay.Width-left, t.width-c.x)
	y1 := min(int(rect.height), overlay.Height-top, t.height-c.y)
	for y := y0; y < y1; y++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		for x := x0; x < x1; x++ {
			p := int(pixels[(y+int(rect.y))*object.width+x+int(rect.x)]) * 4
			alpha := float64(palette[p+3])
			if alpha == 0 {
				continue
			}
			at := (overlay.Row+top+y)*atlas.Width + left + x
			under := float64(atlas.Pixels[3*plane+at])
			out := alpha + under*(255-alpha)/255
			mix := func(top, bottom byte) byte {
				return byte(Round((float64(top)*alpha + float64(bottom)*under*(255-alpha)/255) / out))
			}
			atlas.Pixels[at] = mix(palette[p], atlas.Pixels[at])
			atlas.Pixels[plane+at] = mix(palette[p+2], atlas.Pixels[plane+at])
			atlas.Pixels[2*plane+at] = mix(palette[p+1], atlas.Pixels[2*plane+at])
			atlas.Pixels[3*plane+at] = byte(Round(out))
		}
	}
	return nil
}
