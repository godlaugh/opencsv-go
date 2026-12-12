package document

import (
	"os"
	"syscall"
)

func fileChangeID(info os.FileInfo) [4]int64 {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return [4]int64{int64(stat.Dev), int64(stat.Ino), stat.Ctimespec.Sec, stat.Ctimespec.Nsec}
	}
	return [4]int64{}
}
