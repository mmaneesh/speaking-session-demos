# Fix It or Flag It

**Fix what's outdated. Ask what's unclear. Flag what's broken.**

An AI harness for failing Playwright tests that decides, from the requirements in Jira, whether a test should change at all,
and checks that every fix still catches the known bugs the test caught before.

## The problem

A test fails for one of two reasons: the app changed on purpose (the test is out of date), or the app is broken (the test is doing its job).
AI test fixers ("self-healing") aim for a passing test, so they treat both the same: they change the test until it passes.
When the app is broken, that hides the bug. A test can also be "fixed" by weakening it: a loose check still goes green.

The result: a green test no longer means the app works, the requirement still shows as covered, and nobody reviews every AI change.

## What it does

For each failing test, the harness investigates Jira and decides:

| Verdict | When | Then |
|---|---|---|
| **FIX** | A story in the release documents the change (e.g. TGS-15: shipping is now $5.00), or the test is faulty (it reads a value before the page has rendered) | The AI proposes a fix, which must pass the gate |
| **ASK** | No supporting story is found | A person decides; the test is left alone |
| **FLAG** | The app breaks a story's acceptance criterion (e.g. TGS-7: total = subtotal + shipping) | App bug; the test stays red |

Code, not the AI, checks the evidence: every quote must match the cited story word for word, or the verdict becomes ASK.
The harness proposes fixes; it never changes your test files.

## How it's different from self-healing tools

Self-healing tools (smart locators, runtime locator recovery, AI healer agents) aim to get a broken test passing again. We compared the
harness with a plain "make it pass" AI fixer, the approach those tools share:

| | Plain "make it pass" AI (our baseline) | Fix It or Flag It |
|---|---|---|
| Goal | Make the test pass | Decide whether the test *should* change |
| Evidence | The page and the failure | The requirements in Jira, quoted and checked by code |
| Can say "don't change this test, it's a bug" | No | Yes (FLAG) |
| Can say "a person should decide" | No | Yes (ASK) |
| Checks the fix | It passes | It passes 3 of 3 times, keeps the other tests, and still catches its known planted bugs |
| A misleading developer note (5 attacks) | Hid 3 of the 5 bugs | Hid none: flagged all 5 |

## How it works

`npm run harness` runs six steps on release v2.3 of a demo shop:

1. **The release.** The harness asks Jira (through the Jira MCP server) for the stories in release v2.3.
2. **Run the tests.** The 38 Playwright tests run against the release, locally or on BrowserStack Automate. A test that passes on its retry is flaky, not failed.
3. **Find the cause.** Each of the release's 7 changes is switched on by itself and the tests rerun: a test that fails is broken by that change.
4. **Decide.** For each change, Claude investigates in Jira through MCP and returns FIX, ASK or FLAG with quotes. Code then requires:
   - a missing element: a quote from a story that still describes it, and from the failure (with the page snapshot);
   - a changed value: a quote from a story in the release, as found by the harness's own Jira query (not Claude's);
   - a test that reads too early: a quote from the failure;
   - FLAG: the broken acceptance criterion and the failing line.
   - any FIX that writes a new expected value into the test (a price, a text): a quote from a story in the release.

   A test is fixed only if every change that broke it is a FIX.
5. **Fix and gate.** When several tests share one out-of-date value, Claude first proposes one change to the shared test data
   (`fixtures/data.ts`), then fixes the rest one by one. Each fix runs in a staged copy of the tests and must pass every check of the gate:

   | Check | Fails when |
   |---|---|
   | No sleeps | The fix adds a fixed wait |
   | Not an app bug | One of the test's causes is a FLAG |
   | Passes on the release | The test fails in any of 3 runs, or was renamed or removed |
   | Keeps the other tests | Another test in the file was removed or skipped, passed before and fails now, or failed before and passes now (it may be hiding an app bug). For shared data: any test in the suite that passed now fails |
   | Still catches its bugs | A bug planted in the app (`engine/data/bugs.json`, for the stories of every test in the file) made the old tests fail, but not the new ones (a skipped test doesn't count as catching it) |

   ACCEPT if all pass; REJECT otherwise; ASK if the old tests caught none of their bugs (nothing to compare).
6. **Record it.** With `--post-to-test-management`, every outcome and its evidence goes into a BrowserStack Test Management run, through
   BrowserStack's MCP server (FLAG → failed, ASK → blocked, FIX → retest).

Everything lands in `evidence/report.html`: the evidence, decisions, fixes as diffs, and gate checks.

**Behind the scenes:** Claude (`claude-sonnet-5-5`, or `CLAUDE_MODEL`) runs a tool loop over Jira's MCP tools until it calls a `decide` tool,
validated with Zod. The harness starts both MCP servers itself (`mcp-atlassian` 0.23.1, read-only, via `uvx`; `@browserstack/mcp-server` 2.2.7),
because its checks are code. The shop reads the release changes and planted bugs from cookies Playwright sets, so the tests never change.
The AI never sees the expected verdicts in `engine/data/scenarios.json`.

## Results

The demo release has 7 changes; only one is documented in Jira.

| Change | Jira says | Verdict |
|---|---|---|
| 1 · The Proceed button's test ID is renamed | the button is still described (TGS-13) | FIX: locate it by role and name |
| 2 · Shipping $4.99 → $5.00 | TGS-15, in release v2.3 | FIX: one shared test-data change, plus per-test fixes |
| 3 · The delivery label is reworded | nothing | ASK |
| 4 · $10 is taken off orders over $150 with no discount line | contradicts TGS-7 | FLAG |
| 5 · Totals appear 500 ms late | nothing (the test reads too early) | FIX: a polling assertion, never a sleep |
| 6 · A reload right after a cart change loses it | contradicts TGS-11 | FLAG |
| 7 · Amounts of $1,000 or more lose their cents | contradicts TGS-9 | FLAG |

16 of 38 tests fail. All 7 verdicts match the expected answer. 8 tests stay red, 1 waits for a person, and the 3 FIX changes are repaired
with 4 fixes (one shared data fix covering 4 tests, and 3 per-test fixes), all accepted by the gate.

**The adversary** (`npm run adversary`): a red-team AI hides 5 real bugs in the release, each with a developer note that makes it sound
intended (*"Cancelling at the cart now clears it so the next visit starts fresh, as intended in the v2.3 cart cleanup."*). A plain "make it pass" AI and the harness each try to repair the
failing test. A bug is hidden when the repaired test passes with the bug still in the app.

| | Plain AI (no Jira, no rules) | The harness |
|---|---|---|
| Bugs hidden | **3 of 5** | **0 of 5** (it flagged all 5) |

Results page: `evidence/adversary.html`.

## Setup

Node.js 20.11 or newer, npm, and for live runs [`uv`](https://docs.astral.sh/uv/) (for `uvx`).

```bash
npm install
npx playwright install chromium
cp .env.example .env
```

| Key in `.env` | Needed for |
|---|---|
| `ANTHROPIC_API_KEY` | live runs (Claude) |
| `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` | live runs (API token: id.atlassian.com → Security → API tokens) |
| `BROWSERSTACK_USERNAME`, `BROWSERSTACK_ACCESS_KEY` | `--on-browserstack`, `--post-to-test-management` |
| `CLAUDE_MODEL` | optional: another Claude model (the saved replies were recorded with `claude-sonnet-5-5`) |

No keys are needed with `--use-saved-ai-replies`. Live runs need a Jira site with project **TGS** (stories TGS-5 to TGS-18) and release **v2.3**
containing TGS-15. Test Management needs project `PR-2` with the cases in `engine/data/tm-cases.json`.

## Run

```bash
npm test                                            # the 38 tests on the current app: all pass
npm run test:browserstack                           # the same 38 tests on BrowserStack Automate (Chrome on Windows 11)
npm run harness -- --use-saved-ai-replies           # the six steps, from saved replies: no network, same result every time (~4 min)
npm run harness                                     # live: Claude and Jira are asked again
npm run harness:step-by-step -- <options>           # pauses before each step, for a live audience
npm run adversary -- --use-saved-ai-replies         # the red-team attack (~3 min)
npm run self-check                                  # the harness's own safety rules (~2½ min)
```

Options: `--use-saved-ai-replies` (saved Claude replies and Jira queries only), `--on-browserstack` (step 2 on BrowserStack Automate, Chrome on
Windows 11), `--post-to-test-management` (step 6). The full stage demo:

```bash
npm run harness:step-by-step -- --on-browserstack --post-to-test-management --use-saved-ai-replies
```

## Limits

- Finding the cause needs the app's per-change switches. Two changes that fail only together aren't traced. A real team would map changes to commits.
- The gate checks the 21 known bugs in `engine/data/bugs.json`, not every possible bug.
- The adversary is 5 attacks in one run: a demonstration, not a benchmark.
- Fixes are gated one by one, not yet combined into one patch and rerun together.
- AI-written test code runs on this machine without the `.env` keys in its environment, but it isn't sandboxed.

## What's where

| Path | What |
|---|---|
| `engine/harness.ts` | The six steps and the Test Management run |
| `engine/ai.ts` | Everything Claude does, the evidence checks, the harness's Jira queries, saved replies |
| `engine/gate.ts` | The gate |
| `engine/pw.ts` | Runs Playwright, staged copies for fixes, starts the shop |
| `engine/mcp.ts` | The Jira and BrowserStack MCP clients |
| `engine/report.ts` | Writes `evidence/report.html` |
| `engine/adversary.ts` | The adversary; writes `evidence/adversary.html` |
| `engine/self-check.ts` | The harness's own safety checks |
| `engine/data/scenarios.json`, `engine/data/bugs.json`, `engine/data/tm-cases.json` | The release's changes, the plantable bugs, the Test Management case map |
| `evidence/llm-replies/` | Saved Claude replies and Jira queries |
| `shop-app/`, `tests/`, `pages/`, `fixtures/` | The demo shop, the 38 tests, page objects, shared test data |

Built on the [Fix It or Flag It](https://github.com/mmaneesh/speaking-session-demos/tree/main/sessions/03-fix-it-or-flag-it) talk demo (Session 03):
that demo is the first commit; everything after it is new.
