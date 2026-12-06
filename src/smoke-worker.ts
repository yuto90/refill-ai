import { getRuntimeFirestoreAdapter } from './data/firestore-adapter.js'
import { createReceiptHandler } from './routes/line-receipt.js'
import { GoogleGenAI } from '@google/genai'
import { serve } from '@hono/node-server'
import { createCancelPrevention } from './services/cancel-prevention.js'
import { replyMessage } from './services/line-messaging.js'
import { createSmokeHandler } from './routes/smoke.js'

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

const { handleEvent } = createCancelPrevention({ getSchedule: getRuntimeFirestoreAdapter, replyMessage })
app.route('/', createReceiptHandler(process.env.LINE_TASK_QUEUE, getRuntimeFirestoreAdapter, handleEvent))

serve({ fetch: app.fetch, hostname: '0.0.0.0', port: Number(process.env.PORT ?? 8080) })
