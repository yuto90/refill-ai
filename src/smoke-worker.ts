import { GoogleGenAI } from '@google/genai'
import { serve } from '@hono/node-server'
import { createDayBeforeReminderHandler } from './routes/day-before-reminder.js'
import { createLineWorker } from './routes/line-worker.js'
import { createSmokeHandler } from './routes/smoke.js'
import { createIntentClassifier } from './services/intent-classifier.js'

const project = process.env.GOOGLE_CLOUD_PROJECT
if (!project || process.env.APP_ENV !== 'staging') {
  throw new Error('The smoke worker requires a staging project')
}

const vertex = new GoogleGenAI({
  vertexai: true,
  project,
  location: 'global',
  apiVersion: 'v1',
  httpOptions: { timeout: 10000, retryOptions: { attempts: 1 } },
})

// The task has no influence on the model, input or credentials (Cloud Run ADC).
const app = createSmokeHandler(async () => {
  const result = await vertex.models.countTokens({
    model: 'gemini-3.1-flash-lite',
    contents: 'staging smoke',
  })
  return result.totalTokens
})

const intentClassifier = createIntentClassifier({ client: vertex, env: process.env })

app.route('/', createLineWorker(process.env.LINE_TASK_QUEUE, { intentClassifier }))
app.route('/', createDayBeforeReminderHandler())

serve({ fetch: app.fetch, hostname: '0.0.0.0', port: Number(process.env.PORT ?? 8080) })
