import { defineConfig, devices } from '@playwright/test';

// CHANGES=1,4 (release changes) and FAULT=<id>,<id> (planted bugs) switch the app for a whole run.
// The app reads them from cookies, so the tests themselves never change.
const switches = Object.entries({ changes: process.env.CHANGES, fault: process.env.FAULT })
  .filter((e): e is [string, string] => !!e[1])
  .map(([name, value]) => ({ name, value, domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' as const }));

const project = { fullyParallel: true, timeout: 15_000, expect: { timeout: 5000 }, use: { ...devices['Desktop Chrome'] } };

export default defineConfig({
  // Also set here, not only per project: a BrowserStack cloud run replaces the projects with its own.
  fullyParallel: true, timeout: 15_000, expect: { timeout: 5000 },
  outputDir: './test-results',
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { baseURL: 'http://localhost:3456', screenshot: 'only-on-failure', storageState: { cookies: switches, origins: [] } },
  projects: [
    { name: 'app', testDir: './tests', ...project },
    // AI-proposed versions of a test, written by the gate to a folder of their own (GATE_DIR) while it checks them.
    // Each run scans only its own folder, so runs side by side can't trip over one another's.
    { name: 'gate', testDir: process.env.GATE_DIR ?? './gate-runs.nosync', ...project },
  ],
  webServer: { command: 'npx tsx shop-app/server.ts', url: 'http://localhost:3456/cart', reuseExistingServer: true, timeout: 15_000 },
});
