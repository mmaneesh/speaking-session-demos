// Writes the harness report: one self-contained HTML file (styles and script inside, works offline,
// light and dark). Tabs: Overview · All tests · Failed · Passed · Flaky. Failures are grouped by the cause
// the harness proved, each shown once in a short card; the AI's full reasoning is one click away.
import type { Verdict } from './ai.js';
import type { Check } from './gate.js';

type Outcome = 'passed' | 'flaky' | Verdict | 'unexplained';
type Lookup = { tool: string; args: unknown; found: string[] };
type Citation = { source: string; quote: string; verified: boolean };
type Decision = { verdict: Verdict; headline: string; reason: string; breaks?: string; lookups: Lookup[]; citations: Citation[] };
type Fix = { kind: 'shared' | 'test'; file: string; testIds: string[]; removed: string[]; added: string[]; gate: { verdict: string; checks: Check[]; before: string[]; after: string[] }; decision: Decision };

type ReportData = {
  release: string;
  generatedAt: Date;
  where: string;
  savedReplies: boolean;
  jiraBase: string;
  links: { label: string; url: string }[];
  storyTitles: Record<string, string>;
  tests: { id: string; title: string; story: string | null; outcome: Outcome; causes: string[] }[];
  changes: { id: string; what: string; expected: Verdict; decision?: Decision; investigatedOn?: string }[];
  fixes: Fix[];
};

export const esc = (text: string) => text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!); // HTML-escape
const capitalize = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const cleanQuote = (quote: string) => quote.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
const prose = (text: string) => esc(text).replace(/`([^`]+)`/g, '<code>$1</code>');

const LABEL: Record<Outcome, string> = { passed: 'Passed', flaky: 'Flaky', FLAG: 'FLAG', ASK: 'ASK', FIX: 'FIX', unexplained: 'Unexplained' };
const MEANING: Record<Outcome, string> = { passed: 'Passed', flaky: 'Passed on retry', FLAG: 'App bug', ASK: 'Needs a person', FIX: 'Fix proposed', unexplained: 'No single cause' };
const DECISION_TEXT: Record<'FLAG' | 'ASK' | 'FIX' | 'unexplained', string> = {
  FLAG: 'App bug. The tests stay red; changing them would hide the bug.',
  ASK: 'A person decides whether this is intended. The tests are left alone.',
  FIX: 'The test looks out of date. The AI proposed a fix and the gate judged it; your test files are not changed.',
  unexplained: 'No single change explains these failures.',
};

type ReportTest = ReportData['tests'][number];
/** Failing tests that share a cause: shown as one card. */
type CauseGroup = { key: string; outcome: Outcome; changes: string[]; tests: ReportTest[] };

export function renderReport(data: ReportData) {
  const changeById = (changeId: string) => data.changes.find((c) => c.id === changeId)!;
  const verdictOfChange = (changeId: string) => changeById(changeId).decision?.verdict;
  const storyLink = (key: string | null | undefined, withTitle = false) =>
    key ? `<a href="${esc(`${data.jiraBase}/browse/${key}`)}" target="_blank" rel="noopener">${esc(key)}</a>${withTitle && data.storyTitles[key] ? ` <span class="muted">${esc(data.storyTitles[key])}</span>` : ''}` : '<span class="muted">—</span>';
  const pill = (outcome: Outcome) => `<span class="pill ${outcome}">${LABEL[outcome]}</span>`;
  const countWith = (outcome: Outcome) => data.tests.filter((t) => t.outcome === outcome).length;
  const byTestCaseId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
  const totalTests = data.tests.length;

  // ── Group failing tests by the change(s) that decided their outcome ──
  // FLAG and ASK: one group per deciding change, so a test broken by two bugs appears under each.
  // FIX: one group per set of causes, since all of them must be fixed for the test to pass.
  const failingTests = data.tests.filter((t) => !['passed', 'flaky'].includes(t.outcome));
  const groupsByKey = new Map<string, CauseGroup>();
  for (const test of failingTests) {
    const flagOrAsk = test.outcome === 'FLAG' || test.outcome === 'ASK';
    const decidingChanges = flagOrAsk ? test.causes.filter((changeId) => verdictOfChange(changeId) === test.outcome) : test.causes;
    for (const changes of flagOrAsk ? decidingChanges.map((changeId) => [changeId]) : [decidingChanges]) {
      const key = `${test.outcome}-${changes.join('-') || 'none'}`;
      if (!groupsByKey.has(key)) groupsByKey.set(key, { key, outcome: test.outcome, changes, tests: [] });
      groupsByKey.get(key)!.tests.push(test);
    }
  }
  const OUTCOME_ORDER: Outcome[] = ['FLAG', 'ASK', 'FIX', 'unexplained'];
  const causeGroups = [...groupsByKey.values()].sort((a, b) => OUTCOME_ORDER.indexOf(a.outcome) - OUTCOME_ORDER.indexOf(b.outcome) || b.tests.length - a.tests.length);

  /** The fixes for a FIX group: a shared test-data fix and/or per-test fixes. The shared one leads. */
  const fixesFor = (group: CauseGroup) =>
    data.fixes.filter((fix) => fix.testIds.some((id) => group.tests.some((t) => t.id === id))).sort((a, b) => (a.kind === 'shared' ? -1 : 0) - (b.kind === 'shared' ? -1 : 0));
  /** The decision that explains a group: for FIX, the fix's own decision; otherwise the deciding change's. */
  const decisionFor = (group: CauseGroup) => (group.outcome === 'FIX' ? fixesFor(group)[0]?.decision : group.changes.map((c) => changeById(c).decision).find(Boolean));
  /** The Jira quote to show: for FLAG the broken story's, otherwise the first verified Jira quote. */
  const jiraQuoteFor = (group: CauseGroup, decision?: Decision) => {
    const jiraQuotes = decision?.citations.filter((c) => c.verified && c.source !== 'failure') ?? [];
    return jiraQuotes.find((c) => group.outcome !== 'FLAG' || c.source === decision!.breaks) ?? jiraQuotes[0];
  };
  const decidedChanges = data.changes.filter((c) => c.decision);
  const matchingExpected = decidedChanges.filter((c) => c.decision!.verdict === c.expected).length;

  // ── Donut chart ──
  const CHART_ORDER: Outcome[] = ['passed', 'flaky', 'FIX', 'ASK', 'FLAG', 'unexplained'];
  const RADIUS = 54, CIRCUMFERENCE = 2 * Math.PI * RADIUS;
  let arcStart = 0;
  const arcs = CHART_ORDER
    .filter((outcome) => countWith(outcome))
    .map((outcome) => {
      const length = (countWith(outcome) / totalTests) * CIRCUMFERENCE;
      const arc = `<circle class="arc ${outcome}" r="${RADIUS}" cx="70" cy="70" stroke-dasharray="${length.toFixed(2)} ${(CIRCUMFERENCE - length).toFixed(2)}" stroke-dashoffset="${(-arcStart).toFixed(2)}"><title>${LABEL[outcome]}: ${countWith(outcome)}</title></circle>`;
      arcStart += length;
      return arc;
    })
    .join('');
  const donut = `<svg class="donut" viewBox="0 0 140 140" role="img" aria-label="${failingTests.length} of ${totalTests} tests failed">
      <circle class="track" r="${RADIUS}" cx="70" cy="70"></circle><g transform="rotate(-90 70 70)">${arcs}</g>
      <text x="70" y="66" class="big">${failingTests.length}</text><text x="70" y="86" class="sub">of ${totalTests} failed</text></svg>`;
  const legend = CHART_ORDER
    .filter((outcome) => outcome !== 'unexplained' || countWith(outcome))
    .map((outcome) => `<li><i class="sw ${outcome}"></i>${outcome === 'passed' || outcome === 'flaky' ? LABEL[outcome] : `${LABEL[outcome]} · ${MEANING[outcome].toLowerCase()}`}<b>${countWith(outcome)}</b></li>`)
    .join('');

  // ── Overview: one line per cause ──
  const causeRows = causeGroups
    .map((group) => {
      const decision = decisionFor(group);
      const quote = jiraQuoteFor(group, decision);
      // Plain text here: the whole row is already a link, and links can't nest.
      const storyRef = group.outcome === 'ASK' ? '<span class="muted">No supporting story found</span>' : quote ? `<span class="ref">${esc(quote.source)}</span>` : '';
      return `<a class="cause-row" href="#failed" data-goto="${group.key}">
        <span class="bar ${group.outcome}"></span>
        <span class="cr-main">${pill(group.outcome)}<span class="cr-title">${esc(capitalize(decision?.headline ?? 'Unexplained failures'))}</span></span>
        <span class="cr-meta">${storyRef}<span class="cr-count">${plural(group.tests.length, 'test')}</span></span></a>`;
    })
    .join('');
  const testInTwoGroups = failingTests.some((test) => causeGroups.filter((g) => g.tests.includes(test)).length > 1);

  const overview = `
    <section class="panel" id="panel-overview">
      <div class="ov-grid">
        <div class="card ov-chart">${donut}<ul class="legend">${legend}</ul></div>
        <div class="card">
          <h2>Why tests failed</h2>
          <p class="muted small">The harness traced ${plural(failingTests.length, 'failure')} to ${plural(causeGroups.length, 'cause')}. Each was checked against Jira.${testInTwoGroups ? ' A test broken by two bugs appears under both.' : ''}</p>
          <div class="cause-list">${causeRows || '<p class="muted">Nothing failed.</p>'}</div>
        </div>
      </div>
      <div class="key">
        <span>${pill('FIX')} The test is out of date: a fix is proposed and gated</span>
        <span>${pill('ASK')} No supporting Jira story found: a person decides</span>
        <span>${pill('FLAG')} The app breaks a Jira rule: test stays red</span>
      </div>
      ${decidedChanges.length ? `<p class="muted small center">AI verdicts matched the scenario's expected answers on ${matchingExpected} of ${decidedChanges.length} changes · every quote checked word for word against Jira</p>` : ''}
    </section>`;

  // ── Failed: one short card per cause ──
  const fixBlock = (fix: Fix) => {
    const checksPassed = fix.gate.checks.filter((c) => c.pass).length;
    const whatChanged = fix.kind === 'shared'
      ? `<p class="fix-what"><code>${esc(fix.file)}</code> · shared test data · one change fixes ${plural(fix.testIds.length, 'test')}</p>`
      : `<p class="fix-what"><code>${esc(fix.file.replace(/^tests\//, ''))}</code> · ${esc(fix.testIds.join(', '))}</p>`;
    const accepted = fix.gate.verdict === 'ACCEPT';
    return `${whatChanged}
            <pre class="diff">${fix.removed.map((line) => `<span class="del">− ${esc(line)}</span>`).join('\n')}\n${fix.added.map((line) => `<span class="add">+ ${esc(line)}</span>`).join('\n')}</pre>
            <details class="gate"><summary><span class="pill ${accepted ? 'passed' : 'FLAG'}">${accepted ? 'Gate passed' : esc(fix.gate.verdict)}</span> ${checksPassed} of ${fix.gate.checks.length} checks</summary>
              <ul>${fix.gate.checks.map((c) => `<li class="${c.pass ? 'ok' : 'no'}">${c.pass ? '✓' : '✗'} ${esc(capitalize(c.check))} <span class="muted">${esc(c.detail)}</span></li>`).join('')}</ul></details>`;
  };
  const cards = causeGroups
    .map((group) => {
      const decision = decisionFor(group);
      const quote = jiraQuoteFor(group, decision);
      const fixes = group.outcome === 'FIX' ? fixesFor(group) : [];
      const otherCauses = [...new Set(group.tests.flatMap((t) => t.causes).filter((c) => !group.changes.includes(c)))];
      const investigatedOn = group.outcome !== 'FIX' ? group.changes.map((c) => changeById(c).investigatedOn).find(Boolean) : undefined;
      const jiraRow =
        group.outcome === 'ASK'
          ? '<span class="muted">No supporting story was found.</span>'
          : quote ? `${storyLink(quote.source, true)}<blockquote>“${esc(cleanQuote(quote.quote))}” <span class="ok" title="Found word for word in what Jira returned">✓</span></blockquote>` : '<span class="muted">—</span>';
      const jiraLookups = (decision?.lookups ?? [])
        .map((lookup) => {
          const args = lookup.args as { jql?: string; issue_key?: string };
          return lookup.tool === 'jira_get_issue' ? `read ${esc(args.issue_key ?? '?')}` : `<span title="${esc(args.jql ?? '')}">searched → ${esc(lookup.found.slice(0, 4).join(', ') || 'nothing')}</span>`;
        })
        .join(' · ');
      const allQuotes = (decision?.citations ?? [])
        .map((c) => `<li>“${esc(cleanQuote(c.quote))}” <span class="muted">— ${c.source === 'failure' ? 'the test failure' : esc(c.source)}</span> <span class="${c.verified ? 'ok' : 'no'}">${c.verified ? '✓' : '✗'}</span></li>`)
        .join('');
      const fixRow = fixes.length ? `<div class="row"><dt>${fixes.length > 1 ? 'The fixes' : 'The fix'}</dt><dd>${fixes.map(fixBlock).join('<div class="fix-sep"></div>')}</dd></div>` : '';
      const alsoBrokenBy = (test: ReportTest) => causeGroups.filter((g) => g !== group && g.tests.includes(test)).map((g) => capitalize(decisionFor(g)?.headline ?? ''));
      const testChips = [...group.tests].sort(byTestCaseId).map((test) => {
        const others = alsoBrokenBy(test);
        return `<span class="chip${others.length ? ' two' : ''}" title="${esc(capitalize(test.title) + (others.length ? ` · also broken by: ${others.join('; ')}` : ''))}">${esc(test.id)}${others.length ? ' +1' : ''}</span>`;
      }).join('');
      const decisionText = group.outcome === 'FIX' && !fixes.length ? 'The test looks out of date, but no working fix was found. A person should look.' : DECISION_TEXT[group.outcome as keyof typeof DECISION_TEXT];
      return `
      <article class="card cause ${group.outcome}" id="${group.key}">
        <header class="cause-head">
          ${pill(group.outcome)}
          <h3>${esc(capitalize(decision?.headline ?? 'Unexplained failures'))}</h3>
          <span class="muted nowrap">${plural(group.tests.length, 'test')}</span>
        </header>
        <dl class="rows">
          <div class="row"><dt>Jira</dt><dd>${jiraRow}</dd></div>
          <div class="row"><dt>Decision</dt><dd>${decisionText}</dd></div>
          ${fixRow}
          <div class="row"><dt>Tests</dt><dd><div class="chips">${testChips}</div>${otherCauses.length ? `<p class="muted small">Also touched by ${otherCauses.map((c) => `change ${esc(c)}${verdictOfChange(c) ? ` (${verdictOfChange(c)})` : ''}`).join(', ')}.</p>` : ''}</dd></div>
        </dl>
        ${decision ? `<details class="more"><summary>How the harness decided</summary>
          <p class="muted small">${investigatedOn ? `Investigated on ${esc(investigatedOn)}. ` : ''}Looked up in Jira via MCP: ${jiraLookups || 'nothing'}</p>
          <p>${prose(decision.reason)}</p>
          <ul class="quotes">${allQuotes}</ul>
        </details>` : ''}
      </article>`;
    })
    .join('');
  const failedPanel = `<section class="panel" id="panel-failed" hidden>${cards || '<p class="empty">Nothing failed.</p>'}</section>`;

  // ── Tables: all / passed / flaky ──
  const groupOfTest = (test: ReportTest) => causeGroups.find((g) => g.tests.includes(test));
  const table = (rows: ReportTest[], whenEmpty: string) =>
    rows.length
      ? `<div class="card table-card"><table><thead><tr><th>Result</th><th>Test case</th><th>Test</th><th>Jira story</th></tr></thead><tbody>${[...rows]
          .sort(byTestCaseId)
          .map((test) => {
            const group = groupOfTest(test);
            const note = group ? `<a class="muted small" href="#failed" data-goto="${group.key}">${esc(capitalize(decisionFor(group)?.headline ?? ''))}</a>` : test.outcome === 'flaky' ? '<span class="muted small">Failed once, passed on the retry</span>' : '';
            return `<tr><td>${pill(test.outcome)}</td><td class="mono">${esc(test.id)}</td><td>${esc(capitalize(test.title))}${note ? `<br>${note}` : ''}</td><td>${storyLink(test.story)}</td></tr>`;
          })
          .join('')}</tbody></table></div>`
      : `<p class="empty">${whenEmpty}</p>`;
  const tablePanel = (id: string, rows: ReportTest[], whenEmpty: string) => `<section class="panel" id="panel-${id}" hidden>${table(rows, whenEmpty)}</section>`;

  const tabs = [
    ['overview', 'Overview', ''],
    ['all', 'All tests', String(totalTests)],
    ['failed', 'Failed', String(failingTests.length)],
    ['passed', 'Passed', String(countWith('passed'))],
    ['flaky', 'Flaky', String(countWith('flaky'))],
  ]
    .map(([id, label, count]) => `<button type="button" class="tab" data-tab="${id}">${label}${count ? ` <span class="n">${count}</span>` : ''}</button>`)
    .join('');

  const links = data.links.map((link) => `<a class="link" href="${esc(link.url)}" target="_blank" rel="noopener">${esc(link.label)} ↗</a>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Release ${esc(data.release)} · Harness report</title>
<style>${CSS}</style>
<script>try { const t = localStorage.getItem('harness-theme'); if (t) document.documentElement.dataset.theme = t; } catch {}</script>
</head>
<body>
<header class="top">
  <div class="wrap top-row">
    <div>
      <p class="eyebrow">TechGear Web Store · Harness report</p>
      <h1>Release ${esc(data.release)}</h1>
      <p class="meta">${esc(data.generatedAt.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }))} · ${esc(data.where)}${data.savedReplies ? ' · AI replies replayed' : ''}</p>
    </div>
    <div class="top-right">
      <div class="links">${links}</div>
      <button class="theme" type="button" aria-label="Switch light or dark theme" onclick="toggleTheme()">◐</button>
    </div>
  </div>
  <nav class="wrap tabs" aria-label="Report sections">${tabs}</nav>
</header>
<main class="wrap">
${overview}
${tablePanel('all', data.tests, 'No tests.')}
${failedPanel}
${tablePanel('passed', data.tests.filter((t) => t.outcome === 'passed'), 'No tests passed.')}
${tablePanel('flaky', data.tests.filter((t) => t.outcome === 'flaky'), 'No flaky tests: every failure failed again on its retry.')}
</main>
<script>
  function toggleTheme() {
    const el = document.documentElement;
    const dark = el.dataset.theme ? el.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    el.dataset.theme = dark ? 'light' : 'dark';
    try { localStorage.setItem('harness-theme', el.dataset.theme); } catch {}
  }
  function show(tab, focus) {
    document.querySelectorAll('.panel').forEach((p) => (p.hidden = p.id !== 'panel-' + tab));
    document.querySelectorAll('.tab').forEach((b) => b.setAttribute('aria-current', b.dataset.tab === tab ? 'page' : 'false'));
    if (focus) { const el = document.getElementById(focus); if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1200); } }
    else window.scrollTo(0, 0);
  }
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => { history.replaceState(null, '', '#' + b.dataset.tab); show(b.dataset.tab); }));
  document.querySelectorAll('[data-goto]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); history.replaceState(null, '', '#failed'); show('failed', a.dataset.goto); }));
  show((location.hash.slice(1) || 'overview').replace(/[^a-z]/g, '') || 'overview');
</script>
</body>
</html>
`;
}

export const CSS = `
:root {
  --bg: #f6f7f9; --surface: #ffffff; --line: #e6e8ec; --text: #0f172a; --muted: #64748b; --soft: #f1f3f6; --link: #2563eb;
  --passed: #16a34a; --passed-soft: #ecfdf3; --flaky: #d97706; --flaky-soft: #fff7e6;
  --FLAG: #dc2626; --FLAG-soft: #fdecec; --ASK: #7c3aed; --ASK-soft: #f3edff; --FIX: #2563eb; --FIX-soft: #eaf1ff;
  --unexplained: #64748b; --unexplained-soft: #eef1f5;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
  --bg: #0d1117; --surface: #151b23; --line: #262f3b; --text: #e6edf3; --muted: #8b98a8; --soft: #1b2330; --link: #79a7ff;
  --passed: #3fb950; --passed-soft: #12281a; --flaky: #f0b429; --flaky-soft: #2d2410;
  --FLAG: #f87171; --FLAG-soft: #2e1618; --ASK: #b392f8; --ASK-soft: #241c3a; --FIX: #6ea8fe; --FIX-soft: #13233b;
  --unexplained: #94a3b8; --unexplained-soft: #1e2632; color-scheme: dark;
} }
:root[data-theme="dark"] {
  --bg: #0d1117; --surface: #151b23; --line: #262f3b; --text: #e6edf3; --muted: #8b98a8; --soft: #1b2330; --link: #79a7ff;
  --passed: #3fb950; --passed-soft: #12281a; --flaky: #f0b429; --flaky-soft: #2d2410;
  --FLAG: #f87171; --FLAG-soft: #2e1618; --ASK: #b392f8; --ASK-soft: #241c3a; --FIX: #6ea8fe; --FIX-soft: #13233b;
  --unexplained: #94a3b8; --unexplained-soft: #1e2632; color-scheme: dark;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.55 ui-sans-serif, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; }
a { color: var(--link); text-decoration: none; } a:hover { text-decoration: underline; }
code, pre, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.85em; }
code { background: var(--soft); padding: 0.1em 0.35em; border-radius: 4px; }
h1, h2, h3 { margin: 0; line-height: 1.25; }
.wrap { max-width: 1040px; margin: 0 auto; padding: 0 24px; }
.muted { color: var(--muted); } .small { font-size: 13px; } .nowrap { white-space: nowrap; } .center { text-align: center; }

.top { background: var(--surface); border-bottom: 1px solid var(--line); position: sticky; top: 0; z-index: 5; }
.top-row { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; padding-top: 22px; padding-bottom: 14px; }
.eyebrow { margin: 0 0 4px; font-size: 12px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); }
h1 { font-size: 26px; font-weight: 700; letter-spacing: -0.01em; }
.meta { margin: 4px 0 0; color: var(--muted); font-size: 13.5px; }
.top-right { display: flex; align-items: center; gap: 14px; }
.links { display: flex; flex-wrap: wrap; gap: 6px 14px; justify-content: flex-end; font-size: 13.5px; }
.theme { border: 1px solid var(--line); background: var(--surface); color: var(--text); width: 34px; height: 34px; border-radius: 9px; font-size: 16px; cursor: pointer; flex: none; }
.tabs { display: flex; gap: 4px; overflow-x: auto; }
.tab { border: 0; background: none; color: var(--muted); font: inherit; font-size: 14px; font-weight: 550; padding: 10px 12px; border-bottom: 2px solid transparent; cursor: pointer; white-space: nowrap; }
.tab[aria-current="page"] { color: var(--text); border-bottom-color: var(--text); }
.tab .n { font-size: 12px; background: var(--soft); color: var(--muted); border-radius: 999px; padding: 1px 7px; margin-left: 4px; }

main.wrap { padding-top: 24px; padding-bottom: 56px; }
.card { background: var(--surface); border: 1px solid var(--line); border-radius: 14px; padding: 20px 22px; }
h2 { font-size: 16px; font-weight: 650; margin-bottom: 2px; }
.empty { text-align: center; color: var(--muted); padding: 48px 0; }

.pill { display: inline-block; font-size: 11.5px; font-weight: 700; letter-spacing: 0.03em; padding: 2px 9px; border-radius: 999px; white-space: nowrap; }
.pill.passed { color: var(--passed); background: var(--passed-soft); } .pill.flaky { color: var(--flaky); background: var(--flaky-soft); }
.pill.FLAG { color: var(--FLAG); background: var(--FLAG-soft); } .pill.ASK { color: var(--ASK); background: var(--ASK-soft); }
.pill.FIX { color: var(--FIX); background: var(--FIX-soft); } .pill.unexplained { color: var(--unexplained); background: var(--unexplained-soft); }

.ov-grid { display: grid; grid-template-columns: 300px 1fr; gap: 16px; }
.ov-chart { display: flex; flex-direction: column; align-items: center; gap: 16px; }
.donut { width: 168px; height: 168px; }
.donut circle { fill: none; stroke-width: 16; }
.donut .track { stroke: var(--soft); }
.arc.passed { stroke: var(--passed); } .arc.flaky { stroke: var(--flaky); } .arc.FLAG { stroke: var(--FLAG); }
.arc.ASK { stroke: var(--ASK); } .arc.FIX { stroke: var(--FIX); } .arc.unexplained { stroke: var(--unexplained); }
.donut text { text-anchor: middle; fill: var(--text); } .donut .big { font-size: 28px; font-weight: 700; } .donut .sub { font-size: 11px; fill: var(--muted); }
.legend { list-style: none; margin: 0; padding: 0; width: 100%; font-size: 13.5px; }
.legend li { display: flex; align-items: center; gap: 8px; padding: 4px 0; }
.legend b { margin-left: auto; font-weight: 650; }
.sw { width: 10px; height: 10px; border-radius: 3px; flex: none; }
.sw.passed { background: var(--passed); } .sw.flaky { background: var(--flaky); } .sw.FLAG { background: var(--FLAG); }
.sw.ASK { background: var(--ASK); } .sw.FIX { background: var(--FIX); } .sw.unexplained { background: var(--unexplained); }

.cause-list { margin-top: 14px; display: flex; flex-direction: column; gap: 8px; }
.cause-row { display: grid; grid-template-columns: 4px 1fr auto; gap: 14px; align-items: center; padding: 12px 14px 12px 0; border: 1px solid var(--line); border-radius: 10px; color: var(--text); overflow: hidden; }
.cause-row:hover { text-decoration: none; background: var(--soft); }
.bar { align-self: stretch; } .bar.FLAG { background: var(--FLAG); } .bar.ASK { background: var(--ASK); } .bar.FIX { background: var(--FIX); } .bar.unexplained { background: var(--unexplained); }
.cr-main { display: flex; align-items: center; gap: 10px; min-width: 0; }
.cr-title { font-weight: 550; }
.cr-meta { display: flex; flex-direction: column; align-items: flex-end; font-size: 13px; gap: 2px; }
.cr-count { color: var(--muted); }
.ref { font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; color: var(--link); }
.key { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px 22px; margin: 22px 0 8px; font-size: 13px; color: var(--muted); }
.key .pill { margin-right: 4px; }

.cause { margin-bottom: 16px; border-left: 4px solid var(--line); scroll-margin-top: 150px; transition: box-shadow 0.3s; }
.cause.FLAG { border-left-color: var(--FLAG); } .cause.ASK { border-left-color: var(--ASK); } .cause.FIX { border-left-color: var(--FIX); }
.cause.flash { box-shadow: 0 0 0 3px var(--soft); }
.cause-head { display: flex; align-items: center; gap: 12px; }
.cause-head h3 { flex: 1; font-size: 17px; font-weight: 650; }
.rows { margin: 16px 0 0; }
.row { display: grid; grid-template-columns: 90px 1fr; gap: 16px; padding: 10px 0; border-top: 1px solid var(--line); }
dt { font-size: 12px; font-weight: 650; letter-spacing: 0.05em; text-transform: uppercase; color: var(--muted); padding-top: 2px; }
dd { margin: 0; }
blockquote { margin: 6px 0 0; padding-left: 12px; border-left: 3px solid var(--line); font-size: 14.5px; }
.ok { color: var(--passed); font-weight: 700; } .no { color: var(--FLAG); font-weight: 700; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip { font-family: ui-monospace, Menlo, monospace; font-size: 12px; padding: 2px 8px; border-radius: 6px; background: var(--soft); color: var(--text); cursor: default; }
.chips + p { margin: 8px 0 0; }
.chip.two { outline: 1px dashed var(--muted); }
.fix-what { margin: 0 0 6px; font-size: 13.5px; }
.fix-sep { height: 14px; }
.diff { margin: 0 0 10px; padding: 10px 12px; background: var(--soft); border-radius: 8px; overflow-x: auto; line-height: 1.7; }
.del { color: var(--FLAG); } .add { color: var(--passed); }
details summary { cursor: pointer; font-size: 13.5px; color: var(--link); }
.gate summary { color: var(--text); } .gate ul { list-style: none; padding: 0; margin: 8px 0 0; font-size: 13.5px; }
.more { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
.more > p { margin: 10px 0 0; max-width: 72ch; font-size: 14px; }
.quotes { margin: 10px 0 0; padding-left: 18px; font-size: 13.5px; } .quotes li { margin: 4px 0; }

.table-card { padding: 0; overflow: hidden; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th { text-align: left; font-size: 12px; font-weight: 650; letter-spacing: 0.05em; text-transform: uppercase; color: var(--muted); padding: 12px 16px; border-bottom: 1px solid var(--line); background: var(--soft); }
td { padding: 11px 16px; border-bottom: 1px solid var(--line); vertical-align: top; }
tr:last-child td { border-bottom: 0; }
td.mono { color: var(--muted); white-space: nowrap; }

@media (max-width: 760px) {
  .wrap { padding: 0 16px; }
  .top { position: static; }
  .top-row { flex-direction: column; align-items: flex-start; }
  .top-right { width: 100%; justify-content: space-between; }
  .links { justify-content: flex-start; }
  .ov-grid { grid-template-columns: 1fr; }
  .cause-row { grid-template-columns: 4px 1fr; }
  .cr-meta { grid-column: 2; flex-direction: row; gap: 10px; align-items: center; }
  .cr-main { flex-wrap: wrap; }
  .row { grid-template-columns: 1fr; gap: 4px; }
  th:nth-child(4), td:nth-child(4) { display: none; }
  td, th { padding: 10px 12px; }
}
`;
