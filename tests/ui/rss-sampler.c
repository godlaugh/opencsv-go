#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <libproc.h>
#include <pthread.h>
#include <pthread/qos.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t stopping = 0;

static void stop(int signal_number) {
    (void)signal_number;
    stopping = 1;
}

static double milliseconds(clockid_t clock) {
    struct timespec value;
    if (clock_gettime(clock, &value) != 0) {
        perror("clock_gettime");
        exit(1);
    }
    return (double)value.tv_sec * 1000.0 + (double)value.tv_nsec / 1000000.0;
}

static int positive_integer(const char *value) {
    char *end;
    errno = 0;
    long result = strtol(value, &end, 10);
    if (errno || *end || end == value || result <= 0 || result > INT_MAX) {
        fprintf(stderr, "expected a positive integer: %s\n", value);
        exit(1);
    }
    return (int)result;
}

static uint64_t resident_bytes(int pid) {
    struct proc_taskinfo task;
    int size = proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &task, sizeof(task));
    if (size != sizeof(task) || task.pti_resident_size == 0) {
        fprintf(stderr, "cannot read resident bytes for PID %d: %d\n", pid, errno);
        exit(1);
    }
    return task.pti_resident_size;
}

int main(int argc, char **argv) {
    if (argc != 4) {
        fprintf(stderr, "usage: rss-sampler server-pid renderer-pid interval-ms\n");
        return 1;
    }
    int server = positive_integer(argv[1]);
    int renderer = positive_integer(argv[2]);
    int interval = positive_integer(argv[3]);
    if (interval > 100) {
        fprintf(stderr, "sample interval must not exceed 100 ms\n");
        return 1;
    }
    signal(SIGTERM, stop);
    signal(SIGINT, stop);
    pid_t parent = getppid();
    double began = milliseconds(CLOCK_MONOTONIC);
    double previous_output = 0, previous_wait = 0, woke = began;
    uint64_t sequence = 0;
    for (;;) {
        if (getppid() != parent) return 0;
        double started = milliseconds(CLOCK_MONOTONIC);
        uint64_t server_rss = resident_bytes(server);
        double server_completed = milliseconds(CLOCK_MONOTONIC);
        uint64_t renderer_rss = resident_bytes(renderer);
        double completed = milliseconds(CLOCK_MONOTONIC);
        // Read requested policy only; QoS overrides/effective priority are not exposed here.
        qos_class_t requested_qos;
        int relative_priority;
        int qos_error = pthread_get_qos_class_np(pthread_self(), &requested_qos, &relative_priority);
        if (qos_error) {
            fprintf(stderr, "cannot read sampler requested QoS: %d\n", qos_error);
            return 1;
        }
        errno = 0;
        int nice = getpriority(PRIO_PROCESS, 0);
        if (errno) {
            perror("cannot read sampler nice value");
            return 1;
        }
        printf("{\"serverPid\":%d,\"rendererPid\":%d,\"timeMs\":%.6f,"
               "\"wallTimeMs\":%.3f,\"durationMs\":%.6f,"
               "\"sequence\":%" PRIu64 ",\"previousOutputMs\":%.6f,\"previousWaitMs\":%.6f,"
               "\"beforeReadMs\":%.6f,\"serverReadMs\":%.6f,\"rendererReadMs\":%.6f,"
               "\"serverRSSKiB\":%.3f,\"rendererRSSKiB\":%.3f,"
               "\"scheduling\":{\"requestedQos\":%u,\"relativePriority\":%d,\"nice\":%d}}\n",
               server, renderer, completed - began, milliseconds(CLOCK_REALTIME),
               completed - started, sequence++, previous_output, previous_wait,
               started - woke, server_completed - started, completed - server_completed,
               server_rss / 1024.0, renderer_rss / 1024.0,
               requested_qos, relative_priority, nice);
        if (fflush(stdout) != 0) return 1;
        double emitted = milliseconds(CLOCK_MONOTONIC);
        previous_output = emitted - completed;
        if (stopping) return 0;
        struct timespec wait = { .tv_sec = 0, .tv_nsec = interval * 1000000L };
        while (nanosleep(&wait, &wait) != 0 && errno == EINTR && !stopping) {}
        woke = milliseconds(CLOCK_MONOTONIC);
        previous_wait = woke - emitted;
    }
}
