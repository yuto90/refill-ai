// Cloud Build's Node launcher supplies the runtime for both services.
if (process.env.REFILL_SERVICE_ROLE === 'smoke-worker') {
  await import('./smoke-worker.js')
} else if (process.env.REFILL_SERVICE_ROLE === 'line-receipt-worker') {
  const { serve } = await import('@hono/node-server')
  const { createLineWorker } = await import('./routes/line-worker.js')
  const app = createLineWorker()
  serve({ fetch: app.fetch, hostname: '0.0.0.0', port: Number(process.env.PORT ?? 8080) })
} else {
  await import('./index.js')
}
