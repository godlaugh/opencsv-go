package queryview

import (
	"bytes"
	"context"
	"fmt"
	"math/rand"
	"slices"
	"testing"
)

func tupleTestValues() []string {
	values := []string{"", " ", "a", "aa", "a\x00", "a\x00b", "\x00", "\x00\xff", "\xff", "\xff\x00",
		"-2", "-0", "0e9", "1", "001", "1.0", "1e0", "10e-1", "\uff11\uff0e\uff10",
		"9007199254740992", "9007199254740993", "1.0000000000000000001", "-1e300", "1e300", "1,234.50",
		"NaN", "Inf", "12,34", "1e9223372036854775808", "bad", "\u4e2d\u6587",
		"2024-01-01", "2024-01-01T08:00:00+08:00", "2024-01-02T03:04:00.000000001Z", "2023/01/01"}
	for b := 0; b < 256; b++ {
		values = append(values, string([]byte{byte(b)}), string([]byte{'a', byte(b)}), string([]byte{byte(b), 0, 255}))
	}
	random := rand.New(rand.NewSource(20261114))
	for i := 0; i < 300; i++ {
		value := make([]byte, random.Intn(32))
		_, _ = random.Read(value)
		values = append(values, string(value))
	}
	return values
}

func TestTypedKeysArePrefixFree(t *testing.T) {
	values := tupleTestValues()
	for _, mode := range []Mode{Auto, Text, Number, Date, Length} {
		for _, descending := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/%t", mode, descending), func(t *testing.T) {
				keys := make([][]byte, len(values))
				for i, value := range values {
					keys[i] = Key(value, mode, descending)
				}
				slices.SortFunc(keys, bytes.Compare)
				for i := 1; i < len(keys); i++ {
					if !bytes.Equal(keys[i-1], keys[i]) && bytes.HasPrefix(keys[i], keys[i-1]) {
						t.Fatalf("proper key prefix: %x and %x", keys[i-1], keys[i])
					}
				}
			})
		}
	}
}

func TestTypedKeyConcatenationPreservesTupleComparison(t *testing.T) {
	values := tupleTestValues()
	modes := []Mode{Auto, Text, Number, Date, Length}
	random := rand.New(rand.NewSource(20261115))
	for _, count := range []int{1, 2, 3, 8, 64} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			for trial := 0; trial < 2000; trial++ {
				var left, right []byte
				want := 0
				equalPrefix := trial % (count + 1)
				for column := 0; column < count; column++ {
					mode, descending := modes[(trial+column)%len(modes)], (trial+column)%2 != 0
					a, b := values[random.Intn(len(values))], values[random.Intn(len(values))]
					if column < equalPrefix {
						b = a
					}
					if column < equalPrefix && (mode == Number || mode == Auto) && trial%3 == 0 {
						a, b = "001", "1.0"
					}
					ak, bk := Key(a, mode, descending), Key(b, mode, descending)
					if want == 0 {
						want = bytes.Compare(ak, bk)
					}
					left, right = append(left, ak...), append(right, bk...)
				}
				if got := bytes.Compare(left, right); got != want {
					t.Fatalf("trial %d prefix %d: packed comparison %d, tuple comparison %d", trial, equalPrefix, got, want)
				}
			}
		})
	}
}

func TestNativeRawTupleKeysRemainSeparate(t *testing.T) {
	ctx := context.Background()
	store, err := New(ctx, t.TempDir(), 2)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	// Raw byte keys need not be prefix-free: joining "a","z" and "ab","a" reverses their order.
	for source, values := range [][2]string{{"a", "z"}, {"ab", "a"}, {"", "zz"}} {
		if err := store.Append(ctx, int64(source), []byte(values[0]), []byte(values[1])); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	rows, err := store.Window(0, 3)
	if err != nil || !slices.Equal(rows, []int64{2, 0, 1}) {
		t.Fatalf("raw tuple contract changed: %v, %v", rows, err)
	}
}
