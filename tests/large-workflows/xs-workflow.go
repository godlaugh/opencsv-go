package main

import (
	"fmt"
	"sort"
	"strconv"

	"github.com/opencsv/opencsv/pkg/document"
)

func workbookProbeShape(name string) (workbookShape, error) {
	if name == "XS" {
		return workbookShape{name, xsRows, xsColumns, []string{"SharedStrings"}}, nil
	}
	return workloadShape(name)
}

func xsSharedIndex(row, column, strings int) int {
	if column == 1 {
		return strings - row
	}
	return (row*37 + column*7919) % strings
}

func xsCellValue(row, column, strings int) string {
	switch {
	case row == 0:
		return fmt.Sprintf("field_%02d", column)
	case column == 0:
		return strconv.Itoa(row)
	case column%4 == 2:
		return fmt.Sprintf("2026-05-%02d", (row-1)%28+1)
	default:
		return sharedValue(xsSharedIndex(row, column, strings))
	}
}

func workbookProbeValue(shape workbookShape, sheet, row, column int) string {
	if shape.Name == "XS" {
		return xsCellValue(row, column, xsStrings)
	}
	return workloadValue(shape, sheet, row, column)
}

func xsActionRows(count, strings int, action string) ([]int, error) {
	var rows []int
	for row := 0; row <= count; row++ {
		include := false
		switch action {
		case "open":
			include = true
		case "search-prefix":
			include = row == 1
		case "search-middle":
			include = row == count/2
		case "search-tail":
			include = row == count
		case "search-absent":
		case "search-many", "sort1", "sort3":
			include = row > 0
		case "filter":
			include = row > 0 && row <= count/100
		default:
			return nil, fmt.Errorf("unknown XS action %q", action)
		}
		if include {
			rows = append(rows, row)
		}
	}
	if action == "sort1" {
		sort.Sort(sort.Reverse(sort.IntSlice(rows)))
	} else if action == "sort3" {
		sort.SliceStable(rows, func(i, j int) bool {
			a, b := rows[i], rows[j]
			if (a-1)%28 != (b-1)%28 {
				return (a-1)%28 < (b-1)%28
			}
			// Frozen strings have fixed-width decimal indices before the suffix.
			left, right := xsSharedIndex(a, 3, strings), xsSharedIndex(b, 3, strings)
			if left != right {
				return left < right
			}
			return a > b
		})
	}
	return rows, nil
}

func workbookSearchOptions(shape workbookShape, action string) document.FindOptions {
	column := 7
	query := map[string]string{"search-prefix": "prefix-hit", "search-middle": "middle-hit",
		"search-tail": "tail-hit", "search-many": "many-hit", "search-absent": "no-such-marker"}[action]
	whole := true
	if shape.Name == "XS" {
		column = 1
		switch action {
		case "search-prefix":
			query = xsCellValue(1, column, xsStrings)
		case "search-middle":
			query = xsCellValue(shape.Rows/2, column, xsStrings)
		case "search-tail":
			query = xsCellValue(shape.Rows, column, xsStrings)
		case "search-many":
			query, whole = "shared-", false
		}
	}
	return document.FindOptions{Query: query, Column: &column, WholeCell: whole, CaseSensitive: true, Scope: document.SearchSource}
}

func workbookFilterOptions(shape workbookShape) document.LargeFilterOptions {
	if shape.Name == "XS" {
		return document.LargeFilterOptions{Mode: "sql", Expression: fmt.Sprintf("CAST(c1 AS number) <= %d", shape.Rows/100)}
	}
	column := 1
	return document.LargeFilterOptions{Mode: "values", Column: &column, Values: []string{"group_03"}}
}
