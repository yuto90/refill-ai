import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { createLineMessagingClient, LineMessagingError } from '../dist/services/line-messaging.js';

const defaultToken = randomUUID();
const shopToken = randomUUID();
const userId = randomUUID();
const text = randomUUID();
const messages = [{ type: 'text', text }];
const env = {
  LINE_CHANNEL_ACCESS_TOKEN: defaultToken,
  LINE_TENANT_ACCESS_TOKEN_SHOP_A: shopToken,
};

function expectError(kind, status = null) {
  return (error) => {
    assert.ok(error instanceof LineMessagingError);
    assert.equal(error.kind, kind);
    assert.equal(error.status, status);
    const details = inspect(error, { showHidden: true });
    for (const value of [defaultToken, shopToken, userId, text]) {
      assert.equal(details.includes(value), false, 'Error contains sensitive request data');
    }
    return true;
  };
}

test('Push uses the default channel or named shop channel, supports retry key, and exposes no reply API', async () => {
  const calls = [];
  const client = createLineMessagingClient({
    env,
    fetch: async (url, init) => {
      calls.push([url.href, init.method, init.headers, JSON.parse(init.body)]);
      return new Response(null, { status: 200 });
    },
  });
  assert.equal('replyMessage' in client, false);

  const flex = { type: 'flex', altText: text, contents: { type: 'bubble' } };
  const five = [...Array(4).fill(messages[0]), flex];
  const retryKey = randomUUID();
  await client.pushMessage('default', userId, messages);
  await client.pushMessage('shop-a', userId, five, retryKey);
  assert.deepEqual(calls, [
    [
      'https://api.line.me/v2/bot/message/push',
      'POST',
      { Authorization: `Bearer ${defaultToken}`, 'Content-Type': 'application/json' },
      { to: userId, messages },
    ],
    [
      'https://api.line.me/v2/bot/message/push',
      'POST',
      {
        Authorization: `Bearer ${shopToken}`,
        'Content-Type': 'application/json',
        'X-Line-Retry-Key': retryKey,
      },
      { to: userId, messages: five },
    ],
  ]);
});

test('Invalid tenants and missing tokens never trigger a request or fallback', async () => {
  let attempts = 0;
  const fetch = async () => {
    attempts++;
    return new Response();
  };
  const client = createLineMessagingClient({
    env: { ...env, LINE_TENANT_ACCESS_TOKEN_BLANK: ' ' },
    fetch,
  });

  for (const tenant of ['', 'Shop-a', 'shop_a', 'shop-a\n', 'a'.repeat(49)]) {
    await assert.rejects(client.pushMessage(tenant, userId, messages), expectError('invalid_tenant'));
  }
  for (const tenant of ['shop-b', 'blank']) {
    await assert.rejects(client.pushMessage(tenant, userId, messages), expectError('missing_token'));
  }

  const shopOnly = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SHOP_A: shopToken },
    fetch,
  });
  await assert.rejects(shopOnly.pushMessage('default', userId, messages), expectError('missing_token'));
  assert.equal(attempts, 0);
});

test('Push rejects zero, six, and seven messages before fetching', async () => {
  let attempts = 0;
  const client = createLineMessagingClient({
    env,
    fetch: async () => {
      attempts++;
      return new Response();
    },
  });
  for (const count of [0, 6, 7]) {
    const batch = Array(count).fill(messages[0]);
    await assert.rejects(client.pushMessage('shop-a', userId, batch), expectError('invalid_message_count'));
  }
  assert.equal(attempts, 0);
});

test('The configured timeout aborts a request even when the injected fetch never settles', async () => {
  let signal;
  const client = createLineMessagingClient({
    env,
    timeoutMs: 10,
    fetch: (_url, init) => {
      signal = init.signal;
      return new Promise(() => {});
    },
  });
  await assert.rejects(client.pushMessage('shop-a', userId, messages), expectError('timeout'));
  assert.equal(signal.aborted, true);
});

test('HTTP and network errors expose only a safe category and HTTP status, when available', async () => {
  const privateResponse = [defaultToken, shopToken, userId, text].join(' ');
  const httpClient = createLineMessagingClient({
    env,
    baseUrl: 'https://example.invalid',
    fetch: async (url) => {
      assert.equal(url.href, 'https://example.invalid/v2/bot/message/push');
      return new Response(privateResponse, { status: 400, statusText: privateResponse });
    },
  });
  await assert.rejects(httpClient.pushMessage('default', userId, messages), expectError('http', 400));

  const networkClient = createLineMessagingClient({
    env,
    fetch: async () => {
      throw new Error(privateResponse);
    },
  });
  await assert.rejects(networkClient.pushMessage('shop-a', userId, messages), expectError('network'));
});
