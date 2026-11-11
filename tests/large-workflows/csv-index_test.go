package main

import (
	"bytes"
	"encoding/csv"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestSyntheticWindowOracle(t *testing.T) {
	var data bytes.Buffer
	if err := csvcore.GenerateSynthetic(&data, 100, 16); err != nil {
		t.Fatal(err)
	}
	rows, err := csv.NewReader(&data).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	for row, cells := range rows {
		if err := checkSyntheticRow(cells, row, 16); err != nil {
			t.Fatal(err)
		}
		cells[4] += "bad"
		if checkSyntheticRow(cells, row, 16) == nil {
			t.Fatal("oracle missed corrupt cell")
		}
	}
}
