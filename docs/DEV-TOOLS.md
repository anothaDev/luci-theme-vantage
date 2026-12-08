# Dev tooling: performance budgets and the visual harness

Status: the budgets (`tests/budget.test.js`) are in place. The visual
harness is **not built** — section 2 lays out the options and asks for a
decision before anyone builds one. Everything here is dev tooling; no
shipped file changes for any of it.

## 1. Performance budgets (`tests/budget.test.js`)

SPEC's goal 5 says the theme and dashboard must "work on a 128 MB device,
first paint under 1 s on the device's own web server". Nothing measured
that; `dev/traffic/bench.uc` measures the traffic add-on's read on a
device, but the theme and the dashboard had no number at all. The budget
test is the tree's first: `node --test tests/` now fails when a shipped
file grows past its budget, or when a poll's shape changes without the
test being updated on purpose.

What it measures, all with plain node, no dependencies:

- **Byte budgets per shipped file.** The CSS ships unminified
  (`LUCI_MINIFY_CSS:=0`, because it uses modern syntax), the JS may go
  through LuCI's jsmin in builds but is measured as committed. The
  budgets are set from today's sizes with headroom for the work in
  flight; they are ceilings to ratchet down, not targets to grow into.
- **Whole-package ceilings** for everything a browser may have to fetch
  from `htdocs/` (the theme's htdocs holds the icon set and the two
  woff2 files too).
- **A compile-cost proxy.** Every shipped script is parsed with
  `vm.Script` (as LuCI's `L.require` hands it to the browser's parser)
  and the parse of the whole set must stay under a ceiling. The proxy is
  V8 on a workstation — a real device parses perhaps 5–20× slower — but
  parse cost is roughly linear in bytes, so it tracks growth even if the
  absolute number says nothing about a MIPS router.
- **Poll-request assertions from the source.** What one full poll of the
  dashboard asks (nine batched calls, of which five are the device's own
  or conditional), what the fast lane asks (two small reads), what the
  client-rates lane caps itself at (`RATES_MAX`), what the access-points
  page asks per poll (two calls), and what the theme's shell asks per
  page (nothing but `system board` for the host chip, plus the menu the
  device already serves). A poll's shape changing — a new call in the
  loop, a cap lifted — fails the test until the test is updated with a
  commit message saying why, the way an ACL change must be.

What the numbers are (2026-12, commit 933c627): `vantage.css` 191 KiB
(1,270 rules), `app.css` 132 KiB (1,004 rules), `overview.js` 364 KiB
(6,981 lines), `menu-vantage.js` 139 KiB (3,111 lines), `model.js`
115 KiB (2,279 lines); all 19 shipped scripts parse in about 7 ms cold
under V8. The budgets sit 10–35 % above today's sizes (more, for the
small files, whose headroom costs nothing).

### How to tighten them

- After a CSS or JS cleanup that removes real code, lower the budgets to
  the new sizes plus a few percent, in the same commit. The point of a
  budget is that removing code is rewarded and adding code is a
  decision; a budget that only ever goes up measures nothing.
- When a genuinely new feature needs bytes, raise the budget in its own
  commit saying what the feature costs and why, exactly as an ACL change
  is handled in AGENTS.md rule 6.
- The compile proxy's ceiling (100 ms on a workstation for all 19 files,
  against today's ~7 ms cold) is deliberately loose; it is a tripwire
  against an order-of-magnitude change (a bundle, a vendored library),
  not a fine instrument. Once the visual harness (section 2) exists, a
  real first-paint measurement on a throttled CPU replaces it as the
  meaningful number, and this one stays only as the fast check.
- Not measured here, deliberately: DOM size and request counts at
  runtime need a browser (section 2), and the replay's coverage gaps
  (a recording plus a rootfs, both outside the repo) make them unfit for
  `node --test` in CI.

## 2. The visual harness (SPEC §7): options, not built yet

SPEC §7 promises a "headless screenshot suite over a fixed page list
(light/dark/mobile) for visual review". It does not exist: no
puppeteer/playwright/chromium anywhere, and CI (`.github/workflows/ci.yml`)
is plain node plus the security checks. Three honest ways to build it:

### Option A — Chrome/Chromium's own headless CLI, zero dependencies

Launch a real headless Chrome per page:

```
chrome --headless=new --disable-gpu --hide-scrollbars \
  --window-size=1440,900 --screenshot=shots/light/status-overview.png \
  --virtual-time-budget=15000 http://127.0.0.1:<port>/admin/status/overview
```

with `--force-prefers-color-scheme=dark` for the dark pass, a 390×844
`--window-size` for mobile, and a `--user-data-dir` per run so the
replay's session cookie can be planted (the replay logs in with any
username, but the session is a cookie the page needs).

- **Pros:** no npm dependency anywhere (the project ships none and the
  maintainer's zero-dependency rule holds for dev tooling too); the CI
  cost is `apt-get install chromium-browser` (already how CI installs
  cmake/gettext) or Chrome for Testing's zip; what it renders is a real
  browser, so CSP, fonts and custom properties behave as they do for
  users. A puppeteer-free CDP client (a few hundred lines over
  `--remote-debugging-port`, hand-rolled WebSocket frames) is the
  fallback if `--screenshot` alone proves too coarse (e.g. it cannot
  wait for the dashboard's first poll; `--virtual-time-budget` helps but
  fast-forwards timers, which the dashboard's clock-sensitive poll code
  may not like).
- **Cons:** Chrome's CLI is one-shot per page — no interaction (opening
  the palette, a drawer), no reliable "wait until painted after the
  first poll", and pixel diffs across Chrome versions are noisy, so the
  suite would be for human review of the shots, not for byte-exact CI
  diffs. Headless Chrome on the 20-minute CI job adds a few minutes and
  a browser to install; on a fork PR without a mirror there is nothing to
  shoot anyway (see below).

### Option B — a dev-only puppeteer (or playwright) dependency

`package.json` with one devDependency, `dev/visual/shoot.js` driving it:
wait for selectors, wait for the first poll, three viewports, dark via
emulated media, pixelmatch for diffs (itself a dependency, or hand-rolled
— it is a trivial per-pixel compare).

- **Pros:** the real tool for the job: deterministic waits, interaction,
  stable diffs, one command for maintainers on macOS too. Playwright
  brings its own browser build, which sidesteps "which Chrome is on this
  runner".
- **Cons:** breaks the project's most visible rule. There is no
  `package.json` today on purpose ("No npm, no `package.json`, no build
  step for the UI" — AGENTS.md); a devDependency is a supply-chain
  surface (postinstall scripts, a node_modules tree) for every
  contributor and every CI run, for a tool only maintainers with a
  recording can use. It also cannot run in CI as committed: the suite
  needs a mirror and a rootfs, both deliberately outside the repo.

### Option C — nothing; keep reviewing by hand

The replay plus `--demo` already produce every screenshot the README and
`docs/screenshots/` hold, by hand. The cost is that visual regressions
are found by whoever looks, not by a suite; the benefit is that nothing
rots and no tooling is maintained.

### What the replay can and cannot do for any of them

- It serves a fixed page list fine: it is a plain web server on
  127.0.0.1, the recorded menu resolves paths, and `--theme-dir`/
  `--app-dir` load the working tree. A page list (`dev/visual/pages.json`
  or similar: the dashboard, a few stock pages, the login page, the
  firewall overview, the access-points page under `--aps`) is the only
  new piece the harness needs.
- **`--demo` is required for everything shared.** AGENTS.md rule 3:
  screenshots only from `--demo` mode, which pseudonymises the recording.
  Nothing *shipped* needs `--demo` — it is a property of the replay run,
  not of the packages — but a harness whose whole output is screenshots
  must run against `--demo` by construction, and refuse to shoot without
  it (the flag makes the requirement structural, not a reminder).
- **CI cannot run any of them as committed**: no mirror, no rootfs, by
  design (rule 2). So the suite is a maintainer tool first — run
  locally, output reviewed, and (optionally) a manual-dispatch workflow
  on a machine that holds a recording. That is also why byte budgets,
  which need neither, are the part worth putting in CI now.

### Recommendation

**Option A, built only if and when a maintainer with a recording wants
it, and only for human-reviewed shots — not for CI diffs.** Reasons: it
keeps the zero-dependency rule that the project is built around (a
devDependency would contradict the one thing AGENTS.md states about
tooling); the suite's real audience is the maintainer reviewing a visual
change locally, where a few minutes of Chrome beats a hand-rolled CDP
client; and the part of the promise that *can* run in CI — the budgets —
is already covered by `tests/budget.test.js` without a browser.

**Not implemented, on purpose.** The decision this note asks for:

1. Is the visual suite worth building at all (Option C is a fine answer
   while the maintainer reviews by hand), and
2. if yes, Option A (zero-dependency, CLI Chrome, human-reviewed shots)
   or Option B (a dev-only puppeteer/playwright, the maintainer's own
   preference would settle it — the project ships no dependencies, but
   dev tooling "may differ", and only the maintainer knows how much the
   zero-dependency rule is meant to cover).

Nobody should build either until that is answered; the budgets need no
answer and are here.
