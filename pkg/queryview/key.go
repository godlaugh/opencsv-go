// Package queryview provides bounded on-disk query views, independent of UI sessions.
package queryview

import (
	"encoding/binary"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/text/width"
)

type Mode string

const (
	Auto   Mode = "auto"
	Text   Mode = "text"
	Number Mode = "number"
	Date   Mode = "date"
	Length Mode = "length"
)

var decimalSyntax = regexp.MustCompile(`^([+-]?)(?:(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$`)

// Key encodes the declared type/category policy once; byte comparison is total.
// For a fixed mode and direction, distinct encodings are prefix-free.
func Key(value string, mode Mode, descending bool) []byte {
	if value == "" {
		return []byte{255}
	}
	category := byte(0)
	var payload []byte
	switch mode {
	case Number:
		var ok bool
		payload, ok = numberKey(value)
		if !ok {
			category, payload = 1, []byte(value)
		}
	case Date:
		var ok bool
		payload, ok = dateKey(value)
		if !ok {
			category, payload = 1, []byte(value)
		}
	case Length:
		payload = signedKey(int64(utf8.RuneCountInString(value)))
	case Text:
		payload = []byte(value)
	default:
		var ok bool
		payload, ok = numberKey(value)
		if !ok {
			category = 1
			payload, ok = dateKey(value)
			if !ok {
				category, payload = 2, []byte(value)
			}
		}
	}
	// Escape zero bytes and terminate: complementing now reverses prefix order too.
	key := make([]byte, 1, 2*len(payload)+3)
	key[0] = category
	for _, b := range payload {
		if b == 0 {
			key = append(key, 0, 255)
		} else {
			key = append(key, b)
		}
	}
	key = append(key, 0, 0)
	if descending {
		for i := 1; i < len(key); i++ {
			key[i] = ^key[i]
		}
	}
	return key
}

func signedKey(value int64) []byte {
	var encoded [8]byte
	binary.BigEndian.PutUint64(encoded[:], uint64(value)^(1<<63))
	return encoded[:]
}

func numberKey(value string) ([]byte, bool) {
	value = normalizeKeyValue(value)
	if key, ok := integerKey(value); ok {
		return key, true
	}
	return decimalKey(value)
}

func normalizeKeyValue(value string) string {
	for index := 0; index < len(value); index++ {
		if value[index] >= utf8.RuneSelf {
			return strings.TrimSpace(width.Narrow.String(value))
		}
	}
	return strings.TrimSpace(value)
}

// Common integer cells need no regexp captures or floating-point conversion.
func integerKey(value string) ([]byte, bool) {
	if value == "" {
		return nil, false
	}
	start := 0
	negative := value[0] == '-'
	if negative || value[0] == '+' {
		start++
	}
	if start == len(value) {
		return nil, false
	}
	for index := start; index < len(value); index++ {
		if value[index] < '0' || value[index] > '9' {
			return nil, false
		}
	}
	for start < len(value) && value[start] == '0' {
		start++
	}
	if start == len(value) {
		return []byte{1}, true
	}
	digits := strings.TrimRight(value[start:], "0")
	return magnitudeKey(digits, int64(len(value)-start-1), negative), true
}

func decimalKey(value string) ([]byte, bool) {
	parts := decimalSyntax.FindStringSubmatch(value)
	if parts == nil {
		return nil, false
	}
	whole := strings.ReplaceAll(parts[2], ",", "")
	digits := whole + parts[3] + parts[4]
	leading := len(digits) - len(strings.TrimLeft(digits, "0"))
	exponent := int64(0)
	if parts[5] != "" {
		var err error
		exponent, err = strconv.ParseInt(parts[5], 10, 64)
		if err != nil {
			return nil, false
		}
	}
	if leading == len(digits) {
		return []byte{1}, true
	}
	adjustment := int64(len(whole) - leading - 1)
	if (adjustment > 0 && exponent > math.MaxInt64-adjustment) || (adjustment < 0 && exponent < math.MinInt64-adjustment) {
		return nil, false
	}
	exponent += adjustment
	digits = strings.TrimRight(digits[leading:], "0")
	return magnitudeKey(digits, exponent, parts[1] == "-"), true
}

func magnitudeKey(digits string, exponent int64, negative bool) []byte {
	key := make([]byte, 1, len(digits)+10)
	key[0] = 2
	key = binary.BigEndian.AppendUint64(key, uint64(exponent)^(1<<63))
	key = append(key, digits...)
	key = append(key, 0)
	if negative {
		key[0] = 0
		for i := 1; i < len(key); i++ {
			key[i] = ^key[i]
		}
	}
	return key
}

func dateKey(value string) ([]byte, bool) {
	value = normalizeKeyValue(value)
	if len(value) == 10 && value[4] == '-' && value[7] == '-' {
		if parsed, err := time.Parse("2006-01-02", value); err == nil {
			return timestampKey(parsed), true
		}
	}
	for _, layout := range []string{
		time.RFC3339Nano, "2006-01-02", "2006/01/02",
		"2006-01-02 15:04:05", "2006/01/02 15:04:05",
		"2006-01-02 15:04", "2006/01/02 15:04",
		"01/02/2006", "01/02/2006 15:04:05", "01/02/2006 15:04",
	} {
		if parsed, err := time.Parse(layout, value); err == nil {
			return timestampKey(parsed), true
		}
	}
	return nil, false
}

func timestampKey(parsed time.Time) []byte {
	key := signedKey(parsed.Unix())
	return binary.BigEndian.AppendUint32(key, uint32(parsed.Nanosecond()))
}
