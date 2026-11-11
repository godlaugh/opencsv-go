package queryview

import (
	"bytes"
	"fmt"
	"math/big"
	"math/rand"
	"slices"
	"testing"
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
