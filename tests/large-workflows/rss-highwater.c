//go:build ignore

// Test-only RSS observer; never linked into the application.
#include <errno.h>
#include <inttypes.h>
#include <libproc.h>
#include <limits.h>
#include <mach/mach.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

typedef struct {
    pid_t pid;
    task_name_t name;
    uint64_t seconds, microseconds, previous_peak;
} target;

static volatile sig_atomic_t stopping;

static void stop(int signum) { (void)signum; stopping = 1; }

static void fail(const char *operation, int code) {
    fprintf(stderr, "%s failed: %d\n", operation, code);
    exit(1);
}

static double milliseconds(clockid_t clock) {
    struct timespec value;
    if (clock_gettime(clock, &value)) fail("clock_gettime", errno);
    return (double)value.tv_sec * 1000 + (double)value.tv_nsec / 1000000;
}

static int positive(const char *text) {
    char *end;
    errno = 0;
    long value = strtol(text, &end, 10);
    if (errno || end == text || *end || value <= 0 || value > INT_MAX) fail("positive integer", EINVAL);
    return (int)value;
}

static struct proc_bsdinfo identity(pid_t pid) {
    struct proc_bsdinfo info;
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)) fail("process identity", errno);
    if (info.pbi_pid != (uint32_t)pid || info.pbi_uid != getuid()) fail("same-user identity", EINVAL);
    return info;
}

static void check_identity(target *item) {
    struct proc_bsdinfo info = identity(item->pid);
    if (info.pbi_start_tvsec != item->seconds || info.pbi_start_tvusec != item->microseconds)
        fail("process lifetime changed", EINVAL);
}

static target acquire(pid_t pid) {
    struct proc_bsdinfo info = identity(pid);
    target item = { .pid = pid, .name = MACH_PORT_NULL,
        .seconds = info.pbi_start_tvsec, .microseconds = info.pbi_start_tvusec };
    kern_return_t result = task_name_for_pid(mach_task_self(), pid, &item.name);
    if (result != KERN_SUCCESS) fail("task_name_for_pid", result);
    check_identity(&item);
    int task_pid = 0;
    result = pid_for_task(item.name, &task_pid);
    if (result != KERN_SUCCESS || task_pid != pid) fail("pid_for_task identity", result);
    return item;
}

static mach_task_basic_info_data_t basic(target *item) {
    mach_task_basic_info_data_t info;
    mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
    kern_return_t result = task_info(item->name, MACH_TASK_BASIC_INFO, (task_info_t)&info, &count);
    if (result != KERN_SUCCESS || count != MACH_TASK_BASIC_INFO_COUNT) fail("MACH_TASK_BASIC_INFO", result);
    if (!info.resident_size || info.resident_size_max < info.resident_size ||
        info.resident_size_max < item->previous_peak) fail("nonmonotonic resident peak", EINVAL);
    item->previous_peak = info.resident_size_max;
    return info;
}

typedef struct {
    uint64_t before, proc, after, peak;
} observation;

static observation read_target(target *item) {
    check_identity(item);
    mach_task_basic_info_data_t before = basic(item);
    struct proc_taskinfo proc;
    if (proc_pidinfo(item->pid, PROC_PIDTASKINFO, 0, &proc, sizeof(proc)) != sizeof(proc))
        fail("PROC_PIDTASKINFO", errno);
    mach_task_basic_info_data_t after = basic(item);
    check_identity(item);
    if (!proc.pti_resident_size || after.resident_size_max < proc.pti_resident_size)
        fail("RSS counter consistency", EINVAL);
    return (observation){before.resident_size, proc.pti_resident_size, after.resident_size, after.resident_size_max};
}

int main(int argc, char **argv) {
    bool watch = argc == 5 && strcmp(argv[1], "--watch") == 0;
    if (!watch && argc != 2) {
        fprintf(stderr, "usage: rss-highwater pid | --watch server-pid renderer-pid interval-ms\n");
        return 2;
    }
    target targets[2];
    int count = watch ? 2 : 1;
    int interval = watch ? positive(argv[4]) : 0;
    if (interval > 100) fail("interval exceeds 100 ms", EINVAL);
    for (int index = 0; index < count; index++) targets[index] = acquire(positive(argv[watch ? index + 2 : 1]));
    signal(SIGTERM, stop);
    signal(SIGINT, stop);
    pid_t parent = getppid();
    uint64_t sequence = 0;
    do {
        if (getppid() != parent) break;
        // A signal arriving during a read requires another complete read afterward.
        bool final = stopping;
        double started = milliseconds(CLOCK_MONOTONIC);
        observation values[2];
        for (int index = 0; index < count; index++) values[index] = read_target(&targets[index]);
        double ended = milliseconds(CLOCK_MONOTONIC);
        printf("{\"schema\":1,\"observerPid\":%d,\"sequence\":%" PRIu64 ","
               "\"monotonicMs\":%.6f,\"wallTimeMs\":%.3f,\"readDurationMs\":%.6f,\"finalObservation\":%s,\"processes\":[",
               getpid(), sequence++, ended, milliseconds(CLOCK_REALTIME), ended - started, final ? "true" : "false");
        for (int index = 0; index < count; index++) {
            target *item = &targets[index];
            observation *value = &values[index];
            printf("%s{\"pid\":%d,\"startSeconds\":%" PRIu64 ",\"startMicroseconds\":%" PRIu64 ","
                   "\"currentBeforeBytes\":%" PRIu64 ",\"procCurrentBytes\":%" PRIu64 ","
                   "\"currentAfterBytes\":%" PRIu64 ",\"peakBytes\":%" PRIu64 "}",
                   index ? "," : "", item->pid, item->seconds, item->microseconds,
                   value->before, value->proc, value->after, value->peak);
        }
        if (printf("]}\n") < 0 || fflush(stdout)) fail("output", errno);
        if (!watch || final) break;
        if (stopping) continue;
        struct timespec wait = { .tv_sec = 0, .tv_nsec = interval * 1000000L };
        while (nanosleep(&wait, &wait) && errno == EINTR && !stopping) {}
    } while (true);
    for (int index = 0; index < count; index++) mach_port_deallocate(mach_task_self(), targets[index].name);
    return 0;
}
