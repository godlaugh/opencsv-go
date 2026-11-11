package queryview

import (
	"bytes"
	"fmt"
	"math/big"
	"math/rand"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/text/width"
)

func TestExactNumberOrder(t *testing.T) {
	ordered := []string{"-1e300", "-9007199254740993", "-9007199254740992", "-1.01", "-1", "-0.01", "0", "0.000000001", "1", "1.0000000000000000001", "1.01", "9007199254740992", "9007199254740993", "1e300"}
	for i := 1; i < len(ordered); i++ {
		for _, descending := range []bool{false, true} {
			comparison := bytes.Compare(Key(ordered[i-1], Number, descending), Key(ordered[i], Number, descending))
			if (!descending && comparison >= 0) || (descending && comparison <= 0) {
				t.Fatalf("incorrect exact order %q, %q, descending=%v", ordered[i-1], ordered[i], descending)
			}
		}
	}
	for _, equal := range []string{"001", "+1", "1.0", "1e0", "10e-1", "\uff11\uff0e\uff10"} {
		if !bytes.Equal(Key(equal, Number, false), Key("1", Number, false)) {
			t.Fatalf("numeric equivalent did not tie: %q", equal)
		}
	}
	if !bytes.Equal(Key("1,234.56", Number, false), Key("1234.560", Number, false)) {
		t.Fatal("grouped decimal differs")
	}
}

func TestNumberKeysAgainstIndependentRationalOracle(t *testing.T) {
	random := rand.New(rand.NewSource(20261111))
	values := make([]string, 10000)
	for i := range values {
		values[i] = fmt.Sprintf("%d.%08de%d", random.Int63n(1<<55)-(1<<54), random.Intn(100000000), random.Intn(121)-60)
	}
	oracle := make(map[string]*big.Rat, len(values))
	for _, value := range values {
		number, ok := new(big.Rat).SetString(value)
		if !ok {
			t.Fatalf("bad oracle fixture %q", value)
		}
		oracle[value] = number
	}
	for _, descending := range []bool{false, true} {
		actual := slices.Clone(values)
		slices.SortStableFunc(actual, func(a, b string) int { return bytes.Compare(Key(a, Number, descending), Key(b, Number, descending)) })
		for i := 1; i < len(actual); i++ {
			cmp := oracle[actual[i-1]].Cmp(oracle[actual[i]])
			if (!descending && cmp > 0) || (descending && cmp < 0) {
				t.Fatalf("oracle differs at %d: %s vs %s", i, actual[i-1], actual[i])
			}
		}
	}
}

func TestCategoryAndPrefixOrdering(t *testing.T) {
	for _, descending := range []bool{false, true} {
		for _, invalid := range []string{"NaN", "Inf", "12,34", "1e9223372036854775808", "0e9223372036854775808", "99e9223372036854775807", " "} {
			if Key(invalid, Number, descending)[0] != 1 {
				t.Fatalf("invalid numeric input %q was admitted", invalid)
			}
			if bytes.Compare(Key(invalid, Number, descending), Key("", Number, descending)) >= 0 {
				t.Fatal("blanks must follow invalid values")
			}
		}
		for _, mode := range []Mode{Auto, Number, Date, Length, Text} {
			if bytes.Compare(Key("1", mode, descending), Key("", mode, descending)) >= 0 {
				t.Fatal("blank category was reversed")
			}
		}
	}
	for _, pair := range [][2]string{{"a", "aa"}, {"a", "a\x00"}, {"\x00", "\x00a"}, {"a\x00", "a\x01"}} {
		if bytes.Compare(Key(pair[0], Text, false), Key(pair[1], Text, false)) >= 0 || bytes.Compare(Key(pair[0], Text, true), Key(pair[1], Text, true)) <= 0 {
			t.Fatalf("text prefix ordering %q", pair)
		}
	}
	if !bytes.Equal(Key("2026-11-11T08:00:00+08:00", Date, false), Key("2026-11-11", Date, false)) {
		t.Fatal("date timezone normalization differs")
	}
	if !bytes.Equal(Key("\u4e2d\u6587", Length, false), Key("ab", Length, false)) {
		t.Fatal("length must count code points")
	}
}

func BenchmarkKey(b *testing.B) {
	for _, item := range []struct {
		name  string
		value string
		mode  Mode
	}{
		{"integer", "2345678", Number},
		{"precise-integer", "9007199254740993", Number},
		{"decimal", "1234.56789", Number},
		{"exponent", "-1.23456789e123", Number},
		{"date", "2026-05-14", Date},
		{"text", "segment_11", Text},
	} {
		b.Run(item.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				_ = Key(item.value, item.mode, true)
			}
		})
	}
}

func TestIntegerFastPathMatchesGeneralEncoding(t *testing.T) {
	random := rand.New(rand.NewSource(20261112))
	values := []string{"0", "-0", "+0", "00000", "-00000", "+00001000", "-9007199254740993", "18446744073709551616", "\t123\r\n", "\u3000\uff0b\uff11\uff10\uff10\u3000", "-" + strings.Repeat("9", 10000)}
	for i := 0; i < 10000; i++ {
		values = append(values, fmt.Sprintf("%s%s%d%s", []string{"", "+", "-"}[random.Intn(3)], strings.Repeat("0", random.Intn(5)), random.Uint64(), strings.Repeat("0", random.Intn(20))))
	}
	for _, value := range values {
		actual, ok := numberKey(value)
		expected, expectedOK := decimalKey(strings.TrimSpace(width.Narrow.String(value)))
		if ok != expectedOK || !ok || !bytes.Equal(actual, expected) {
			t.Fatalf("integer fast path changed encoding for %q", value)
		}
	}
}

func TestDateFastPathMatchesGeneralParsing(t *testing.T) {
	for _, value := range []string{"2026-11-11", "2024-02-29", "2026-02-29", "1900-01-01", "2026/11/11", "2026-11-11T08:00:00+08:00", "2026-11-11 08:00:00", "2026-05-1", "\uff12\uff10\uff12\uff16-11-11", "invalid", " 2026-11-11 "} {
		actual, ok := dateKey(value)
		var expected []byte
		expectedOK := false
		for _, layout := range []string{time.RFC3339Nano, "2006-01-02", "2006/01/02", "2006-01-02 15:04:05", "2006/01/02 15:04:05"} {
			if parsed, err := time.Parse(layout, strings.TrimSpace(width.Narrow.String(value))); err == nil {
				expected, expectedOK = timestampKey(parsed), true
				break
			}
		}
		if ok != expectedOK || !bytes.Equal(actual, expected) {
			t.Fatalf("date fast path changed encoding for %q", value)
		}
	}
}

func TestDateModesPreserveSupportedFormats(t *testing.T) {
	for _, value := range []string{
		"2026-11-12 03:04", "2026/11/12 03:04", "11/12/2026 03:04", "11/12/2026 03:04:00",
		"2026-11-12 03:04:00", "2026/11/12 03:04:00", "2026-11-12T11:04:00+08:00",
	} {
		for _, mode := range []Mode{Date, Auto} {
			for _, descending := range []bool{false, true} {
				if !bytes.Equal(Key(value, mode, descending), Key("2026-11-12T03:04:00Z", mode, descending)) {
					t.Fatalf("%s mode lost supported date %q, descending=%t", mode, value, descending)
				}
			}
		}
	}
	if !bytes.Equal(Key("11/12/2026", Date, false), Key("2026-11-12", Date, false)) {
		t.Fatal("month/day/year date must retain its established interpretation")
	}
}
