// Cloud Build's Node launcher supplies the runtime for both services.
if (process.env.REFILL_SERVICE_ROLE === 'smoke-worker') {
  await import('./smoke-worker.js')
} else {
  await import('./index.js')
}
