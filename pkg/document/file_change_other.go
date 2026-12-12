//go:build !darwin && !linux

package document

import "os"

func fileChangeID(os.FileInfo) [4]int64 { return [4]int64{} }
