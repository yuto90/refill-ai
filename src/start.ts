// Cloud Build's Node launcher supplies the runtime for both services.
if (process.env.REFILL_SERVICE_ROLE === 'smoke-worker') {
  await import('./smoke-worker.js')
} else if (process.env.REFILL_SERVICE_ROLE === 'line-receipt-worker') {
  const { serve } = await import('@hono/node-server')
  const { createReceiptHandler } = await import('./routes/line-receipt.js')
  const { getRuntimeFirestoreAdapter } = await import('./data/firestore-adapter.js')
  const { createCancelPrevention } = await import('./services/cancel-prevention.js')
  const { replyMessage } = await import('./services/line-messaging.js')
  const { handleEvent } = createCancelPrevention({ getSchedule: getRuntimeFirestoreAdapter, replyMessage })
  const app = createReceiptHandler(process.env.LINE_TASK_QUEUE, getRuntimeFirestoreAdapter, handleEvent)
  serve({ fetch: app.fetch, hostname: '0.0.0.0', port: Number(process.env.PORT ?? 8080) })
} else {
  await import('./index.js')
}
