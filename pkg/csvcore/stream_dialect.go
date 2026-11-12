package csvcore

import (
	"bytes"
	"encoding/csv"

	"golang.org/x/text/transform"
)

const (
	csvFieldStart = iota
	csvUnquotedField
	csvQuotedField
	csvAfterQuote
)

// Adapt existing single-byte quote/escape dialects to encoding/csv without
// buffering records. Literal double quotes in alternate-quote fields are data;
// wrapping unquoted fields prevents the standard reader from interpreting them.
type csvDialectNormalizer struct {
	delimiter []byte
	quote     byte
	backslash bool
	state     int
	skipLF    bool
}

func newCSVDialectNormalizer(dialect Dialect) *csvDialectNormalizer {
	return &csvDialectNormalizer{delimiter: []byte(string(dialect.Delimiter)), quote: DialectQuoteChar(dialect)[0],
		backslash: DialectQuoteEscape(dialect) == QuoteEscapeBackslash}
}

func (input *csvDialectNormalizer) Reset() {
	input.state, input.skipLF = csvFieldStart, false
}

func (input *csvDialectNormalizer) Transform(dst, src []byte, atEOF bool) (nDst, nSrc int, err error) {
	for nSrc < len(src) {
		b := src[nSrc]
		if input.skipLF {
			input.skipLF = false
			if b == '\n' {
				nSrc++
				continue
			}
		}
		var output [6]byte
		count, consume, next := 1, 1, input.state
		output[0] = b
		skipLF := false
		if input.state == csvQuotedField {
			switch {
			case b == input.quote && !input.backslash, b == '\\' && input.backslash:
				if nSrc+1 == len(src) && !atEOF {
					return nDst, nSrc, transform.ErrShortSrc
				}
				if nSrc+1 < len(src) && (src[nSrc+1] == input.quote || b == '\\' && src[nSrc+1] == '\\') {
					output[0], consume = src[nSrc+1], 2
					if output[0] == '"' {
						output[1], count = '"', 2
					}
				} else if b == input.quote {
					output[0], next = '"', csvAfterQuote
				}
			case b == input.quote:
				output[0], next = '"', csvAfterQuote
			case b == '"':
				output[1], count = '"', 2
			}
		} else {
			rest := src[nSrc:]
			if len(rest) < len(input.delimiter) && bytes.HasPrefix(input.delimiter, rest) && !atEOF {
				return nDst, nSrc, transform.ErrShortSrc
			}
			delimiter := bytes.HasPrefix(rest, input.delimiter)
			switch {
			case delimiter || b == '\r' || b == '\n':
				count = 0
				if input.state == csvUnquotedField {
					output[0], count = '"', 1
				}
				if delimiter {
					count += copy(output[count:], input.delimiter)
					consume = len(input.delimiter)
				} else {
					output[count], count = '\n', count+1
					skipLF = b == '\r'
				}
				next = csvFieldStart
			case input.state == csvAfterQuote:
				return nDst, nSrc, csv.ErrQuote
			case input.state == csvFieldStart:
				output[0], next = '"', csvQuotedField
				if b != input.quote {
					next, consume = csvUnquotedField, 0
				}
			case b == '"':
				if input.quote == '"' {
					return nDst, nSrc, csv.ErrBareQuote
				}
				output[1], count = '"', 2
			}
		}
		if len(dst)-nDst < count {
			return nDst, nSrc, transform.ErrShortDst
		}
		copy(dst[nDst:], output[:count])
		nDst, nSrc = nDst+count, nSrc+consume
		input.state, input.skipLF = next, skipLF
	}
	if atEOF && input.state == csvUnquotedField {
		if nDst == len(dst) {
			return nDst, nSrc, transform.ErrShortDst
		}
		dst[nDst], nDst, input.state = '"', nDst+1, csvFieldStart
	}
	return nDst, nSrc, nil
}
