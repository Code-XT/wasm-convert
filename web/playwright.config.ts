import { defineConfig, devices } from '@playwright/test';

// Runs against the production build: the service worker only exists there.
// E2E_PORT lets the tests run while `just preview` holds the default port.
const port = Number(process.env.E2E_PORT) || 4173;

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  fullyParallel: false,
  use: { baseURL: `http://localhost:${port}/`, ...devices['Desktop Chrome'] },
  webServer: {
    // Vite allows one preview per project; on another port, run alongside it.
    command: `npx vite preview --port ${port} --strictPort${port === 4173 ? '' : ' --bypass-lock'}`,
    url: `http://localhost:${port}/`,
    reuseExistingServer: false,
  },
});
