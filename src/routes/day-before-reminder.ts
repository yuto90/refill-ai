import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getRuntimeFirestoreAdapter } from '../data/firestore-adapter.js';
import { isScheduleDate, type DayBeforeReminderRepository } from '../data/types.js';
import {
  createDayBeforeReminderService,
  type DayBeforeReminderServiceOptions,
} from '../services/day-before-reminder.js';
import { pushMessage } from '../services/line-messaging.js';

export interface DayBeforeReminderHandlerOptions
  extends Partial<Omit<DayBeforeReminderServiceOptions, 'getStore'>> {
  getStore?: () => DayBeforeReminderRepository;
}

export function createDayBeforeReminderHandler({
  getStore = getRuntimeFirestoreAdapter,
  push = pushMessage,
  now = () => new Date(),
  leaseMs,
  logInfo = console.log,
  logError = console.error,
}: DayBeforeReminderHandlerOptions = {}) {
  const service = createDayBeforeReminderService({
    getStore,
    push,
    now,
    leaseMs,
    logInfo,
    logError,
  });
  const app = new Hono();

  // Cloud Run checks the OIDC token and invoker IAM before reaching this private worker.
  app.post('/internal/reminders/day-before', bodyLimit({ maxSize: 1024 }), async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');

    const rawBody = await c.req.text();
    let targetDate: string | undefined;

    if (rawBody.trim() !== '') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return c.json({ error: 'invalid_json' }, 400);
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ error: 'invalid_request' }, 400);
      }
      const rawTargetDate = (parsed as Record<string, unknown>).targetDate;
      if (rawTargetDate !== undefined) {
        if (!isScheduleDate(rawTargetDate)) {
          return c.json({ error: 'invalid_target_date' }, 400);
        }
        targetDate = rawTargetDate;
      }
    }

    try {
      const summary = await service.run({ targetDate });
      return c.json(summary, 200);
    } catch (error) {
      logError(JSON.stringify({
        event: 'day_before_reminder_failed',
        kind: error instanceof Error ? error.name || 'Error' : 'unknown',
      }));
      return c.json({ error: 'internal_error' }, 500);
    }
  });

  return app;
}
