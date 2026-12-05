import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

const url = new URL('/webhook/line', process.argv[2] ?? process.env.STAGING_BASE_URL)
const secret = process.env.STAGING_LINE_CHANNEL_SECRET ?? process.env.LINE_CHANNEL_SECRET
assert.ok(secret, 'Set LINE_CHANNEL_SECRET for the target test channel')

const body = JSON.stringify({ destination: 'test-channel', events: [] }, null, 2) + '\n'
const sign = (payload, key) => createHmac('sha256', key).update(payload).digest('base64')
const signature = sign(body, secret)

async function check(label, payload, header, expected) {
  const headers = { 'content-type': 'application/json' }
  if (header !== undefined) headers['x-line-signature'] = header
  const response = await fetch(url, {
    method: 'POST', headers, body: payload, redirect: 'error', signal: AbortSignal.timeout(10000),
  })
  assert.equal(response.status, expected, label)
  console.log(`${label}: HTTP ${response.status}`)
}

await check('signed verification event', body, signature, 200)
await check('wrong signing key', body, sign(body, secret + '-other'), 401)
await check('body changed after signing', body.trimEnd(), signature, 401)
await check('malformed signature', body, 'invalid', 401)
await check('missing signature', body, undefined, 401)
