// The release v2.3 story in six steps: the release, the test run, the cause of each failure, the harness
// (Claude investigates Jira through MCP and decides FIX / ASK / FLAG), the fix and its gate, and the record
// in BrowserStack Test Management. Writes evidence/report.html.
//   npm run harness                 all six steps in one go
//   npm run harness:step-by-step    the same, pausing before each step, for a live audience
// Options, after -- :
//   --on-browserstack            run the tests on BrowserStack Automate (otherwise local Chrome)
//   --post-to-test-management    record every verdict in a BrowserStack Test Management run
//   --use-saved-ai-replies       use the saved replies only: no network, same result every time
import fs from 'node:fs';
import path from 'node:path';
import { decide, proposeSharedFix, releaseIssues, storyTitles, type Verdict } from './ai.js';
import { gate } from './gate.js';
import { renderReport } from './report.js';
import { call, closeAll } from './mcp.js';
import { finishedRuns, flaky, passed, readJson, ROOT, run, runProposed, runStaged, startApp, type TestRun } from './pw.js';

type Change = { id: string; what: string; expected: Verdict };
type Decision = Awaited<ReturnType<typeof decide>>;
type GateResult = Awaited<ReturnType<typeof gate>>;
type TestVerdict = Verdict | 'unexplained';

const releasePlan = readJson<{ release: string; changes: Change[] }>('engine/data/scenarios.json');
const testCases = readJson<{ id: string; file: string; title: string }[]>('engine/data/tm-cases.json');
const RELEASE = releasePlan.release;
const CHANGE_IDS = releasePlan.changes.map((c) => c.id);
const ALL_CHANGES_ON = CHANGE_IDS.join(',');
const SHARED_DATA_FILE = 'fixtures/data.ts';
const TM_PROJECT = 'PR-2'; // Test Management project "TechGear Web Store"
const TM_PROJECT_NUMBER = 4315626;

const readSource = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const testCaseId = (file: string, title: string) => testCases.find((c) => `tests/${c.file}.spec.ts` === file && c.title === title)?.id ?? '—';
const changeDescription = (changeId: string) => releasePlan.changes.find((c) => c.id === changeId)!.what;
const callBrowserStack = (tool: string, args: Record<string, unknown>) => call('browserstack', tool, args);

// ─────────── Options ───────────
const OPTIONS = ['--step-by-step', '--on-browserstack', '--post-to-test-management', '--use-saved-ai-replies'];
const unknownOptions = process.argv.slice(2).filter((a) => !OPTIONS.includes(a));
if (unknownOptions.length) {
  console.error(`Unknown option: ${unknownOptions.join(' ')}\nValid options: ${OPTIONS.slice(1).join('  ')}`);
  process.exit(1);
}
const option = (name: string) => process.argv.includes(name);
const STEP_BY_STEP = option('--step-by-step');
const SAVED_REPLIES = option('--use-saved-ai-replies');
const ON_BROWSERSTACK = option('--on-browserstack');
const POST_TO_TEST_MANAGEMENT = option('--post-to-test-management');

// ─────────── Terminal output ───────────
const style = (code: number) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
const bold = style(1), dim = style(2), redText = style(31), green = style(32), yellow = style(33), cyan = style(36);
// A live status line under the current step: what is running now, and for how long. It is redrawn in place,
// only on a real terminal, and cleared before anything else is printed.
const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
let statusText: () => string = () => '';
let statusTimer: NodeJS.Timeout | undefined;
let statusSince = 0;
const clearStatusLine = () => { if (statusTimer) process.stdout.write('\r\x1b[2K'); };
function status(text: string | (() => string)) {
  statusText = typeof text === 'string' ? () => text : text;
  statusSince = Date.now();
  if (!process.stdout.isTTY || statusTimer) return;
  let frame = 0;
  statusTimer = setInterval(() => {
    const seconds = Math.round((Date.now() - statusSince) / 1000);
    process.stdout.write(`\r\x1b[2K  ${cyan(SPINNER[frame++ % SPINNER.length])} ${dim(`${statusText()} · ${seconds} s`)}`);
  }, 100);
}
function stopStatus() { clearStatusLine(); clearInterval(statusTimer); statusTimer = undefined; }
const say = (...lines: string[]) => { clearStatusLine(); console.log(lines.join('\n')); };
/** Playwright runs finished since the step started, for the status line. */
const runsSince = (start: number) => plural(finishedRuns - start, 'test run');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const verdictTag = (verdict: TestVerdict) => (verdict === 'FIX' ? green('✅ FIX ') : verdict === 'ASK' ? yellow('✋ ASK ') : redText('⛔ FLAG'));
// A sentence ends at . ! or ? followed by a space and a capital (so "$5.00" is not an ending).
const firstSentence = (text: string) => text.split(/(?<=[.!?])\s+(?=[A-Z"($])/)[0].trim();
const gateLine = (result: GateResult) => (result.verdict === 'ACCEPT' ? green('gate ✔ accepted') : redText(`gate ✘ ${result.verdict}: ${result.reason}`));
async function pause(next: string) {
  stopStatus();
  if (!STEP_BY_STEP) return;
  process.stdout.write(dim(`\n▶ Press Enter for ${next}… `));
  await new Promise((resume) => process.stdin.once('data', resume));
}
const startedAt = Date.now();
const elapsed = () => { const s = Math.round((Date.now() - startedAt) / 1000); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };
function step(n: number, title: string, about: string) {
  say('', bold(cyan(`━━ STEP ${n} of 6 · ${title} ${'━'.repeat(Math.max(3, 56 - title.length))}`)) + dim(`  ${elapsed()}`), dim(about));
}

const stopApp = await startApp();
try {
  let automateBuildUrl: string | undefined;
  say(bold(`TechGear Web Store · release ${RELEASE} · the evidence-gated test harness`));

  // ── STEP 1: the release, as Jira describes it ──
  await pause('step 1: the release');
  step(1, 'THE RELEASE', `Release ${RELEASE} is deployed to the test environment. What does Jira say is in it?`);
  try {
    const stories = await releaseIssues(RELEASE);
    say(`Jira (via MCP): ${stories.map((s) => `${bold(s.key)} ${s.summary}`).join(' · ')}`);
  } catch (e) {
    say(dim(`(Jira not reachable: ${String(e).slice(0, 80)})`));
  }
  say(`The build contains ${bold(String(CHANGE_IDS.length))} code changes. Only one is described in Jira.`);

  // ── STEP 2: run the tests ──
  await pause('step 2: run the tests');
  step(2, 'RUN THE TESTS', `All ${testCases.length} regression tests, each linked to a Jira story and a Test Management case.`);
  say(ON_BROWSERSTACK ? `Running on ${bold('BrowserStack Automate')}: real Chrome on Windows 11, 5 in parallel…` : 'Running locally in Chrome…');
  // A failing test is retried once: failing twice means it failed; passing on the retry means it's flaky.
  status(ON_BROWSERSTACK ? `${testCases.length} tests running on BrowserStack (sessions, videos and logs are being recorded)` : `${testCases.length} tests running in Chrome`);
  const releaseRun = await run({ env: { CHANGES: ALL_CHANGES_ON, BROWSERSTACK_BUILD_NAME: `Release ${RELEASE}` }, cloud: ON_BROWSERSTACK, retries: 1, workers: 6 });
  stopStatus();
  const failedTests = [...releaseRun].filter(([, result]) => !passed(result) && !flaky(result)); // [test id, result]
  const flakyCount = [...releaseRun.values()].filter(flaky).length;
  const passedCount = releaseRun.size - failedTests.length - flakyCount;
  say(`${green(`${passedCount} passed`)} · ${redText(`${failedTests.length} failed`)}${flakyCount ? ` · ${yellow(`${flakyCount} flaky (passed on retry)`)}` : ''}`);
  if (ON_BROWSERSTACK) {
    const auth = Buffer.from(`${process.env.BROWSERSTACK_USERNAME}:${process.env.BROWSERSTACK_ACCESS_KEY}`).toString('base64');
    const builds = await fetch('https://api.browserstack.com/automate/builds.json?limit=1', { headers: { Authorization: `Basic ${auth}` } })
      .then((r) => r.json() as Promise<{ automation_build: { hashed_id: string } }[]>).catch(() => []);
    if (builds[0]) {
      automateBuildUrl = `https://automate.browserstack.com/dashboard/v2/builds/${builds[0].automation_build.hashed_id}`;
      say(dim(`Videos and logs: ${automateBuildUrl}`));
    }
  }

  // ── STEP 3: find what broke each test ──
  await pause('step 3: find the cause');
  step(3, 'FIND THE CAUSE', 'Switch each change on by itself and rerun. A test that fails is broken by that change.');
  say(dim(`Running all ${CHANGE_IDS.length} at once…`));
  let changesChecked = 0;
  status(() => `each change switched on by itself, the suite rerun · ${changesChecked} of ${CHANGE_IDS.length} done`);
  const runWithOnly = Object.fromEntries(await Promise.all(CHANGE_IDS.map(async (changeId) => {
    const runResult = await run({ env: { CHANGES: changeId } });
    changesChecked++;
    return [changeId, runResult] as const;
  })));
  stopStatus();
  const causesOf = new Map(failedTests.map(([testId]) => [testId, CHANGE_IDS.filter((changeId) => !passed(runWithOnly[changeId].get(testId)))]));
  for (const change of releasePlan.changes) {
    const brokenCount = failedTests.filter(([testId]) => causesOf.get(testId)!.includes(change.id)).length;
    const label = (brokenCount ? `breaks ${String(brokenCount).padStart(2)} test${brokenCount === 1 ? '' : 's'}` : 'breaks nothing').padEnd(15);
    say(`  change ${change.id}  ${brokenCount ? label : dim(label)}  ${change.what}`);
  }

  // ── STEP 4: the harness decides, one change at a time ──
  await pause('step 4: the harness');
  step(4, 'THE HARNESS', 'Claude investigates Jira (via MCP) for each change and decides. Every quote is checked word for word.');
  say(dim(`${verdictTag('FIX')} update the test · ${verdictTag('ASK')} a person decides · ${verdictTag('FLAG')} app bug, the test stays red`), '');
  if (!SAVED_REPLIES) say(dim('Claude is investigating Jira for all changes at once, about a minute or two…'));
  let changesDecided = 0;
  status(() => `Claude is reading Jira through MCP · ${changesDecided} of ${CHANGE_IDS.length} changes decided`);
  const decisionFor: Record<string, Decision> = {};   // change id → its decision
  const investigatedOn: Record<string, string> = {}; // change id → the test case it was investigated on
  // The changes are independent, so they're investigated side by side; each verdict prints as it arrives.
  await Promise.all(releasePlan.changes.map(async (change) => {
    const [testId] = [...causesOf].find(([, changeIds]) => changeIds.includes(change.id)) ?? [];
    if (!testId) return;
    const test = releaseRun.get(testId)!;
    const failure = runWithOnly[change.id].get(testId)!; // the failure with only this change on
    const decision = await decide({ file: test.file, testSource: readSource(test.file), story: test.story, release: RELEASE, error: failure.error, evidence: failure.evidence });
    decisionFor[change.id] = decision;
    investigatedOn[change.id] = testCaseId(test.file, test.title);
    // The evidence behind the verdict: the broken story for FLAG, every verified source for FIX.
    const verifiedSources = [...new Set(decision.citations.filter((c) => c.verified).map((c) => (c.source === 'failure' ? 'the failure' : c.source)))];
    const evidence = decision.verdict === 'ASK' ? 'no supporting story found' : decision.verdict === 'FLAG' ? `breaks ${decision.breaks} ✔` : `${verifiedSources.join(', ')} ✔`;
    changesDecided++;
    // What Claude did, from the record of its Jira lookups, and its reason in one sentence.
    const trail = decision.lookups.map((l) => {
      const args = l.args as { jql?: string; issue_key?: string };
      return l.tool === 'jira_get_issue' ? `read ${args.issue_key}` : `searched → ${l.found.slice(0, 3).join(', ') || 'nothing'}`;
    }).join(' · ');
    // The evidence that carried the verdict: the broken rule for FLAG, the Jira (or failure) quote for FIX, the reason for ASK.
    const verified = decision.citations.filter((c) => c.verified);
    const keyQuote = decision.verdict === 'FLAG' ? verified.find((c) => c.source === decision.breaks)
      : decision.verdict === 'FIX' ? verified.find((c) => c.source !== 'failure') ?? verified[0] : undefined;
    const shown = keyQuote ? `${keyQuote.source === 'failure' ? 'the failure' : keyQuote.source}: "${keyQuote.quote.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim()}"` : firstSentence(decision.reason);
    say(`  change ${change.id}  ${verdictTag(decision.verdict)}  ${decision.headline}  ${dim(`· ${evidence}`)}`,
      dim(`             Jira: ${trail || 'no lookups'}`),
      dim(`             ${shown.length > 150 ? `${shown.slice(0, 147)}…` : shown}`));
  }));
  stopStatus();

  // A test may only be fixed if every change that broke it is a FIX.
  const verdictForTest = (testId: string): TestVerdict => {
    const verdicts = causesOf.get(testId)!.map((changeId) => decisionFor[changeId]?.verdict);
    return !verdicts.length ? 'unexplained' : verdicts.includes('FLAG') ? 'FLAG' : verdicts.includes('ASK') ? 'ASK' : 'FIX';
  };
  const countWith = (verdict: TestVerdict) => failedTests.filter(([testId]) => verdictForTest(testId) === verdict).length;
  const decidedChanges = releasePlan.changes.filter((c) => decisionFor[c.id]);
  const matchingExpected = decidedChanges.filter((c) => decisionFor[c.id].verdict === c.expected).length;
  say('', `${failedTests.length} failing tests: ${redText(`${countWith('FLAG')} stay red (app bug)`)} · ${yellow(`${countWith('ASK')} wait for a person`)} · ${green(`${countWith('FIX')} the AI may fix`)}`);
  say(dim(`${matchingExpected} of ${decidedChanges.length} verdicts match the expected answer`));

  // ── STEP 5: the fix and the gate ──
  await pause('step 5: the fix and the gate');
  step(5, 'THE FIX AND THE GATE', 'A fix is accepted only if it passes on the release AND still catches its Jira stories\' bugs.');
  type Fix = { kind: 'shared' | 'test'; file: string; tests: TestRun[]; proposal: string; gate: GateResult; decision: Pick<Decision, 'verdict' | 'headline' | 'reason' | 'citations' | 'lookups'> };
  const fixes: Fix[] = [];
  let testsToFix = failedTests.filter(([testId]) => verdictForTest(testId) === 'FIX').map(([, test]) => test);
  let acceptedSharedFix: Record<string, string> = {}; // { 'fixtures/data.ts': its new content }, once accepted

  // 5a. One change to the shared test data, if a story documents the new value.
  if (testsToFix.length > 1) {
    const step5Start = finishedRuns;
    status(() => `Claude is proposing one change to the shared test data, then the gate checks it · ${runsSince(step5Start)} done`);
    const shared = await proposeSharedFix({ release: RELEASE, failures: testsToFix.map((t) => ({ file: t.file, title: t.title, story: t.story, error: t.error })) });
    if (shared.fix && shared.proposedFile) {
      say(dim('  Trying one shared change to the test data first…'));
      const triedRun = await runStaged({ [SHARED_DATA_FILE]: shared.proposedFile }, { paths: [...new Set(testsToFix.map((t) => t.file))], titles: testsToFix.map((t) => t.title), env: { CHANGES: ALL_CHANGES_ON } });
      const fixedBySharedData = testsToFix.filter((t) => passed([...triedRun.values()].find((r) => r.file === t.file && r.title === t.title)));
      if (fixedBySharedData.length) {
        const result = await gate({ overrides: { [SHARED_DATA_FILE]: shared.proposedFile }, tests: fixedBySharedData, changes: CHANGE_IDS, appBug: false, release: releaseRun });
        say(`  ${gateLine(result)}  ${bold('shared test data')}: ${shared.headline} ${dim(`(fixes ${fixedBySharedData.length} tests)`)}`);
        fixes.push({ kind: 'shared', file: SHARED_DATA_FILE, tests: fixedBySharedData, proposal: shared.proposedFile, gate: result, decision: { verdict: 'FIX', headline: shared.headline, reason: shared.reason, citations: shared.citations, lookups: shared.lookups } });
        if (result.verdict === 'ACCEPT') {
          acceptedSharedFix = { [SHARED_DATA_FILE]: shared.proposedFile };
          testsToFix = testsToFix.filter((t) => !fixedBySharedData.includes(t));
        }
      }
    } else {
      say(dim(`  No shared fix: ${firstSentence(shared.reason)}`));
    }
  }

  // 5b. The rest, test by test (on top of an accepted shared fix). The tests are independent, so they're
  // fixed and gated side by side; each result prints as it arrives, and goes into the report in order.
  if (testsToFix.length) say(dim(`  Fixing and checking ${plural(testsToFix.length, 'more test')} side by side…`));
  const sharedDataNow = acceptedSharedFix[SHARED_DATA_FILE];
  const perTestStart = finishedRuns;
  if (testsToFix.length) status(() => `fixing ${plural(testsToFix.length, 'test')}, and the gate plants bugs to check each fix · ${runsSince(perTestStart)} done`);
  const perTestFixes = await Promise.all(testsToFix.map(async (test) => {
    // The failure Claude sees: on top of the accepted shared fix, if there is one.
    let failure = sharedDataNow ? await runProposed(test.file, test.title, readSource(test.file), { CHANGES: ALL_CHANGES_ON }, acceptedSharedFix) : test;
    let previousError: string | undefined;
    let proposal: string | undefined;
    let decision: Decision | undefined;
    let proposalPasses = false;
    // Up to 3 attempts; each new attempt is told why the last one still failed.
    for (let attempt = 1; attempt <= 3 && !proposalPasses; attempt++) {
      const answer = await decide({ file: test.file, testSource: readSource(test.file), story: test.story, release: RELEASE, error: failure.error, evidence: failure.evidence, previousError, fixture: sharedDataNow });
      if (!answer.proposedTest) break;
      proposal = answer.proposedTest;
      decision = answer;
      const proposalRun = await runProposed(test.file, test.title, proposal, { CHANGES: ALL_CHANGES_ON }, acceptedSharedFix);
      proposalPasses = passed(proposalRun);
      previousError = proposalRun.error;
      failure = proposalRun;
    }
    if (!proposal) return undefined;
    const result = await gate({ overrides: { ...acceptedSharedFix, [test.file]: proposal }, tests: [test], changes: CHANGE_IDS, appBug: false });
    say(`  ${gateLine(result)}  ${bold(testCaseId(test.file, test.title))}: ${decision!.headline}`);
    return { kind: 'test' as const, file: test.file, tests: [test], proposal, gate: result, decision: decision! };
  }));
  stopStatus();
  for (const fix of perTestFixes) if (fix) fixes.push(fix);
  if (!fixes.length) say(dim('  No tests to fix this time.'));

  // Story titles, for the Test Management notes and the report.
  const titleOf = await storyTitles().catch(() => ({} as Record<string, string>));
  const storyLabel = (key: string | null) => (key ? `${key}${titleOf[key] ? ` ${titleOf[key]}` : ''}` : 'none');
  const links: { label: string; url: string }[] = [];
  if (automateBuildUrl) links.push({ label: 'Automate build', url: automateBuildUrl });

  // ── STEP 6: record it in BrowserStack Test Management ──
  await pause('step 6: record it in Test Management');
  step(6, 'RECORD IT', 'Every outcome, with its evidence, goes into a BrowserStack Test Management run (via MCP).');
  if (POST_TO_TEST_MANAGEMENT) {
    const verifiedJiraQuote = (decision: Decision | undefined) => decision?.citations.find((c) => c.source !== 'failure' && c.verified);
    const cleanQuote = (quote: string) => quote.replace(/\*\*/g, '');
    // The note on each test's result: its verdict, what broke it, and the evidence.
    const resultNote = (testId: string) => {
      const causes = causesOf.get(testId)!;
      const brokenBy = causes.map((changeId) => `change ${changeId} (${changeDescription(changeId)})`).join(' and ');
      const verdict = verdictForTest(testId);
      if (verdict === 'FLAG') {
        const flag = causes.map((changeId) => decisionFor[changeId]).find((d) => d?.verdict === 'FLAG');
        const broken = flag?.citations.find((c) => c.source === flag.breaks && c.verified);
        return `FLAG: app bug, test left red. Broken by ${brokenBy}.${broken ? ` Contradicts ${storyLabel(broken.source)}: "${cleanQuote(broken.quote)}".` : ''}`;
      }
      if (verdict === 'ASK') return `ASK: needs a person. Broken by ${brokenBy}. No supporting Jira story was found, so the harness won't change the test.`;
      const fix = [...fixes].reverse().find((f) => f.tests.includes(releaseRun.get(testId)!));
      const evidence = causes.map((changeId) => verifiedJiraQuote(decisionFor[changeId])).find(Boolean);
      return `FIX: the test is out of date. Broken by ${brokenBy}.${evidence ? ` Evidence: ${storyLabel(evidence.source)}: "${cleanQuote(evidence.quote)}".` : ''}`
        + (fix ? ` Gate: ${fix.gate.verdict} (${fix.gate.reason}). The proposed fix is in the harness report.` : ' No working fix was found: a person should look.');
    };
    const STATUS_FOR: Record<TestVerdict, string> = { FLAG: 'failed', ASK: 'blocked', FIX: 'retest', unexplained: 'failed' };
    const created = await callBrowserStack('createTestRun', { project_identifier: TM_PROJECT, test_run: { name: `Release ${RELEASE}: harness triage`, description: `Harness verdicts for release ${RELEASE}. ${failedTests.length} of ${releaseRun.size} tests failed.`, test_cases: testCases.map((c) => c.id) } });
    const testRunId = created.match(/TR-\d+/)![0];
    let posted = 0;
    status(() => `posting each test's result to Test Management run ${testRunId} through MCP · ${posted} of ${releaseRun.size}`);
    for (const [testId, result] of releaseRun) {
      posted++;
      const caseId = testCaseId(result.file, result.title);
      if (caseId === '—') continue;
      const testResult = passed(result) ? { status: 'passed', description: 'Passed on the release.' }
        : flaky(result) ? { status: 'retest', description: 'Flaky: failed once, then passed on the retry. Not a release failure; worth stabilising.' }
        : { status: STATUS_FOR[verdictForTest(testId)], description: resultNote(testId) };
      await callBrowserStack('addTestResult', { project_identifier: TM_PROJECT, test_run_id: testRunId, test_case_id: caseId, test_result: testResult });
    }
    stopStatus();
    const testRunUrl = `https://test-management.browserstack.com/projects/${TM_PROJECT_NUMBER}/test-runs/${testRunId}`;
    links.push({ label: `Test Management run ${testRunId}`, url: testRunUrl });
    say(`Posted ${releaseRun.size} results to run ${bold(testRunId)}: passed ${passedCount} · flaky ${flakyCount} · failed ${countWith('FLAG')} (FLAG) · blocked ${countWith('ASK')} (ASK) · retest ${countWith('FIX')} (FIX)`, `  ${testRunUrl}`);
  } else {
    say(dim('Skipped: add --post-to-test-management to record these results in a Test Management run.'));
  }

  // ── The report: one HTML file, failures grouped by cause ──
  const jiraBase = (process.env.JIRA_BASE_URL ?? '').replace(/\/+$/, '');
  links.push({ label: `Jira release ${RELEASE}`, url: `${jiraBase}/issues/?jql=${encodeURIComponent(`project = TGS AND fixVersion = "${RELEASE}"`)}` });
  const trimmedLines = (text: string) => text.split('\n').map((line) => line.trim());
  const isCode = (line: string) => !!line && !line.startsWith('//');
  const html = renderReport({
    release: RELEASE,
    generatedAt: new Date(),
    where: ON_BROWSERSTACK ? 'BrowserStack Automate · Chrome on Windows 11' : 'Local run · Chrome',
    savedReplies: SAVED_REPLIES,
    jiraBase,
    links,
    storyTitles: titleOf,
    tests: [...releaseRun].map(([testId, result]) => ({
      id: testCaseId(result.file, result.title), title: result.title, story: result.story, causes: causesOf.get(testId) ?? [],
      outcome: passed(result) ? 'passed' : flaky(result) ? 'flaky' : verdictForTest(testId),
    })),
    changes: releasePlan.changes.map((c) => ({ ...c, decision: decisionFor[c.id], investigatedOn: investigatedOn[c.id] })),
    fixes: fixes.map((fix) => {
      const before = trimmedLines(readSource(fix.file));
      const after = trimmedLines(fix.proposal);
      return {
        kind: fix.kind,
        file: fix.file,
        testIds: fix.tests.map((t) => testCaseId(t.file, t.title)),
        removed: before.filter((line) => isCode(line) && !after.includes(line)),
        added: after.filter((line) => isCode(line) && !before.includes(line)),
        gate: fix.gate,
        decision: fix.decision,
      };
    }),
  });
  fs.mkdirSync(path.join(ROOT, 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'evidence', 'report.html'), html);
  say('', `${bold(`Done in ${elapsed()}.`)} The full detail (every quote, fix and gate check): ${bold('evidence/report.html')}`);
} finally {
  stopStatus();
  stopApp();
  await closeAll();
  process.stdin.pause();
}
// A Jira server waiting on a dead network would otherwise keep the finished run open for a minute or more.
process.exit(0);
