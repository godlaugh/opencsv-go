package document

import (
	"os"
	"syscall"
)

func fileChangeID(info os.FileInfo) [4]int64 {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return [4]int64{int64(stat.Dev), int64(stat.Ino), int64(stat.Ctim.Sec), int64(stat.Ctim.Nsec)}
	}
	return [4]int64{}
}
