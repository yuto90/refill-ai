// Cloud Build's Node launcher supplies the runtime for both services.
if (process.env.REFILL_SERVICE_ROLE === 'smoke-worker') {
  await import('./smoke-worker.js')
} else if (process.env.REFILL_SERVICE_ROLE === 'line-receipt-worker') {
  const { serve } = await import('@hono/node-server')
  const { createLineWorker } = await import('./routes/line-worker.js')
  const { createIntentClassifier } = await import('./services/intent-classifier.js')
  const intentClassifier = createIntentClassifier({ env: process.env })
  const app = createLineWorker(process.env.LINE_TASK_QUEUE, { intentClassifier })
  serve({ fetch: app.fetch, hostname: '0.0.0.0', port: Number(process.env.PORT ?? 8080) })
} else {
  await import('./index.js')
}
