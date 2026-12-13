// Cloud Build's Node launcher supplies the runtime for both services.
import { serve } from '@hono/node-server';

const port = Number(process.env.PORT ?? 8080);
const role = process.env.REFILL_SERVICE_ROLE;

if (role === 'line-receipt-worker' || role === 'refill-worker') {
  const { createLineWorker } = await import('./routes/line-worker.js');
  const app = createLineWorker();
  serve({ fetch: app.fetch, hostname: '0.0.0.0', port });
} else {
  const { createPublicApp } = await import('./index.js');
  const app = createPublicApp();
  serve({ fetch: app.fetch, hostname: '0.0.0.0', port });
}
