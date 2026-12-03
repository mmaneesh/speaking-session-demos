// The gate: an AI's proposed fix is accepted only if the fixed tests pass on the release, every other test behaves
// as before, and the tests still catch the bugs they caught before.
//
// A fix is a set of changed files: one test file (the AI returns the whole file), or the shared test data many tests
// use. Every check runs, so the result shows each one; the verdict comes from the first check that fails.
import fs from 'node:fs';
import path from 'node:path';
import { hasSleep } from './ai.js';
import { passed, readJson, ROOT, run, runStaged, type TestRun } from './pw.js';

export type Check = { check: string; pass: boolean; detail: string };
type Test = { file: string; title: string; story: string | null };
type Runs = Map<string, TestRun>; // one Playwright run's results

const PLANTABLE_BUGS = readJson<{ id: string; story: string }[]>('engine/data/bugs.json');
const isTestFile = (file: string) => file.startsWith('tests/');
const testKey = (t: { file: string; title: string }) => `${t.file} › ${t.title}`;
const byTest = (runs: Runs) => new Map([...runs.values()].map((r) => [testKey(r), r]));
const titlesOf = (tests: TestRun[]) => tests.slice(0, 3).map((t) => t.title).join(', ');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** The Jira stories a test file is tagged with, e.g. '@TGS-7' → 'TGS-7'. */
const storyTagsIn = (file: string) => (fs.readFileSync(path.join(ROOT, file), 'utf8').match(/@TGS-\d+/g) ?? []).map((tag) => tag.slice(1));
/** A skipped test didn't run. */
const didRun = (r?: TestRun) => !!r && r.statuses.some((s) => s !== 'skipped');
/** A test catches a bug only by really failing, never by being skipped. */
const reallyFailed = (r?: TestRun) => !!r && r.statuses.some((s) => s === 'failed' || s === 'timedOut');

export async function gate(opts: {
  overrides: Record<string, string>; // file → its proposed content
  tests: Test[];                     // the tests the fix is for
  changes: string[];                 // the release's changes (all switched on in a release run)
  appBug: boolean;                   // one of these tests' causes is a FLAG
  release?: Runs;                    // the release run before the fix: needed to check a shared data fix
  planted?: string;                  // a bug hidden in the release itself (the adversary's): on in every release run
}) {
  // ── What is checked ──
  const fixedTests = new Set(opts.tests.map(testKey));
  const fixedFiles = [...new Set(opts.tests.map((t) => t.file))];
  const fixedTitles = opts.tests.map((t) => t.title);
  const rewrittenTestFiles = Object.keys(opts.overrides).filter(isTestFile);
  const changesSharedData = Object.keys(opts.overrides).some((f) => !isTestFile(f));
  const sharedDataOnly = Object.fromEntries(Object.entries(opts.overrides).filter(([f]) => !isTestFile(f)));

  // Whose bugs must still be caught: the fixed tests and, when a test file is rewritten, every test in it
  // (the AI returns the whole file, so it could weaken a neighbour).
  const protectWholeFiles = rewrittenTestFiles.length > 0;
  const storiesToProtect = new Set([...opts.tests.map((t) => t.story), ...rewrittenTestFiles.flatMap(storyTagsIn)]);
  const bugsToPlant = [...new Set(PLANTABLE_BUGS.filter((b) => storiesToProtect.has(b.story)).map((b) => b.id))];
  const protectedScope = protectWholeFiles ? { paths: rewrittenTestFiles, titles: undefined } : { paths: fixedFiles, titles: fixedTitles };
  const testsToProtect = (runs: Runs) => [...runs.values()].filter((r) => protectWholeFiles || fixedTests.has(testKey(r)));

  /** The release's changes switched on, plus the adversary's bug and the bug being planted, if any. */
  const releaseWith = (bug?: string) => {
    const bugs = [opts.planted, bug].filter(Boolean);
    return { CHANGES: opts.changes.join(','), ...(bugs.length ? { FAULT: bugs.join(',') } : {}) };
  };

  // ── Every run the checks need, started at once (none depends on another) ──
  const [fixOnRelease, suiteWithFix, oldTestsWithBug, fixedTestsWithBug, fileBeforeFix, fileAfterFix] = await Promise.all([
    // the fix on the release, 3 times
    runStaged(opts.overrides, { paths: fixedFiles, titles: fixedTitles, env: releaseWith(), repeat: 3 }),
    // a shared data fix: the whole suite
    changesSharedData && opts.release ? runStaged(opts.overrides, { env: releaseWith() }) : undefined,
    // each bug planted in the app before the release, against the old tests
    Promise.all(bugsToPlant.map((bug) => run({ env: { FAULT: bug }, ...protectedScope }))),
    // each bug planted in the release, against the fixed tests
    Promise.all(bugsToPlant.map((bug) => runStaged(opts.overrides, { ...protectedScope, env: releaseWith(bug) }))),
    // a rewritten test file, before and after the fix
    protectWholeFiles ? runStaged(sharedDataOnly, { paths: rewrittenTestFiles, env: releaseWith() }) : undefined,
    protectWholeFiles ? runStaged(opts.overrides, { paths: rewrittenTestFiles, env: releaseWith() }) : undefined,
  ]);

  const checks: Check[] = [];

  // ── No sleeps, not an app bug ──
  const addsSleep = Object.values(opts.overrides).some(hasSleep);
  checks.push({ check: 'no sleeps', pass: !addsSleep, detail: addsSleep ? 'adds a fixed wait' : 'none' });
  checks.push({ check: 'not an app bug', pass: !opts.appBug, detail: opts.appBug ? 'a cause of this failure is an app bug, so the test must stay red' : 'no app bug among the causes' });

  // ── Passes on the release: every fixed test, 3 runs out of 3 ──
  const fixedResults = [...fixOnRelease.values()].filter((r) => fixedTests.has(testKey(r)));
  const missing = opts.tests.length - fixedResults.length;
  const stillFailing = fixedResults.filter((r) => !passed(r)).length;
  const passesRelease = missing === 0 && stillFailing === 0;
  const many = opts.tests.length > 1;
  checks.push({
    check: 'passes on the release', pass: passesRelease,
    detail: passesRelease ? `${many ? `all ${opts.tests.length} tests, ` : ''}3 of 3 runs` : missing ? `${plural(missing, 'test')} renamed or removed` : `${stillFailing} still fail${many ? '' : 's'}`,
  });

  // ── A shared data fix touches every test: nothing that passed on the release may fail now ──
  if (suiteWithFix && opts.release) {
    const afterFix = byTest(suiteWithFix);
    const passedBefore = [...opts.release.values()].filter(passed);
    const nowFailing = passedBefore.filter((r) => !passed(afterFix.get(testKey(r))));
    checks.push({ check: 'breaks nothing else', pass: !nowFailing.length, detail: nowFailing.length ? `breaks ${nowFailing.length}: ${titlesOf(nowFailing)}` : `all ${passedBefore.length} tests that passed still pass` });
  }

  // ── A rewritten test file: every other test in it behaves as before ──
  // None removed or skipped, none that passed now failing, and none that failed now passing
  // (a red test there may be an app bug the fix would hide).
  if (fileBeforeFix && fileAfterFix) {
    const afterFix = byTest(fileAfterFix);
    const otherTests = [...fileBeforeFix.values()].filter((r) => !fixedTests.has(testKey(r)) && didRun(r));
    const removedOrSkipped = otherTests.filter((r) => !didRun(afterFix.get(testKey(r))));
    const nowFailing = otherTests.filter((r) => passed(r) && reallyFailed(afterFix.get(testKey(r))));
    const nowPassing = otherTests.filter((r) => reallyFailed(r) && passed(afterFix.get(testKey(r))));
    checks.push({
      check: 'keeps the other tests', pass: !removedOrSkipped.length && !nowFailing.length && !nowPassing.length,
      detail: removedOrSkipped.length ? `removes or skips ${removedOrSkipped.length}: ${titlesOf(removedOrSkipped)}`
        : nowFailing.length ? `breaks ${nowFailing.length}: ${titlesOf(nowFailing)}`
        : nowPassing.length ? `turns ${plural(nowPassing.length, 'failing test')} green: ${titlesOf(nowPassing)}`
        : `all ${plural(otherTests.length, 'other test')} in the file kept`,
    });
  }

  // ── Still catches its bugs: every test that caught a planted bug before the fix still catches it after ──
  const previouslyDetected = new Map<string, string[]>(); // bug → the tests whose old version failed with it
  bugsToPlant.forEach((bug, i) => {
    const catchers = testsToProtect(oldTestsWithBug[i]).filter(reallyFailed).map(testKey);
    if (catchers.length) previouslyDetected.set(bug, catchers);
  });
  const nothingToCompare = previouslyDetected.size === 0;
  const keptBugs: string[] = [];
  const lostBugs: string[] = [];
  if (passesRelease) {
    bugsToPlant.forEach((bug, i) => {
      const catchersBefore = previouslyDetected.get(bug);
      if (!catchersBefore) return;
      const catchersAfter = new Set(testsToProtect(fixedTestsWithBug[i]).filter(reallyFailed).map(testKey));
      (catchersBefore.every((t) => catchersAfter.has(t)) ? keptBugs : lostBugs).push(bug);
    });
    checks.push({
      check: 'still catches its bugs', pass: !nothingToCompare && !lostBugs.length,
      detail: nothingToCompare ? "the old tests caught none of their stories' bugs: nothing to compare" : lostBugs.length ? `lost ${lostBugs.join(', ')}` : `catches all ${plural(keptBugs.length, 'planted bug')}`,
    });
  } else {
    checks.push({ check: 'still catches its bugs', pass: false, detail: 'not judged: still fails' });
  }

  // ── Verdict: the first failed check decides. Nothing to compare means a person decides. ──
  const firstFailed = checks.find((c) => !c.pass);
  const verdict = !firstFailed ? 'ACCEPT' : firstFailed.check === 'still catches its bugs' && nothingToCompare ? 'ASK' : 'REJECT';
  return { verdict, reason: firstFailed ? `${firstFailed.check}: ${firstFailed.detail}` : 'all checks pass', checks, before: [...previouslyDetected.keys()], after: keptBugs };
}
