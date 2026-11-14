# Kernel RSS High-Water Diagnostic

This is an isolated macOS diagnostic, not the accepted RSS sampler and not an
application dependency. It does not change any timing, memory or sampling gate.
Only run it against test-owned processes. The browser remains headless.

`rss-highwater.c` acquires a task **name** port, not a task control/read port.
It reads `MACH_TASK_BASIC_INFO.resident_size_max`, cross-checks current RSS with
`PROC_PIDTASKINFO`, and binds observations to the PID and process start time.
Missing permissions, dead/replaced targets, invalid counters and decreasing
peaks fail rather than becoming zero samples. It never reads memory contents,
changes QoS/nice/power policy or modifies target processes.

The installed SDK calls this maximum resident memory. Apple's public
[task implementation](https://github.com/apple-oss-distributions/xnu/blob/main/osfmk/kern/task.c)
reads the lifetime maximum of the `phys_mem` ledger; the
[BSD task statistics implementation](https://github.com/apple-oss-distributions/xnu/blob/main/osfmk/kern/bsd_kern.c)
uses the same ledger's current balance for the existing RSS counter. These
public sources explain the counter, not an assertion that the running kernel
is built from that exact revision. Local controlled allocations test the behavior.

```sh
node --test tests/large-workflows/rss-highwater-observer.test.mjs
node tests/large-workflows/run-rss-highwater-controls.mjs unique-report-prefix
```

The latter requires the host's normal same-user task-statistics permission;
the execution sandbox may deny it. Do not bypass a host permission failure or
weaken validation. It compiles two small binaries into `.cache/alpha` and writes
`<prefix>.json`, refusing to overwrite an existing report. It creates two native
allocation targets and two observers. Only its owned observers are suspended
while the targets transiently touch/release 64/128 MiB. Both real sampling gaps
remain in the report; the kernel peak must retain the missed allocation. Smaller
later allocations must not reset that peak. Every owned child is joined.

`rss-highwater --watch <server-pid> <renderer-pid> 25` continuously emits native
timestamps, lifetime identities and current/peak bytes. SIGTERM requests a final
read while both targets are still alive. Validate the final observation before
closing either target. A dead target or a missing end-of-workflow observation
cannot provide a complete upper bound. The probe stops if its parent exits.

The counter covers the **entire process lifetime**, including startup; do not
subtract the initial *peak*, reset it, or call it a per-query peak. Subtracting
the ordinary idle **current RSS** from a later lifetime peak gives a conservative
upper bound for the later workflow. A process/renderer replacement requires a new
verified identity and coverage, never silent merging. It does not establish row
cache, transport, heap, temporary storage, frame timing or application latency.

The first live experiment stops after the full-result EOF, before reuse,
companion-tab work and cleanup. Its 1,637 snapshots are diagnostic evidence only;
they do not establish whole-workflow coverage or retrospectively repair an older
failed run. Formal use, endpoint integration and any change to how sampling gaps
affect acceptance require the user's separate method decision.
