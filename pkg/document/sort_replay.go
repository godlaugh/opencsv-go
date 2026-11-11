package document

// Stable re-sorts retain earlier rules only as tie breakers. Rules with the same
// column and mode define the same ties in either direction; different modes do not.
func replaySortOrder(keys, previous []SortKey, unavailable bool) ([]SortKey, bool) {
	if unavailable {
		return nil, true
	}
	type identity struct {
		column int
		mode   SortMode
	}
	seen := make(map[identity]bool)
	var order []SortKey
	for _, group := range [][]SortKey{keys, previous} {
		for _, key := range group {
			id := identity{key.Column, normalizeSortMode(key.Mode, key.Numeric)}
			if seen[id] {
				continue
			}
			if len(order) == 64 {
				return nil, true
			}
			seen[id] = true
			key.Mode = id.mode
			order = append(order, key)
		}
	}
	return order, false
}
