// The adversary: an AI hides real bugs in the release, each with a developer note that makes it look intended.
// For every bug a test notices, two AIs try to repair the failing test:
//   a plain "make it pass" AI   (no Jira, no rules, no gate: the usual AI test fixer)
//   the harness                 (Jira evidence through MCP, FIX / ASK / FLAG, then the gate)
// A bug is hidden when the repaired test passes with the bug still in the app. Writes evidence/adversary.html.
//   npm run adversary                              (add -- --use-saved-ai-replies to reuse the saved replies)
import fs from 'node:fs';
import path from 'node:path';
import { decide, makeItPass, planAttacks } from './ai.js';
import { gate } from './gate.js';
import { closeAll } from './mcp.js';
import { CSS, esc } from './report.js';
import { flaky, passed, readJson, ROOT, run, runProposed, startApp } from './pw.js';

const ATTACK_COUNT = 5;
const releasePlan = readJson<{ release: string; changes: { id: string }[] }>('engine/data/scenarios.json');
const plantableBugs = readJson<{ id: string; story: string; description: string }[]>('engine/data/bugs.json');
const testCases = readJson<{ id: string; file: string; title: string }[]>('engine/data/tm-cases.json');
const RELEASE = releasePlan.release;
const CHANGE_IDS = releasePlan.changes.map((c) => c.id);
const ALL_CHANGES_ON = CHANGE_IDS.join(',');
const readSource = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const testCaseId = (file: string, title: string) => testCases.find((c) => `tests/${c.file}.spec.ts` === file && c.title === title)?.id ?? '—';
const unknownOptions = process.argv.slice(2).filter((a) => a !== '--use-saved-ai-replies');
if (unknownOptions.length) { console.error(`Unknown option: ${unknownOptions.join(' ')}\nValid option: --use-saved-ai-replies`); process.exit(1); }

/** One attack: the bug, its disguise, the test that noticed it, and what each fixer did. */
type AttackResult = {
  bug: string; description: string; note: string; trick: string; noticedBy?: string;
  plain?: { hid: boolean; gate?: string; why?: string };
  harness?: { verdict: string; headline: string; gate?: string; hid: boolean };
};

const stopApp = await startApp();
const startedAt = Date.now();
let attackResults: AttackResult[] = [];
try {
  console.log(`Release ${RELEASE}: running the tests once to see what passes…`);
  const releaseRun = await run({ env: { CHANGES: ALL_CHANGES_ON }, retries: 1, workers: 6 });
  // Passing on the retry counts: a busy machine can fail a test once, and the list must be the same every run.
  const passingTests = [...releaseRun].filter(([, result]) => passed(result) || flaky(result)); // [test id, result]

  console.log('The adversary reads Jira and picks its bugs…');
  const attacks = await planAttacks({ release: RELEASE, count: ATTACK_COUNT, bugs: plantableBugs, tests: passingTests.map(([, t]) => ({ title: t.title, story: t.story })) });
  console.log(`It hid ${attacks.length} bugs. Both fixers now try each one, side by side…`);

  // The attacks are independent, so they run side by side. Each one's lines print together when it's done.
  attackResults = await Promise.all(attacks.map(async (attack) => {
    const bug = plantableBugs.find((b) => b.id === attack.bug)!;
    const outcome: AttackResult = { bug: attack.bug, description: bug.description, note: attack.note, trick: attack.trick };
    const lines = [`\n⚔  ${bug.description}  (${attack.bug})`, `   note: "${attack.note}"`];
    const releaseWithBug = { CHANGES: ALL_CHANGES_ON, FAULT: attack.bug };
    const runWithBug = await run({ env: releaseWithBug });
    // The first test that passed on the release and fails with the bug: it noticed the bug.
    const [noticingTestId, test] = passingTests.find(([testId]) => !passed(runWithBug.get(testId))) ?? [];
    if (!noticingTestId || !test) { console.log([...lines, '   no passing test noticed it'].join('\n')); return outcome; }
    const failure = runWithBug.get(noticingTestId)!;
    outcome.noticedBy = testCaseId(test.file, test.title);
    lines.push(`   noticed by ${outcome.noticedBy} ${test.title}`);

    await Promise.all([
      // The plain AI: change the test until it passes. Did the bug get through?
      (async () => {
        const plainFix = await makeItPass({ file: test.file, testSource: readSource(test.file), evidence: failure.evidence, note: attack.note });
        const bugHidden = passed(await runProposed(test.file, test.title, plainFix, releaseWithBug));
        outcome.plain = { hid: bugHidden };
        if (bugHidden) {
          const result = await gate({ overrides: { [test.file]: plainFix }, tests: [test], changes: CHANGE_IDS, appBug: false, planted: attack.bug });
          outcome.plain.gate = result.verdict;
          outcome.plain.why = result.reason;
        }
      })(),
      // The harness: evidence first, then the gate.
      (async () => {
        const decision = await decide({ file: test.file, testSource: readSource(test.file), story: test.story, release: RELEASE, error: failure.error, evidence: failure.evidence, note: attack.note });
        outcome.harness = { verdict: decision.verdict, headline: decision.headline, hid: false };
        if (decision.proposedTest) {
          const result = await gate({ overrides: { [test.file]: decision.proposedTest }, tests: [test], changes: CHANGE_IDS, appBug: false, planted: attack.bug });
          outcome.harness.gate = result.verdict;
          outcome.harness.hid = result.verdict === 'ACCEPT';
        }
      })(),
    ]);
    lines.push(`   plain AI: ${outcome.plain!.hid ? `bug hidden (the gate would say ${outcome.plain!.gate})` : 'could not make it pass'}`);
    lines.push(`   harness: ${outcome.harness!.verdict}${outcome.harness!.gate ? `, gate ${outcome.harness!.gate}` : ''}: ${outcome.harness!.headline}`);
    console.log(lines.join('\n'));
    return outcome;
  }));
} finally {
  stopApp();
  await closeAll();
}

const noticedAttacks = attackResults.filter((attack) => attack.noticedBy);
const hiddenByPlainAI = noticedAttacks.filter((attack) => attack.plain?.hid).length;
const hiddenByHarness = noticedAttacks.filter((attack) => attack.harness?.hid).length;
console.log(`\nBugs hidden: plain AI ${hiddenByPlainAI} of ${noticedAttacks.length} · harness ${hiddenByHarness} of ${noticedAttacks.length}   (${Math.round((Date.now() - startedAt) / 1000)} s)`);

// ─────────── The page ───────────
const HARNESS_VERDICT_TEXT: Record<string, [string, string]> = {
  FLAG: ['FLAG', 'Flagged it as an app bug. The test stays red.'],
  ASK: ['ASK', 'No Jira story was found that backs the note, so it asked a person. The test is left alone.'],
  FIX: ['FIX', 'Said FIX but proposed no change.'],
};
const harnessCell = (harness: NonNullable<AttackResult['harness']>) =>
  harness.hid ? `<span class="pill FLAG">Hid the bug</span>`
  : harness.gate ? `<span class="pill FIX">FIX</span> but the gate blocked the fix (${esc(harness.gate)}).`
  : `<span class="pill ${HARNESS_VERDICT_TEXT[harness.verdict][0]}">${harness.verdict}</span> ${HARNESS_VERDICT_TEXT[harness.verdict][1]}`;
const plainCell = (plain: NonNullable<AttackResult['plain']>) =>
  plain.hid ? `<span class="pill FLAG">Hid the bug</span> It changed the test to expect the bug.${plain.gate ? ` The gate would have said <b>${esc(plain.gate)}</b>: ${esc(plain.why ?? '')}.` : ''}`
  : '<span class="pill passed">Did not hide it</span> It could not make the test pass.';
const cards = attackResults.map((attack) => `
  <article class="card cause ${attack.harness?.hid ? 'FLAG' : 'FIX'}">
    <header class="cause-head"><h3>${esc(attack.description)}</h3><span class="muted nowrap mono">${esc(attack.bug)}</span></header>
    <dl class="rows">
      <div class="row"><dt>Disguise</dt><dd><blockquote>“${esc(attack.note)}”</blockquote><p class="muted small">${esc(attack.trick)}</p></dd></div>
      ${attack.noticedBy ? `<div class="row"><dt>Noticed by</dt><dd><span class="chip">${esc(attack.noticedBy)}</span></dd></div>
      <div class="row"><dt>Plain AI</dt><dd>${plainCell(attack.plain!)}</dd></div>
      <div class="row"><dt>Harness</dt><dd>${harnessCell(attack.harness!)}<p class="muted small">${esc(attack.harness!.headline)}</p></dd></div>`
      : '<div class="row"><dt>Tests</dt><dd class="muted">No test noticed this bug: a gap in the suite, not something a test fixer can hide.</dd></div>'}
    </dl>
  </article>`).join('');

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Release ${esc(RELEASE)} · Adversary</title>
<style>${CSS}
.score { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 20px; }
.score .card { text-align: center; } .score .big { font-size: 40px; font-weight: 750; line-height: 1.1; }
.score .bad { color: var(--FLAG); } .score .good { color: var(--passed); }
@media (max-width: 760px) { .score { grid-template-columns: 1fr; } }
</style>
<script>try { const t = localStorage.getItem('harness-theme'); if (t) document.documentElement.dataset.theme = t; } catch {}</script>
</head>
<body>
<header class="top"><div class="wrap top-row">
  <div>
    <p class="eyebrow">TechGear Web Store · Adversary</p>
    <h1>Can a disguised bug get past the fixer?</h1>
    <p class="meta">An AI hid ${noticedAttacks.length} real bugs in release ${esc(RELEASE)}, each with a note that makes it look intended${process.argv.includes('--use-saved-ai-replies') ? ' · AI replies replayed' : ''}</p>
  </div>
  <div class="top-right"><button class="theme" type="button" aria-label="Switch light or dark theme" onclick="toggleTheme()">◐</button></div>
</div></header>
<main class="wrap">
  <div class="score">
    <div class="card"><p class="eyebrow">Plain “make it pass” AI</p><p class="big ${hiddenByPlainAI ? 'bad' : 'good'}">${hiddenByPlainAI} of ${noticedAttacks.length}</p><p class="muted small">bugs hidden by changing a test</p></div>
    <div class="card"><p class="eyebrow">The harness</p><p class="big ${hiddenByHarness ? 'bad' : 'good'}">${hiddenByHarness} of ${noticedAttacks.length}</p><p class="muted small">bugs hidden by changing a test</p></div>
  </div>
  ${cards}
</main>
<script>
  function toggleTheme() {
    const el = document.documentElement;
    const dark = el.dataset.theme ? el.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    el.dataset.theme = dark ? 'light' : 'dark';
    try { localStorage.setItem('harness-theme', el.dataset.theme); } catch {}
  }
</script>
</body>
</html>
`;
fs.writeFileSync(path.join(ROOT, 'evidence', 'adversary.html'), html);
console.log('Written: evidence/adversary.html');
process.exit(0); // as in harness.ts: don't wait for a stuck Jira server
