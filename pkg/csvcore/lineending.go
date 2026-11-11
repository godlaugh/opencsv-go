package csvcore

import (
	"bytes"
	"fmt"
	"strings"
)

type LineEndingName string

const (
	LineEndingLF   LineEndingName = "lf"
	LineEndingCRLF LineEndingName = "crlf"
	LineEndingCR   LineEndingName = "cr"
)

type LineEndingInfo struct {
	Name       LineEndingName `json:"name"`
	Sequence   string         `json:"sequence"`
	Confidence float64        `json:"confidence"`
}

func DetectLineEnding(sample []byte) LineEndingInfo {
	crlf := bytes.Count(sample, []byte("\r\n"))
	withoutCRLF := bytes.ReplaceAll(sample, []byte("\r\n"), nil)
	lf := bytes.Count(withoutCRLF, []byte("\n"))
	cr := bytes.Count(withoutCRLF, []byte("\r"))
	return dominantLineEnding(crlf, lf, cr)
}

func dominantLineEnding(crlf, lf, cr int) LineEndingInfo {
	total := crlf + lf + cr
	if total == 0 {
		return LineEndingInfo{Name: LineEndingLF, Sequence: "\n", Confidence: 0.5}
	}

	if crlf >= lf && crlf >= cr {
		return LineEndingInfo{Name: LineEndingCRLF, Sequence: "\r\n", Confidence: float64(crlf) / float64(total)}
	}
	if cr >= lf {
		return LineEndingInfo{Name: LineEndingCR, Sequence: "\r", Confidence: float64(cr) / float64(total)}
	}
	return LineEndingInfo{Name: LineEndingLF, Sequence: "\n", Confidence: float64(lf) / float64(total)}
}

func detectRecordLineEnding(sample []byte, dialect Dialect) LineEndingInfo {
	quote := DialectQuoteChar(dialect)[0]
	backslash := DialectQuoteEscape(dialect) == QuoteEscapeBackslash
	quoted, crlf, lf, cr := false, 0, 0, 0
	for i := 0; i < len(sample); i++ {
		b := sample[i]
		if quoted && backslash && b == '\\' && i+1 < len(sample) && (sample[i+1] == quote || sample[i+1] == '\\') {
			i++
			continue
		}
		if b == quote {
			if quoted && !backslash && i+1 < len(sample) && sample[i+1] == quote {
				i++
				continue
			}
			quoted = !quoted
			continue
		}
		if quoted {
			continue
		}
		if b == '\r' {
			if i+1 < len(sample) && sample[i+1] == '\n' {
				crlf++
				i++
			} else {
				cr++
			}
		} else if b == '\n' {
			lf++
		}
	}
	return dominantLineEnding(crlf, lf, cr)
}

func NormalizeLineEndingName(value string) (LineEndingInfo, error) {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "", "lf", "unix", "\\n", "\n":
		return LineEndingInfo{Name: LineEndingLF, Sequence: "\n", Confidence: 1}, nil
	case "crlf", "windows", "\\r\\n", "\r\n":
		return LineEndingInfo{Name: LineEndingCRLF, Sequence: "\r\n", Confidence: 1}, nil
	case "cr", "classic-mac", "classic mac", "\\r", "\r":
		return LineEndingInfo{Name: LineEndingCR, Sequence: "\r", Confidence: 1}, nil
	default:
		return LineEndingInfo{}, fmt.Errorf("unsupported line ending %q", value)
	}
}
