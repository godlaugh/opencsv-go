//go:build ignore

// Own-process allocation control for the standalone RSS high-water diagnostic.
#include <errno.h>
#include <inttypes.h>
#include <mach/mach.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <unistd.h>

static void report(uint64_t bytes) {
    mach_task_basic_info_data_t info;
    mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&info, &count) ||
        count != MACH_TASK_BASIC_INFO_COUNT) exit(1);
    printf("{\"pid\":%d,\"touchedBytes\":%" PRIu64 ",\"currentBytes\":%" PRIu64 ",\"peakBytes\":%" PRIu64 "}\n",
           getpid(), bytes, (uint64_t)info.resident_size, (uint64_t)info.resident_size_max);
    if (fflush(stdout)) exit(1);
}

int main(void) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    report(0);
    char line[64];
    while (fgets(line, sizeof(line), stdin)) {
        char *end;
        errno = 0;
        unsigned long mib = strtoul(line, &end, 10);
        if (errno || end == line || *end != '\n' || end[1] || mib > 256) return 2;
        if (!mib) return 0;
        size_t bytes = mib * 1024 * 1024;
        volatile unsigned char *memory = mmap(NULL, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
        if (memory == MAP_FAILED) return 1;
        for (size_t offset = 0; offset < bytes; offset += (size_t)getpagesize()) memory[offset] = 1;
        if (munmap((void *)memory, bytes)) return 1;
        report(bytes);
    }
    return ferror(stdin) ? 1 : 0;
}
