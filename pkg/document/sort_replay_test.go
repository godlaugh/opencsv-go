package document

import (
	"reflect"
	"testing"
)

func TestReplaySortOrderKeepsTypedTieRules(t *testing.T) {
	keys := []SortKey{{Column: 1, Mode: SortNumber}, {Column: 0, Mode: SortText, Descending: true}}
	previous := []SortKey{{Column: 1, Mode: SortText}, {Column: 0, Mode: SortText}, {Column: 2, Numeric: true}}
	order, unavailable := replaySortOrder(keys, previous, false)
	want := []SortKey{keys[0], keys[1], previous[0], {Column: 2, Numeric: true, Mode: SortNumber}}
	if unavailable || !reflect.DeepEqual(order, want) {
		t.Fatal(order, unavailable)
	}
	order[0].Column = 99
	if keys[0].Column != 1 {
		t.Fatal("replay metadata aliases caller keys")
	}
	if order, unavailable = replaySortOrder(keys, previous, true); order != nil || !unavailable {
		t.Fatal("unknown history became replayable", order, unavailable)
	}
	previous = make([]SortKey, 64)
	for i := range previous {
		previous[i] = SortKey{Column: i, Mode: SortText}
	}
	if order, unavailable = replaySortOrder([]SortKey{{Column: 64, Mode: SortText}}, previous, false); order != nil || !unavailable {
		t.Fatal("over-budget replay silently dropped tie rules", order, unavailable)
	}
	if order, unavailable = replaySortOrder([]SortKey{{Column: 0, Mode: SortText, Descending: true}}, previous, false); len(order) != 64 || unavailable {
		t.Fatal("duplicate rule consumed the replay budget", len(order), unavailable)
	}
}
