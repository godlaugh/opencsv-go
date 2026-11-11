# Browser Testing Without Desktop Interference

Ordinary browser tests default to headless Chromium. They do not open a visible
window or grant clipboard permissions. Run them with `make test-ui`. AL-02 and
the two AL-10 system clipboard cases are explicitly skipped in this mode; this
is a partial regression run, not complete Alpha acceptance. Go tests remain
available through `make test`.

Performance acceptance fails before launching a browser unless desktop mode is
explicitly enabled. Do not substitute headless frame timing or an emulated
clipboard for the existing acceptance gates. `--headed` alone is rejected by
global setup. The default applies to this repository's test runner, not arbitrary
external browser scripts.

## Authorized Desktop Runs

The user requested on 2026-11-11 that tests not take over their working screen.
Do not enable desktop mode while the user is working without fresh agreement.

Yomado is installed and running. Its virtual displays share the login session's
focus, pointer, keyboard and system clipboard; they are not input isolation.
See the [upstream explanation](https://github.com/chekusu/yomado#share-the-mouse-and-keyboard).
The first authorized attempt created a dedicated OpenCSV screen and closed it
after native browser observation timed out. The user-authorized retry passed
native screenshot/input checks and measured 16.7 ms median frame intervals.
No personal app windows were moved. A saved screen name or a prior preflight
does not authorize reuse without checking the current desktop and ownership.
The subsequent formal run passed all 38 cases; the task screen was then closed
and the original physical main-display layout was verified unchanged.

Before enabling desktop tests:

1. Obtain an agreed desktop-testing interval if focus or clipboard can change.
2. Prepare a task-owned Yomado screen and verify display-aware capture and input
   without changing the physical main display or moving personal app windows.
3. Verify that the test browser launches on that screen, including new windows
   after a worker restart. Merely naming the screen in an environment variable
   does not position a browser or prove that input is isolated.
4. Verify actual 60 Hz frame cadence for performance acceptance. Preserve the
   original thresholds, distinguish virtual-display evidence from prior physical
   display evidence, and stop on wrong-window input or unexpected layout changes.

Only after those checks, the runner opt-in is `OPENCSV_TEST_MODE=desktop` with
`OPENCSV_TEST_DISPLAY` set to the verified work screen's name and
`OPENCSV_TEST_DISPLAY_BOUNDS` set to the actual `[x,y,width,height]` JSON array.
The display must fit the 1440x900 viewport plus native chrome (at least 1520x1040).
The browser launch position is inside those bounds; each page fixture checks and
records its actual window bounds before any test interaction and after the test.
A misplaced or minimized window fails rather than being silently moved.
These are safety declarations, not a Yomado management API or proof of native
capture. Until verified, continue core/API/headless work and leave desktop-only
acceptance pending.

The `desktop-preflight` project opens an empty app on the declared work screen
without clipboard permission or test input. It waits up to three minutes for
native CUA screenshot/input verification, then measures 120 real animation-frame
intervals without changing the clock. Its release file is removed at startup and
must be written only after a fresh native target screenshot and reversible input
have actually succeeded. An expired preflight is a failure, not permission to
continue on another window. Keep the native app binding ready before starting a
new timed preflight; a first-time browser binding can be slow. This is not an
LP/AP acceptance case and does not replace AP-04.

The policy can be checked without opening any browser:

```sh
node --test tests/ui/desktop-policy.test.mjs
```

## Background Measurement Calibration

`make test-large-read-telemetry` always uses headless Chromium without clipboard
permissions. It checks the measurement tools with generated 20 MB and existing
1 GB fixtures, including 100 nonadjacent windows. Its artifacts explicitly say
`acceptance: false`; it cannot satisfy LP/AP or real-display acceptance.

The production server's optional `serve -diagnostics` flag exposes read-only
`GET /api/debug/memory` counters. It is off by default, contains no document values,
and does not force garbage collection. Keep this service bound to loopback, like
ordinary local use. The sampler identifies the current page renderer using its
own trace marker, cross-checks that PID with Chromium's process inventory, and
samples actual server/renderer RSS independently of Go/JS heap queries. Missing
PIDs or RSS gaps over 100 ms fail calibration rather than silently dropping data.
On the macOS reference machine this uses a small, test-only C sampler built with
Xcode/Command Line Tools. It reads `proc_pidinfo` resident bytes every 25 ms in a
separate process, timestamps them before delivery to Node, and exits on explicit
stop or parent loss. It is not part of the application binary or a desktop shell.

Formal `make test-large-read-perf` still requires the authorized desktop checks
above. It has 13 cases: six interactive first screens, three natural full-index
and window runs, three natural cancellation/descriptor runs, and one continuous
memory run. Fresh servers and explicit session cleanup prevent unfinished indexes
from contaminating later cases. These scripts being present is not a passing run.
