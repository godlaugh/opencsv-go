package main

import (
	"fmt"
	"sort"
	"strings"
	"testing"
)

func TestFixtureSortedRowOracle(t *testing.T) {
	for _, count := range []int{1, 83, 84, 85, 1000} {
		for _, keys := range []int{1, 3} {
			oracle, err := fixtureSortedRow(int64(count), keys)
			if err != nil {
				t.Fatal(err)
			}
			rows := make([]int64, count)
			for index := range rows {
				rows[index] = int64(index + 1)
			}
			sort.Slice(rows, func(i, j int) bool {
				a, b := rows[i]-1, rows[j]-1
				if keys == 3 {
					if order := strings.Compare(fmt.Sprintf("segment_%d", a%12), fmt.Sprintf("segment_%d", b%12)); order != 0 {
						return order < 0
					}
					if a%28 != b%28 {
						return a%28 < b%28
					}
				}
				return a > b
			})
			for ordinal, expected := range rows {
				if actual := oracle(int64(ordinal)); actual != expected {
					t.Fatalf("rows=%d keys=%d ordinal=%d: %d != %d", count, keys, ordinal, actual, expected)
				}
			}
		}
	}
}
