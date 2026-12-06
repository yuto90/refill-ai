import { Hono } from 'hono';
import { assertTenantId, isScheduleDocumentId } from '../data/types.js';
import { refillTaskId, type RefillTask } from '../refill-task.js';

function readId(header: string | undefined) {
  if (!header) return undefined;
  const id = decodeURIComponent(header);
  return isScheduleDocumentId(id) ? id : undefined;
}

export function createRefillNotifyHandler(
  queue: string | undefined, notify: (task: RefillTask) => Promise<'busy' | void>,
) {
  if (!queue) throw new Error('LINE_TASK_QUEUE is required on the refill worker');
  const app = new Hono();
  app.post('/internal/refill-notify', async (c) => {
    let input: RefillTask;
    try {
      const tenantId = c.req.header('X-Refill-Tenant');
      assertTenantId(tenantId);
      const slotId = readId(c.req.header('X-Refill-Slot-Id'));
      const reservationId = readId(c.req.header('X-Refill-Reservation-Id'));
      if (!slotId || !reservationId) return c.body(null, 400);
      input = { tenantId, slotId, reservationId };
    } catch {
      return c.body(null, 400);
    }
    if (c.req.header('X-CloudTasks-QueueName') !== queue ||
      c.req.header('X-CloudTasks-TaskName') !== refillTaskId(input)) return c.body(null, 400);
    try {
      return c.body(null, await notify(input) === 'busy' ? 503 : 204);
    } catch {
      console.error('Refill notification task could not be processed');
      return c.body(null, 503);
    }
  });
  return app;
}
