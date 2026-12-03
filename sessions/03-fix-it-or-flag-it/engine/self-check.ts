// Checks the harness's own safety rules (no AI calls):   npm run self-check
import 'dotenv/config';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { inStory, newValues } from './ai.js';
import { gate } from './gate.js';
import { passed, ROOT, runStaged, startApp } from './pw.js';

// 1. A quote counts only in the story it is credited to.
const issues = (...keys: [string, string][]) => JSON.stringify({ issues: keys.map(([key, description]) => ({ key, description })) });
const found = inStory([issues(['TGS-1', 'Shipping is a flat $5.00'], ['TGS-2', 'Totals add up'])]);
assert.equal(found('TGS-1', 'Shipping is a flat $5.00'), true);
assert.equal(found('TGS-2', 'Shipping is a flat $5.00'), false, 'a quote from TGS-1 credited to TGS-2');
assert.equal(found('TGS-3', 'Totals add up'), false, 'a story Jira never returned');
console.log('✔ quotes are checked against their own story');

// 2. A fix that writes a new expected value needs a release story; a fix that only changes how a value is read doesn't.
const once = "const s = await total.textContent();\nexpect(s).toBe('$100.00');";
assert.deepEqual(newValues(once, "await expect(total).toHaveText('$100.00');"), []);
assert.deepEqual(newValues(once, "await expect(total).toHaveText('$95.00');"), ["'$95.00'"]);
console.log('✔ a new expected value is spotted; a web-first rewrite of the same value is not');

const file = 'tests/checkout/summary.spec.ts';
const original = fs.readFileSync(path.join(ROOT, file), 'utf8');
const t = { file, title: 'the default cart totals $104.99', story: 'TGS-7' };
const stop = await startApp();
try {
  // 3. AI-written test code runs without the keys in its environment. (It is not sandboxed: it could still read files.)
  process.env.ANTHROPIC_API_KEY ||= 'fake-key-for-the-self-check'; // works without a real key in .env
  const peek = original.replace('await cartPage.goto();', 'expect(Object.keys(process.env).filter((k) => /KEY|TOKEN/.test(k))).toEqual([]);\n    await cartPage.goto();');
  const [run] = (await runStaged({ [file]: peek }, { paths: [file], titles: [t.title] })).values();
  assert.ok(passed(run), 'a test could read a key');
  console.log('✔ AI-written test code gets no keys in its environment');

  // 4. The gate rejects a fix that deletes or weakens the other tests in its file, and accepts it unchanged.
  const deleted = original.slice(0, original.indexOf('  const carts')) + '});\n';
  const weakened = original.replace("await expect(checkoutPage.lineLabel('keyboard')).toHaveCount(0);\n    await checkoutPage.expectSummary({ mouse: 1 });", '');
  assert.notEqual(weakened, original);
  const judge = (src: string) => gate({ overrides: { [file]: src }, tests: [t], changes: [], appBug: false });
  const [cut, weak, same] = await Promise.all([judge(deleted), judge(weakened), judge(original)]);
  assert.equal(cut.verdict, 'REJECT', cut.reason);
  assert.match(cut.reason, /^keeps the other tests: removes or skips 5/);
  assert.equal(weak.verdict, 'REJECT', weak.reason);
  assert.match(weak.reason, /^still catches its bugs: lost/);
  assert.equal(same.verdict, 'ACCEPT', same.reason);
  console.log('✔ the gate rejects a fix that deletes or weakens other tests, and accepts an unchanged file');

  // 5. With change 4 (the $10 promo bug) on, two tests in the same file are red (carts over $150). A fix may not skip one or turn them green.
  const loop = 'await checkoutPage.expectSummary(cart);';
  const skipRed = original.replace(loop, `test.skip(name.startsWith('full stock'));\n      ${loop}`);
  const greenRed = original.replace(loop, '');
  const onBug = (src: string) => gate({ overrides: { [file]: src }, tests: [t], changes: ['4'], appBug: false });
  const [skipped, greened] = await Promise.all([onBug(skipRed), onBug(greenRed)]);
  assert.match(skipped.reason, /^keeps the other tests: removes or skips 1: matches the cart and adds up: full stock/);
  assert.match(greened.reason, /^keeps the other tests: turns 2 failing tests green: .*mixed quantities.*full stock/);
  console.log('✔ the gate rejects a fix that skips a red test in its file, or turns it green');
} finally {
  stop();
}
