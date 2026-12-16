import { Hono } from 'hono';
import { isYearMonth } from '../data/types.js';
import type { MonthlyReportRunOptions, MonthlyReportRunSummary } from '../services/monthly-report.js';

export const DEFAULT_STAGING_SCHEDULER_JOB_NAME = 'refill-staging-monthly-report';
export const DEFAULT_PROD_SCHEDULER_JOB_NAME = 'refill-prod-monthly-report';

const SHORT_JOB_NAME_PATTERN = /^[A-Za-z0-9_-]{1,500}(?![\s\S])/;
const FULL_JOB_NAME_PATTERN =
  /^projects\/([a-z][a-z0-9-]{4,29})\/locations\/([a-z0-9-]+)\/jobs\/([A-Za-z0-9_-]{1,500})(?![\s\S])/;

export function resolveMonthlyReportSchedulerJobName(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.MONTHLY_REPORT_SCHEDULER_JOB_NAME?.trim();
  if (configured) return configured;
  return env.APP_ENV === 'prod'
    ? DEFAULT_PROD_SCHEDULER_JOB_NAME
    : DEFAULT_STAGING_SCHEDULER_JOB_NAME;
}

export function isValidSchedulerJobNameHeader(
  header: string | undefined,
  expectedJobName: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (typeof header !== 'string' || header.length === 0) return false;
  if (typeof expectedJobName !== 'string' || expectedJobName.length === 0) return false;
  if (/[\s\u0000-\u001f]/.test(header) || /[\s\u0000-\u001f]/.test(expectedJobName)) {
    return false;
  }

  if (expectedJobName.includes('/')) {
    return header === expectedJobName;
  }

  if (!SHORT_JOB_NAME_PATTERN.test(expectedJobName)) {
    return false;
  }

  if (header === expectedJobName) {
    return true;
  }

  const match = FULL_JOB_NAME_PATTERN.exec(header);
  if (!match) return false;

  const [, projectId, location, jobId] = match;
  if (jobId !== expectedJobName) return false;

  const expectedProject = env.GOOGLE_CLOUD_PROJECT?.trim();
  if (expectedProject && projectId !== expectedProject) return false;

  const expectedLocation = (env.TASKS_REGION ?? env.GCP_REGION)?.trim();
  if (expectedLocation && location !== expectedLocation) return false;

  return true;
}

function parseQueryBoolean(raw: string | undefined): boolean | 'invalid' | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return 'invalid';
}

export interface MonthlyReportWorkerHandlerOptions {
  expectedJobName?: string;
  runMonthlyReport: (options?: MonthlyReportRunOptions) => Promise<MonthlyReportRunSummary>;
  env?: NodeJS.ProcessEnv;
  logError?: (message: string) => void;
}

export function createMonthlyReportWorkerHandler({
  expectedJobName,
  runMonthlyReport,
  env = process.env,
  logError = console.error,
}: MonthlyReportWorkerHandlerOptions) {
  const jobName = (expectedJobName ?? resolveMonthlyReportSchedulerJobName(env)).trim();
  if (!jobName) {
    throw new Error('Monthly report scheduler job name is required');
  }

  const app = new Hono();

  app.post('/internal/monthly-report', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');

    const headerJobName = c.req.header('X-CloudScheduler-JobName');
    if (!isValidSchedulerJobNameHeader(headerJobName, jobName, env)) {
      return c.json({ error: 'invalid_scheduler_header' }, 400);
    }

    let bodyObject: Record<string, unknown> = {};
    const rawBody = await c.req.text();
    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return c.json({ error: 'invalid_json' }, 400);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ error: 'invalid_json' }, 400);
      }
      bodyObject = parsed as Record<string, unknown>;
    }

    let month: string | undefined;
    if (bodyObject.month !== undefined && bodyObject.month !== null && bodyObject.month !== '') {
      if (!isYearMonth(bodyObject.month)) {
        return c.json({ error: 'invalid_month' }, 400);
      }
      month = bodyObject.month;
    } else {
      const queryMonth = c.req.query('month');
      if (queryMonth !== undefined && queryMonth !== '') {
        if (!isYearMonth(queryMonth)) {
          return c.json({ error: 'invalid_month' }, 400);
        }
        month = queryMonth;
      }
    }

    let dryRun = false;
    if (bodyObject.dryRun !== undefined) {
      if (typeof bodyObject.dryRun !== 'boolean') {
        return c.json({ error: 'invalid_dry_run' }, 400);
      }
      dryRun = bodyObject.dryRun;
    } else {
      const queryDryRun = parseQueryBoolean(c.req.query('dryRun'));
      if (queryDryRun === 'invalid') {
        return c.json({ error: 'invalid_dry_run' }, 400);
      }
      if (queryDryRun !== undefined) {
        dryRun = queryDryRun;
      }
    }

    try {
      const summary = await runMonthlyReport({
        ...(month !== undefined && { month }),
        dryRun,
      });
      const hasRetryableFailure = !dryRun && (summary.failedDeliveries > 0 || summary.errorTenants > 0);
      return c.json(summary, hasRetryableFailure ? 503 : 200);
    } catch (error) {
      const kind = error instanceof Error ? error.name || 'Error' : 'unknown';
      logError(JSON.stringify({
        event: 'monthly_report_worker_failed',
        kind,
      }));
      return c.json({ error: 'monthly_report_failed' }, 503);
    }
  });

  return app;
}
