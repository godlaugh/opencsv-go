package xlsx

import (
	"fmt"
	"math"
	"strconv"
	"strings"
)

func ParseNumberFormatRegion(value string) (string, error) {
	region := strings.ToLower(strings.TrimSpace(value))
	switch region {
	case "", "raw":
		return "", nil
	case "zh-cn", "zh-tw", "ja-jp", "ko-kr":
		return region, nil
	default:
		return "", fmt.Errorf("unsupported XLSX number format region %q", value)
	}
}

func regionalNumberFormats(styles []cellStyle, region string) []cellStyle {
	if region == "" || !hasAmbiguousNumberFormats(styles) {
		return styles
	}
	resolved := append([]cellStyle(nil), styles...)
	for i, style := range resolved {
		if !ambiguousNumberFormat(style) {
			continue
		}
		// The file-level choice affects only implicit, region-dependent IDs.
		clock := region == "zh-tw" || region == "zh-cn" && style.NumFmtID != 52 && style.NumFmtID != 53
		resolved[i].FormatCode = "yyyy-mm-dd"
		if clock {
			resolved[i].FormatCode = "hh:mm:ss"
		}
		resolved[i].sections = compileNumberFormat(resolved[i])
	}
	return resolved
}

type numberFormatSection struct {
	kind      string
	operator  string
	threshold float64
	text      bool
}

func ambiguousNumberFormat(style cellStyle) bool {
	if style.FormatCode != "" {
		return false
	}
	switch style.NumFmtID {
	case 34, 35, 52, 53, 55, 56:
		return true
	}
	return false
}

func hasAmbiguousNumberFormats(styles []cellStyle) bool {
	for _, style := range styles {
		if ambiguousNumberFormat(style) {
			return true
		}
	}
	return false
}

func compileNumberFormat(style cellStyle) []numberFormatSection {
	if style.FormatCode != "" {
		return parseNumberFormatSections(style.FormatCode)
	}
	kind := ""
	switch style.NumFmtID {
	case 14, 15, 16, 17, 27, 28, 29, 30, 31, 36, 50, 51, 54, 57, 58, 71, 72, 73, 74, 81:
		kind = "date"
	case 18, 19, 20, 21, 32, 33, 45, 47, 75, 76, 78, 80:
		kind = "time"
	case 22, 77:
		kind = "datetime"
	}
	// Only locale-invariant kinds are inferred. IDs 34/35/52/53/55/56 are ambiguous.
	// Builtins 46 and 79 are elapsed quantities; retain their numeric day values.
	return []numberFormatSection{{kind: kind}}
}

// Classify numeric sections once per style, without interpreting display literals.
func parseNumberFormatSections(code string) []numberFormatSection {
	var sections []numberFormatSection
	var section numberFormatSection
	var tokens []string
	elapsed := false
	finish := func() {
		if !elapsed && !section.text {
			section.kind = dateTokenKind(tokens)
		}
		sections = append(sections, section)
		section, tokens, elapsed = numberFormatSection{}, nil, false
	}
	runes := []rune(strings.ToLower(code))
	for i := 0; i < len(runes); i++ {
		switch r := runes[i]; r {
		case '\\', '_', '*':
			i++
			if i == len(runes) {
				return nil
			}
		case '"':
			i++
			for i < len(runes) && runes[i] != '"' {
				i++
			}
			if i == len(runes) {
				return nil
			}
		case '[':
			start := i + 1
			for i < len(runes) && runes[i] != ']' {
				i++
			}
			if i == len(runes) {
				return nil
			}
			part := strings.TrimSpace(string(runes[start:i]))
			if part == "" {
				return nil
			}
			if strings.ContainsRune("<>=", rune(part[0])) {
				end := 1
				if len(part) > 1 && (part[1] == '=' || part[:2] == "<>") {
					end++
				}
				op := part[:end]
				if op != "<" && op != "<=" && op != ">" && op != ">=" && op != "=" && op != "<>" {
					return nil
				}
				threshold, err := strconv.ParseFloat(strings.TrimSpace(part[end:]), 64)
				if err != nil || math.IsNaN(threshold) || math.IsInf(threshold, 0) || section.operator != "" || len(sections) >= 2 {
					return nil
				}
				section.operator, section.threshold = op, threshold
			} else if strings.ContainsRune("hms", rune(part[0])) && strings.Trim(part, part[:1]) == "" {
				elapsed = true
			}
		case ';':
			finish()
			if len(sections) >= 4 {
				return nil
			}
		case '@':
			section.text = true
		case 'a':
			// AM/PM is one time token; its m's are not month fields.
			remaining := string(runes[i:min(i+5, len(runes))])
			if strings.HasPrefix(remaining, "am/pm") {
				tokens = append(tokens, "ampm")
				i += 4
			} else if strings.HasPrefix(remaining, "a/p") {
				tokens = append(tokens, "ampm")
				i += 2
			}
		case 'y', 'm', 'd', 'h', 's':
			start := i
			for i+1 < len(runes) && runes[i+1] == r {
				i++
			}
			tokens = append(tokens, string(runes[start:i+1]))
		}
	}
	finish()
	return sections
}

func dateTokenKind(tokens []string) string {
	hasDate, hasTime := false, false
	for i, token := range tokens {
		switch token[0] {
		case 'y', 'd':
			hasDate = true
		case 'h', 's', 'a':
			hasTime = true
		case 'm':
			minute := len(token) <= 2 && ((i > 0 && tokens[i-1][0] == 'h') || (i+1 < len(tokens) && tokens[i+1][0] == 's'))
			if minute {
				hasTime = true
			} else {
				hasDate = true
			}
		}
	}
	if hasDate && hasTime {
		return "datetime"
	}
	if hasDate {
		return "date"
	}
	if hasTime {
		return "time"
	}
	return ""
}

func selectedDateKind(sections []numberFormatSection, serial float64) string {
	numeric := sections[:min(len(sections), 3)]
	if len(sections) < 4 && len(numeric) > 0 && numeric[len(numeric)-1].text {
		numeric = numeric[:len(numeric)-1]
	}
	if len(numeric) == 0 {
		return ""
	}
	conditional := false
	for _, section := range numeric {
		if section.operator == "" {
			continue
		}
		conditional = true
		if section.operator == "=" && serial == section.threshold || section.operator == "<>" && serial != section.threshold ||
			section.operator == "<" && serial < section.threshold || section.operator == "<=" && serial <= section.threshold ||
			section.operator == ">" && serial > section.threshold || section.operator == ">=" && serial >= section.threshold {
			return section.kind
		}
	}
	if conditional {
		// Conditional formats fall back to section two, or three with two conditions.
		fallback := 1
		if len(numeric) > 1 && numeric[0].operator != "" && numeric[1].operator != "" {
			fallback = 2
		}
		if fallback >= len(numeric) {
			fallback = 0
		}
		return numeric[fallback].kind
	}
	index := 0
	if serial < 0 && len(numeric) > 1 {
		index = 1
	}
	if serial == 0 && len(numeric) > 2 {
		index = 2
	}
	return numeric[index].kind
}
