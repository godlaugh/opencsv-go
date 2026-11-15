# Kernel RSS High-Water Observer

The user approved kernel lifetime RSS peaks for memory acceptance on 2026-11-15.
This is macOS test tooling, not an application dependency. Server/page budgets,
product timings and correctness gates are unchanged. Keep the existing 25-ms
current-RSS observer and every gap; a gap alone no longer fails memory acceptance
when a valid kernel peak covers the complete workflow. Historical failed runs
remain failed. Only observe test-owned processes; the browser remains headless.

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
read while both targets are still alive. `finalObservation: true` is emitted only
by a complete read started after the signal, including when it interrupts an
earlier read. The wrapper joins the observer, validates the final observation and
rejects an early/dead/replaced target or missing endpoint. Failed observer records
retain their samples. The probe stops if its parent exits.

The counter covers the **entire process lifetime**, including startup; do not
subtract the initial *peak*, reset it, or call it a per-query peak. Subtracting
the ordinary idle **current RSS** from a later lifetime peak gives a conservative
upper bound for the later workflow. A process/renderer replacement requires a new
verified identity and coverage, never silent merging. It does not establish row
cache, transport, heap, temporary storage, frame timing or application latency.

The original experiment stopped after full-result EOF; its 1,637 snapshots are
still diagnostic-only. The approved integration opts in from large-workflow
performance/resource tests. Observation starts before opening and continues
through full-result checks, query reuse, companion-tab edits, transport drain,
document closure, confirmed empty owned scratch, the final renderer-identity
check and final heap/native reads. Session disappearance alone is not sufficient:
in-flight references can release a result file shortly after the close response.
The scratch-drain observer never removes files itself and fails on timeout or
unavailable evidence. Its completion timestamp must precede the final kernel read.
The kernel observer stops last, before test-owned server/browser teardown. Phase
timestamps must fall within its observation window. Later fixture hashing and
report serialization are test bookkeeping, not application operations.

`memory.serverIncreaseBytes` and `rendererIncreaseBytes` remain sampled-current
diagnostics. Acceptance uses `memory.kernelHighwater.serverIncreaseBytes` and
`rendererIncreaseBytes`, computed from final lifetime maxima minus the ordinary
idle current RSS. Invalid identity/counter/endpoint evidence fails closed;
original RSS read-duration checks remain. The helper defaults to the original
sampler for other suites, so unrelated legacy gates are not silently changed.

The native controls also allocate/release successively larger values after a
simulated EOF, during reuse, companion work and cleanup. They reject an EOF-only
endpoint, observer termination and target exit. A real headless workflow pilot
must verify integration before affected acceptance groups are rerun.
