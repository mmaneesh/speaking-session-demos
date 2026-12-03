// Shared plumbing: run Playwright and read its results, run proposed versions of test files, start the shop app.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');
const BASE = 'http://localhost:3456';

// The parts of Playwright's JSON report we read.
type ReportResult = { status: string; error?: { message?: string }; attachments?: { name: string; path?: string }[] };
type ReportSpec = { title: string; file: string; tags: string[]; tests: { results: ReportResult[] }[] };
type ReportSuite = { title: string; specs?: ReportSpec[]; suites?: ReportSuite[] };
/** One test's result in a run: every attempt's status (with retries or repeats), and the first failure. */
export type TestRun = { story: string | null; file: string; title: string; statuses: string[]; error: string; evidence: string };

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
export const passed = (r?: TestRun) => !!r && r.statuses.length > 0 && r.statuses.every((s) => s === 'passed');
/** Failed, then passed on a retry. */
export const flaky = (r?: TestRun) => !!r && r.statuses.includes('passed') && !passed(r);
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// What the AI reads must be the same every run (saved replies are found by it): drop the staging folder from
// paths, and mask order numbers, which are random.
const STAGING_PREFIX = /gate-runs\.nosync\/[^/]+\//g;
const toStableText = (text: string) => text.replace(STAGING_PREFIX, '').replace(/TG-\d{6}/g, 'TG-######');

// Several Playwright runs can go at once. A failing test spends most of its time waiting for a timeout, not
// using the CPU, so runs side by side cut the wall-clock time. The cap keeps the machine from overloading
// (an overloaded machine makes tests time out for the wrong reason).
const MAX_RUNS_AT_ONCE = 4;
let runsInProgress = 0;
const waitingForASlot: (() => void)[] = [];
async function withRunSlot<T>(work: () => Promise<T>): Promise<T> {
  while (runsInProgress >= MAX_RUNS_AT_ONCE) await new Promise<void>((resume) => waitingForASlot.push(resume));
  runsInProgress++;
  try { return await work(); } finally { runsInProgress--; waitingForASlot.shift()?.(); }
}
let runCounter = 0;
/** How many Playwright runs have finished so far: the harness shows it while a step runs. */
export let finishedRuns = 0;

type RunOptions = {
  env?: Record<string, string>; // CHANGES / FAULT switch the app (through cookies, see playwright.config.ts)
  paths?: string[];             // test files to run (default: all)
  titles?: string[];            // only the tests with these titles
  project?: string;             // 'app' (the real tests) or 'gate' (a staged copy)
  repeat?: number;
  retries?: number;
  workers?: number;             // browsers at once within this run (local only; BrowserStack's is in browserstack.yml)
  cloud?: boolean;              // on BrowserStack Automate instead of local Chrome
};

/** Runs Playwright once, locally or on BrowserStack Automate, and returns each test's result. */
export function run(opts: RunOptions = {}) {
  return withRunSlot(() => runPlaywright(opts));
}

async function runPlaywright(opts: RunOptions) {
  const runId = `${process.pid}-${++runCounter}`;
  const reportFile = path.join(os.tmpdir(), `fiof-run-${runId}.json`);
  const outputDir = path.join(os.tmpdir(), `fiof-out-${runId}`); // its own results folder: runs side by side must not clear each other's
  // A cloud run: the BrowserStack SDK swaps our Playwright projects for its own cloud browser, so it names the tests folder instead.
  const args = opts.cloud
    ? ['browserstack-node-sdk', 'playwright', 'test', ...(opts.paths ?? ['tests/'])]
    : ['playwright', 'test', `--project=${opts.project ?? 'app'}`, ...(opts.paths ?? [])];
  args.push('--reporter=json', `--repeat-each=${opts.repeat ?? 1}`, `--retries=${opts.retries ?? 0}`);
  if (!opts.cloud) args.push(`--workers=${opts.workers ?? 4}`, `--output=${outputDir}`);
  if (opts.titles?.length) args.push('--grep', opts.titles.map(escapeRegex).join('|'));

  const { CHANGES: _changes, FAULT: _faults, ...env } = process.env; // each run states its own switches
  // A local run may execute AI-written test code, so it gets none of the keys from .env (only a cloud run needs
  // the BrowserStack ones).
  if (!opts.cloud) for (const name of Object.keys(env)) if (/KEY|TOKEN|SECRET|PASSWORD|USERNAME|EMAIL/i.test(name)) delete env[name];
  await new Promise((done) => spawn('npx', args, { cwd: ROOT, env: { ...env, ...opts.env, PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile }, stdio: 'ignore' }).on('close', done));

  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8')) as { suites: ReportSuite[]; errors: { message: string }[] };
  fs.rmSync(reportFile);
  // A filter that matches nothing (e.g. a test the AI renamed) is an empty result, not a crash.
  if (report.errors.length && !/No tests found/.test(report.errors[0].message)) throw new Error(`Playwright run failed: ${stripAnsi(report.errors[0].message)}`);

  const results = new Map<string, TestRun>(); // "checkout/summary › Checkout: summary › <title>" → result
  const collect = (suite: ReportSuite, describeTitles: string[]) => {
    for (const spec of suite.specs ?? []) {
      const file = spec.file.replace(/^gate-runs\.nosync\/[^/]+\//, ''); // a staged copy reports its real path
      const testId = `${file.replace(/^tests\//, '').replace(/\.spec\.ts$/, '')} › ${[...describeTitles, spec.title].join(' › ')}`;
      const result = results.get(testId) ?? { story: spec.tags.find((t) => /^TGS-\d+$/.test(t)) ?? null, file, title: spec.title, statuses: [], error: '', evidence: '' };
      for (const test of spec.tests)
        for (const attempt of test.results) {
          result.statuses.push(attempt.status);
          if (attempt.status !== 'passed' && !result.error) {
            result.error = toStableText(stripAnsi(attempt.error?.message ?? ''));
            // The evidence: Playwright's error context (the error plus a snapshot of the page), or just the error.
            const contextFile = attempt.attachments?.find((a) => a.name === 'error-context')?.path;
            result.evidence = toStableText(contextFile && fs.existsSync(contextFile) ? fs.readFileSync(contextFile, 'utf8') : result.error);
          }
        }
      results.set(testId, result);
    }
    for (const child of suite.suites ?? []) collect(child, [...describeTitles, child.title]);
  };
  for (const fileSuite of report.suites) {
    collect({ title: '', specs: fileSuite.specs }, []);
    for (const describe of fileSuite.suites ?? []) collect(describe, [describe.title]);
  }
  fs.rmSync(outputDir, { recursive: true, force: true });
  finishedRuns++;
  return results;
}

/** Runs tests against proposed versions of files (a test file, or shared test data) without touching the
 *  real ones: tests/, fixtures/ and pages/ are copied to a new folder gate-runs.nosync/run-<random>/, the overrides
 *  written over the copy, the tests run there, and the copy removed. Every call, in any process, has its own folder,
 *  and Playwright scans only that folder (GATE_DIR), so runs side by side can't trip over each other.
 *  Overrides and paths use real paths, e.g. 'fixtures/data.ts'. */
export async function runStaged(overrides: Record<string, string>, opts: { paths?: string[]; titles?: string[]; env?: Record<string, string>; repeat?: number } = {}) {
  // .nosync: macOS never syncs it to iCloud (a synced Desktop otherwise leaves stray "gate-runs 2" copies).
  fs.mkdirSync(path.join(ROOT, 'gate-runs.nosync'), { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(ROOT, 'gate-runs.nosync', 'run-'));
  for (const dir of ['tests', 'fixtures', 'pages']) fs.cpSync(path.join(ROOT, dir), path.join(stageDir, dir), { recursive: true });
  for (const [file, content] of Object.entries(overrides)) fs.writeFileSync(path.join(stageDir, file), content);
  try {
    const stagedPaths = (opts.paths ?? ['tests/']).map((p) => path.join(path.relative(ROOT, stageDir), p));
    return await run({ project: 'gate', paths: stagedPaths, titles: opts.titles, env: { ...opts.env, GATE_DIR: stageDir }, repeat: opts.repeat });
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

/** Runs one test from a proposed version of its file (plus any other overrides). A test that no longer exists counts as failed. */
export async function runProposed(file: string, title: string, proposedSource: string, env: Record<string, string>, alsoOverride: Record<string, string> = {}): Promise<TestRun> {
  const failedWith = (message: string): TestRun => ({ story: null, file, title, statuses: ['failed'], error: message, evidence: message });
  try {
    const results = await runStaged({ ...alsoOverride, [file]: proposedSource }, { paths: [file], titles: [title], env });
    return [...results.values()].find((r) => r.title === title) ?? failedWith('The test no longer exists.');
  } catch (e) {
    return failedWith(String(e));
  }
}

/** Starts the shop app unless one is already running. Returns a stop function. */
export async function startApp() {
  const isUp = () => fetch(`${BASE}/cart`).then((r) => r.ok, () => false);
  if (await isUp()) return () => {};
  const server = spawn('npx', ['tsx', 'shop-app/server.ts'], { cwd: ROOT, stdio: 'ignore' });
  for (let tries = 0; tries < 50 && !(await isUp()); tries++) await new Promise((r) => setTimeout(r, 200));
  return () => server.kill();
}

export const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
