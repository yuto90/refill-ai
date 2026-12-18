import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8080';
const DEFAULT_ARTIFACT_DIR = 'e2e-artifacts/lp';

function normalizeBaseUrl(rawValue) {
  const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
  const candidate = trimmed.length > 0 ? trimmed.replace(/\/+$/, '') : DEFAULT_BASE_URL;

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid E2E_BASE_URL: "${rawValue}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`E2E_BASE_URL must use http:// or https://, received "${rawValue}"`);
  }

  return candidate;
}

function resolveArtifactDir(rawValue) {
  const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
  return trimmed.length > 0 ? trimmed : DEFAULT_ARTIFACT_DIR;
}

const baseURL = normalizeBaseUrl(process.env.E2E_BASE_URL);
const customArtifactDir = process.env.E2E_ARTIFACT_DIR?.trim();
const artifactDir = resolveArtifactDir(customArtifactDir);
const outputDir = customArtifactDir
  ? path.join(artifactDir, 'test-results')
  : 'test-results';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  outputDir,
  reporter: [['list']],
  metadata: {
    baseURL,
    artifactDir,
  },
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 10_000,
    navigationTimeout: 20_000,
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
      },
    },
  ],
});
