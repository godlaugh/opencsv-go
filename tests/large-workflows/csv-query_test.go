package main

import (
	"bytes"
	"encoding/csv"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/document"
	"github.com/opencsv/opencsv/pkg/sqlexpr"
)

func TestCSVQueryAlgebraicOracle(t *testing.T) {
	actions := []string{"search-prefix", "search-middle", "search-tail", "search-many", "search-absent", "search-text-tail", "search-text-absent", "filter-none", "filter-one-percent", "filter-half", "filter-all"}
	for _, count := range []int{1, 2, 12, 13, 99, 100, 101, 120017} {
		var data bytes.Buffer
		if err := csvcore.GenerateSynthetic(&data, count, 16); err != nil {
			t.Fatal(err)
		}
		records, err := csv.NewReader(&data).ReadAll()
		if err != nil {
			t.Fatal(err)
		}
		for _, action := range actions {
			t.Run(fmt.Sprintf("%d/%s", count, action), func(t *testing.T) {
				plan, err := csvQueryPlan(int64(count), action)
				if err != nil {
					t.Fatal(err)
				}
				var actual []int
				var program *sqlexpr.Program
				if plan.filter != nil {
					program, err = sqlexpr.Compile(plan.filter.Expression, records[0])
					if err != nil {
						t.Fatal(err)
					}
				}
				for row, record := range records[1:] {
					matched := false
					if program != nil {
						matched, err = program.Eval(record)
						if err != nil {
							t.Fatal(err)
						}
					} else if plan.search.Column != nil {
						matched = record[*plan.search.Column] == plan.search.Query
					} else {
						for _, value := range record {
							matched = matched || strings.Contains(strings.ToLower(value), strings.ToLower(plan.search.Query))
						}
					}
					if matched {
						actual = append(actual, row+1)
					}
				}
				var expected []int
				for row := int64(0); row < plan.count; row++ {
					expected = append(expected, plan.sourceRow(row))
				}
				if !reflect.DeepEqual(actual, expected) {
					t.Fatalf("algebraic oracle differs: %d actual != %d expected", len(actual), len(expected))
				}
			})
		}
	}
	for _, input := range []struct {
		rows   int64
		action string
	}{{0, "search-tail"}, {1, "unsupported"}} {
		if _, err := csvQueryPlan(input.rows, input.action); err == nil {
			t.Fatal("invalid workload accepted")
		}
	}
}

func TestCSVQueryVerifierRejectsIncompleteOrWrongResults(t *testing.T) {
	plan, _ := csvQueryPlan(10000, "search-many")
	page := document.SearchPage{Offset: 200, Matches: []document.Match{{Row: plan.sourceRow(200), Col: 1}}}
	if err := plan.checkMatches(page, 200, 1); err != nil {
		t.Fatal(err)
	}
	page.Matches[0].Row++
	if err := plan.checkMatches(page, 200, 1); err == nil {
		t.Fatal("wrong coordinate accepted")
	}
	if err := plan.checkMatches(document.SearchPage{}, 1, 0); err == nil {
		t.Fatal("wrong empty page offset accepted")
	}
	plan, _ = csvQueryPlan(1000, "filter-all")
	var data bytes.Buffer
	if err := csvcore.GenerateSynthetic(&data, 1, 16); err != nil {
		t.Fatal(err)
	}
	records, _ := csv.NewReader(&data).ReadAll()
	window := document.LargeViewWindow{RecordWindow: csvcore.RecordWindow{Rows: records[1:], SourceRows: []int{1}}, TotalRowsFinal: true}
	if err := plan.checkWindow(window, 0, 1, 16, true); err != nil {
		t.Fatal(err)
	}
	window.Pending = true
	if err := plan.checkWindow(window, 0, 1, 16, true); err == nil {
		t.Fatal("pending result accepted")
	}
	window.Pending, window.TotalRowsFinal = false, false
	if err := plan.checkWindow(window, 0, 1, 16, true); err == nil {
		t.Fatal("unfinished final result accepted")
	}
	window.TotalRowsFinal = true
	window.Rows[0][0] = "wrong"
	if err := plan.checkWindow(window, 0, 1, 16, true); err == nil {
		t.Fatal("changed cell accepted")
	}
}
