import assert from 'node:assert/strict';
import test from 'node:test';
import { FieldValue, Timestamp } from '@google-cloud/firestore';
import {
  createFirestoreAdapter,
  createInMemoryFirestoreAdapter,
} from '../dist/data/firestore-adapter.js';
import { DEFAULT_MENU_ID, DEFAULT_MENU_NAME } from '../dist/data/types.js';
import { createDayBeforeReminderHandler } from '../dist/routes/day-before-reminder.js';
import { createCancelPrevention } from '../dist/services/cancel-prevention.js';
import {
  createDayBeforeReminderService,
  formatDayBeforeReminderMessage,
  getJstTomorrowDate,
} from '../dist/services/day-before-reminder.js';
import { createLineMessagingClient, LineMessagingError } from '../dist/services/line-messaging.js';

function mockFirestore() {
  let records = new Map();
  let revision = 0;
  const snapshot = (data) => ({
    data: () => data && Object.fromEntries(
      Object.entries(data).map(([key, value]) => [
        key, value instanceof Date ? Timestamp.fromDate(value) : value,
      ]),
    ),
  });
  const create = (target, path, data) => {
    if (target.has(path)) throw new Error('Document already exists');
    target.set(path, data);
  };

  return {
    collection(path) {
      const docs = () => [...records].flatMap(([key, data]) => key.startsWith(path + '/')
        ? [{ id: key.slice(path.length + 1), ...snapshot(data) }]
        : []);
      return {
        async get() { return { docs: docs() }; },
        async listDocuments() {
          const prefix = path + '/';
          const ids = new Set();
          for (const key of records.keys()) {
            if (!key.startsWith(prefix)) continue;
            const id = key.slice(prefix.length).split('/')[0];
            if (id) ids.add(id);
          }
          return [...ids].map((id) => ({ id, path: `${path}/${id}` }));
        },
        where(field, operator, value) {
          assert.equal(operator, '==');
          return {
            async get() {
              return { docs: docs().filter((doc) => doc.data()[field] === value) };
            },
          };
        },
      };
    },
    doc(path) {
      return {
        path,
        async get() { return snapshot(records.get(path)); },
        async create(data) {
          create(records, path, data);
          revision++;
        },
      };
    },
    async runTransaction(operation) {
      for (;;) {
        const readRevision = revision;
        const staged = new Map(records);
        let hasWrites = false;
        const result = await operation({
          async get(ref) {
            assert.equal(hasWrites, false, 'Firestore reads must precede writes');
            return ref.get && !ref.path ? ref.get() : snapshot(staged.get(ref.path));
          },
          create({ path }, data) {
            create(staged, path, data);
            hasWrites = true;
          },
          set({ path }, data) {
            staged.set(path, data);
            hasWrites = true;
          },
          update({ path }, data) {
            assert.ok(staged.has(path));
            const updated = { ...staged.get(path), ...data };
            for (const [key, value] of Object.entries(data)) {
              if (value instanceof FieldValue && value.isEqual(FieldValue.delete())) delete updated[key];
            }
            staged.set(path, updated);
            hasWrites = true;
          },
        });
        if (revision !== readRevision) continue;
        if (hasWrites) {
          records = staged;
          revision++;
        }
        return result;
      }
    },
  };
}

function createAdapter(storage, now) {
  return storage === 'in-memory'
    ? createInMemoryFirestoreAdapter(now)
    : createFirestoreAdapter(mockFirestore(), now);
}

test('formats day-before reminder text with registered menu and default 30m fallback', () => {
  const startAt = new Date('2026-12-15T05:00:00Z'); // 2026-12-15 14:00 JST
  assert.equal(
    formatDayBeforeReminderMessage({ startAt, durationMinutes: 30 }),
    [
      '【明日のご予約のお知らせ】',
      '日時：12/15 14:00〜14:30',
      `メニュー：${DEFAULT_MENU_NAME}`,
      '変更・キャンセルはメニューの「予約キャンセル」からどうぞ',
    ].join('\n'),
  );
  assert.equal(
    formatDayBeforeReminderMessage({ startAt, durationMinutes: 60, menuName: 'カット＆カラー' }),
    [
      '【明日のご予約のお知らせ】',
      '日時：12/15 14:00〜15:00',
      'メニュー：カット＆カラー',
      '変更・キャンセルはメニューの「予約キャンセル」からどうぞ',
    ].join('\n'),
  );
});

test('computes JST tomorrow date accurately across UTC/JST day boundaries', () => {
  // 2026-12-14 23:59:59 JST -> tomorrow is 2026-12-15
  assert.equal(getJstTomorrowDate(new Date('2026-12-14T14:59:59Z')), '2026-12-15');
  // 2026-12-15 00:00:00 JST (still 2026-12-14 in UTC) -> tomorrow is 2026-12-16
  assert.equal(getJstTomorrowDate(new Date('2026-12-14T15:00:00Z')), '2026-12-16');
  // Year boundary: 2026-12-31 18:00:00 JST -> 2027-01-01
  assert.equal(getJstTomorrowDate(new Date('2026-12-31T09:00:00Z')), '2027-01-01');
});

for (const storage of ['in-memory', 'Firestore SDK mock']) {
  test(`${storage}: sends only confirmed reservations on targetDate (JST), formats text, and excludes cancelled/other dates`, async () => {
    const now = () => new Date('2026-12-14T09:00:00Z'); // 2026-12-14 18:00 JST
    const store = createAdapter(storage, now);
    const tenantId = 'salon-a';

    await store.createMenu(tenantId, 'cut-color', { name: 'カット＆カラー', durationMinutes: 60 });

    // Target date: 2026-12-15 JST
    // 1. Confirmed with default/unregistered menu (no menuId) at 14:00 JST
    await store.createSlot(tenantId, 'slot-default', { startAt: new Date('2026-12-15T05:00:00Z') });
    await store.claimOpenSlot(tenantId, 'slot-default', 'res-default', 'U-default-user');

    // 2. Confirmed with _default_30m at 00:00 JST (JST start-of-day boundary: 2026-12-14T15:00:00Z)
    await store.createSlot(tenantId, 'slot-midnight', { startAt: new Date('2026-12-14T15:00:00Z'), durationMinutes: 30 });
    await store.claimOpenSlot(tenantId, 'slot-midnight', 'res-midnight', 'U-midnight-user', DEFAULT_MENU_ID);

    // 3. Confirmed with registered menu at 23:00 JST (JST end-of-day boundary)
    await store.createSlot(tenantId, 'slot-menu', { startAt: new Date('2026-12-15T14:00:00Z'), durationMinutes: 60 });
    await store.claimOpenSlot(tenantId, 'slot-menu', 'res-menu', 'U-menu-user', 'cut-color');

    // 4. Cancelled on target date -> must NOT send
    await store.createSlot(tenantId, 'slot-cancelled', { startAt: new Date('2026-12-15T06:00:00Z'), durationMinutes: 30 });
    await store.claimOpenSlot(tenantId, 'slot-cancelled', 'res-cancelled', 'U-cancelled-user');
    await store.cancelReservation(tenantId, { reservationId: 'res-cancelled', userId: 'U-cancelled-user' });

    // 5. Previous date in JST (2026-12-14 23:59:59 JST) -> must NOT send
    await store.createSlot(tenantId, 'slot-prev', { startAt: new Date('2026-12-14T14:59:59Z'), durationMinutes: 30 });
    await store.claimOpenSlot(tenantId, 'slot-prev', 'res-prev', 'U-prev-user');

    // 6. Next date in JST (2026-12-16 00:00:00 JST) -> must NOT send
    await store.createSlot(tenantId, 'slot-next', { startAt: new Date('2026-12-15T15:00:00Z'), durationMinutes: 30 });
    await store.claimOpenSlot(tenantId, 'slot-next', 'res-next', 'U-next-user');

    const sent = [];
    const logs = [];
    const app = createDayBeforeReminderHandler({
      getStore: () => store,
      now,
      logInfo: (msg) => logs.push(msg),
      logError: (msg) => logs.push(msg),
      async push(tenant, toUserId, messages, retryKey) {
        sent.push({ tenant, toUserId, messages, retryKey });
      },
    });

    // Omit targetDate -> defaults to JST tomorrow (2026-12-15)
    const response = await app.request('/internal/reminders/day-before', { method: 'POST' });
    assert.equal(response.status, 200);
    const bodyText = await response.text();
    const summary = JSON.parse(bodyText);
    assert.deepEqual(summary, {
      targetDate: '2026-12-15',
      targetCount: 3,
      sentCount: 3,
      skippedCount: 0,
      failedCount: 0,
    });

    assert.equal(sent.length, 3);
    // All messages are plain text only (no flex, no buttons)
    for (const item of sent) {
      assert.equal(item.tenant, tenantId);
      assert.equal(item.messages.length, 1);
      assert.equal(item.messages[0].type, 'text');
      assert.match(item.retryKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }

    const byUser = new Map(sent.map((item) => [item.toUserId, item.messages[0].text]));
    assert.equal(byUser.get('U-default-user'), [
      '【明日のご予約のお知らせ】',
      '日時：12/15 14:00〜14:30',
      'メニュー：通常予約（30分）',
      '変更・キャンセルはメニューの「予約キャンセル」からどうぞ',
    ].join('\n'));
    assert.equal(byUser.get('U-midnight-user'), [
      '【明日のご予約のお知らせ】',
      '日時：12/15 00:00〜00:30',
      'メニュー：通常予約（30分）',
      '変更・キャンセルはメニューの「予約キャンセル」からどうぞ',
    ].join('\n'));
    assert.equal(byUser.get('U-menu-user'), [
      '【明日のご予約のお知らせ】',
      '日時：12/15 23:00〜00:00',
      'メニュー：カット＆カラー',
      '変更・キャンセルはメニューの「予約キャンセル」からどうぞ',
    ].join('\n'));

    // Ensure no userId leaks into response or logs
    const allOutput = [bodyText, ...logs].join('\n');
    for (const uid of ['U-default-user', 'U-midnight-user', 'U-menu-user', 'U-cancelled-user', 'U-prev-user', 'U-next-user']) {
      assert.ok(!allOutput.includes(uid), `userId ${uid} leaked into response/logs`);
    }
  });

  test(`${storage}: enforces tenant isolation via tenant-specific LINE access tokens`, async () => {
    const now = () => new Date('2026-12-14T09:00:00Z');
    const store = createAdapter(storage, now);

    await store.createMenu('shop-a', 'm-a', { name: 'A店カット', durationMinutes: 30 });
    await store.createMenu('shop-b', 'm-b', { name: 'B店ヘッドスパ', durationMinutes: 45 });
    await store.createSlot('shop-a', 's-1', { startAt: new Date('2026-12-15T01:00:00Z'), durationMinutes: 30 });
    await store.createSlot('shop-b', 's-1', { startAt: new Date('2026-12-15T02:00:00Z'), durationMinutes: 45 });
    await store.createSlot('default', 's-1', { startAt: new Date('2026-12-15T03:00:00Z'), durationMinutes: 30 });
    await store.claimOpenSlot('shop-a', 's-1', 'r-1', 'U-shop-a', 'm-a');
    await store.claimOpenSlot('shop-b', 's-1', 'r-1', 'U-shop-b', 'm-b');
    await store.claimOpenSlot('default', 's-1', 'r-1', 'U-default');

    const httpRequests = [];
    const lineClient = createLineMessagingClient({
      env: {
        LINE_CHANNEL_ACCESS_TOKEN: 'token-default-secret',
        LINE_TENANT_ACCESS_TOKEN_SHOP_A: 'token-shop-a-secret',
        LINE_TENANT_ACCESS_TOKEN_SHOP_B: 'token-shop-b-secret',
      },
      async fetch(url, init) {
        httpRequests.push({
          url: String(url),
          authorization: init.headers.Authorization,
          body: JSON.parse(init.body),
        });
        return new Response('{}', { status: 200 });
      },
    });

    const service = createDayBeforeReminderService({
      getStore: () => store,
      push: lineClient.pushMessage,
      now,
      logInfo: () => {},
      logError: () => {},
    });

    const summary = await service.run({ targetDate: '2026-12-15' });
    assert.deepEqual(summary, {
      targetDate: '2026-12-15',
      targetCount: 3,
      sentCount: 3,
      skippedCount: 0,
      failedCount: 0,
    });

    assert.equal(httpRequests.length, 3);
    const byAuth = new Map(httpRequests.map((req) => [req.authorization, req.body]));
    assert.equal(byAuth.get('Bearer token-shop-a-secret').to, 'U-shop-a');
    assert.match(byAuth.get('Bearer token-shop-a-secret').messages[0].text, /メニュー：A店カット/);
    assert.equal(byAuth.get('Bearer token-shop-b-secret').to, 'U-shop-b');
    assert.match(byAuth.get('Bearer token-shop-b-secret').messages[0].text, /メニュー：B店ヘッドスパ/);
    assert.equal(byAuth.get('Bearer token-default-secret').to, 'U-default');
    assert.match(byAuth.get('Bearer token-default-secret').messages[0].text, /メニュー：通常予約（30分）/);
  });

  test(`${storage}: prevents duplicate sends on re-execution and concurrent execution`, async () => {
    const now = () => new Date('2026-12-14T09:00:00Z');
    const store = createAdapter(storage, now);
    await store.createSlot('salon-a', 'slot-1', { startAt: new Date('2026-12-15T05:00:00Z'), durationMinutes: 30 });
    await store.claimOpenSlot('salon-a', 'slot-1', 'res-1', 'U-concurrent');

    let pushCount = 0;
    const app = createDayBeforeReminderHandler({
      getStore: () => store,
      now,
      logInfo: () => {},
      logError: () => {},
      async push() {
        await new Promise((resolve) => setTimeout(resolve, 25));
        pushCount++;
      },
    });

    // Run 3 concurrent requests simultaneously
    const responses = await Promise.all([
      app.request('/internal/reminders/day-before', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDate: '2026-12-15' }),
      }),
      app.request('/internal/reminders/day-before', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDate: '2026-12-15' }),
      }),
      app.request('/internal/reminders/day-before', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDate: '2026-12-15' }),
      }),
    ]);

    const summaries = await Promise.all(responses.map(async (res) => {
      assert.equal(res.status, 200);
      return res.json();
    }));

    assert.equal(pushCount, 1);
    assert.equal(summaries.reduce((acc, s) => acc + s.sentCount, 0), 1);
    assert.equal(summaries.reduce((acc, s) => acc + s.skippedCount, 0), 2);
    assert.equal(summaries.reduce((acc, s) => acc + s.failedCount, 0), 0);

    const stored = await store.getReservation('salon-a', 'res-1');
    assert.deepEqual(stored.reminderSentAt, now());
    assert.deepEqual(stored.reminderSentForStartAt, new Date('2026-12-15T05:00:00Z'));
    assert.equal(stored.reminderLeaseUntil, undefined);
    assert.equal(stored.reminderLeaseToken, undefined);

    // Re-execute after completion -> skipped
    const rerun = await app.request('/internal/reminders/day-before', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetDate: '2026-12-15' }),
    });
    assert.equal(rerun.status, 200);
    assert.deepEqual(await rerun.json(), {
      targetDate: '2026-12-15',
      targetCount: 1,
      sentCount: 0,
      skippedCount: 1,
      failedCount: 0,
    });
    assert.equal(pushCount, 1);
  });

  test(`${storage}: resets reminder state on reschedule and resends for new date and same-day time change`, async () => {
    let currentTime = new Date('2026-12-14T09:00:00Z'); // 2026-12-14 18:00 JST
    const now = () => currentTime;
    const store = createAdapter(storage, now);
    const tenantId = 'salon-a';
    const userId = 'U-reschedule';

    await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 30 });
    await store.createSlot(tenantId, 'slot-dec15', { startAt: new Date('2026-12-15T01:00:00Z'), durationMinutes: 30 }); // 12/15 10:00 JST
    await store.createSlot(tenantId, 'slot-dec18-am', { startAt: new Date('2026-12-18T02:00:00Z'), durationMinutes: 30 }); // 12/18 11:00 JST
    await store.createSlot(tenantId, 'slot-dec18-pm', { startAt: new Date('2026-12-18T06:00:00Z'), durationMinutes: 30 }); // 12/18 15:00 JST
    await store.claimOpenSlot(tenantId, 'slot-dec15', 'res-move', userId, 'cut');

    const sent = [];
    const reminder = createDayBeforeReminderService({
      getStore: () => store,
      now,
      logInfo: () => {},
      logError: () => {},
      async push(tenant, toUserId, messages) {
        sent.push({ tenant, toUserId, text: messages[0].text });
      },
    });
    const cancelPrevention = createCancelPrevention({
      getSchedule: () => store,
      now,
      async replyMessage() {},
    });

    // 1. Send reminder on Dec 14 for Dec 15
    assert.deepEqual(await reminder.run(), {
      targetDate: '2026-12-15', targetCount: 1, sentCount: 1, skippedCount: 0, failedCount: 0,
    });
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /日時：12\/15 10:00〜10:30/);
    assert.ok((await store.getReservation(tenantId, 'res-move')).reminderSentAt);

    // 2. Reschedule to Dec 18 11:00 JST via cancel-prevention postback
    await cancelPrevention.handleEvent({
      eventType: 'postback',
      userId,
      replyToken: 'rt-1',
      postbackData: new URLSearchParams({ action: 'reschedule', reservationId: 'res-move', slotId: 'slot-dec18-am' }).toString(),
    }, { tenantId, eventId: 'evt-reschedule-1' });

    const afterMove = await store.getReservation(tenantId, 'res-move');
    assert.equal(afterMove.slotId, 'slot-dec18-am');
    assert.equal(afterMove.reminderSentAt, undefined);
    assert.equal(afterMove.reminderSentForStartAt, undefined);

    // 3. On Dec 17 18:00 JST, run reminder -> resends for Dec 18 11:00 JST
    currentTime = new Date('2026-12-17T09:00:00Z');
    assert.deepEqual(await reminder.run(), {
      targetDate: '2026-12-18', targetCount: 1, sentCount: 1, skippedCount: 0, failedCount: 0,
    });
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /日時：12\/18 11:00〜11:30/);

    // 4. Idempotent replay of the same reschedule postback must NOT clear reminderSentAt
    await cancelPrevention.handleEvent({
      eventType: 'postback',
      userId,
      replyToken: 'rt-1-dup',
      postbackData: new URLSearchParams({ action: 'reschedule', reservationId: 'res-move', slotId: 'slot-dec18-am' }).toString(),
    }, { tenantId, eventId: 'evt-reschedule-1-dup' });
    assert.ok((await store.getReservation(tenantId, 'res-move')).reminderSentAt);
    assert.deepEqual(await reminder.run(), {
      targetDate: '2026-12-18', targetCount: 1, sentCount: 0, skippedCount: 1, failedCount: 0,
    });

    // 5. Same-day time change to Dec 18 15:00 JST resets reminderSentAt -> re-run resends
    await cancelPrevention.handleEvent({
      eventType: 'postback',
      userId,
      replyToken: 'rt-2',
      postbackData: new URLSearchParams({ action: 'reschedule', reservationId: 'res-move', slotId: 'slot-dec18-pm' }).toString(),
    }, { tenantId, eventId: 'evt-reschedule-2' });
    assert.equal((await store.getReservation(tenantId, 'res-move')).reminderSentAt, undefined);

    assert.deepEqual(await reminder.run(), {
      targetDate: '2026-12-18', targetCount: 1, sentCount: 1, skippedCount: 0, failedCount: 0,
    });
    assert.equal(sent.length, 3);
    assert.match(sent[2].text, /日時：12\/18 15:00〜15:30/);
  });

  test(`${storage}: continues sending when one push fails, logs without PII, and does not mark failed reservation as sent`, async () => {
    const now = () => new Date('2026-12-14T09:00:00Z');
    const store = createAdapter(storage, now);
    await store.createSlot('salon-a', 's-fail', { startAt: new Date('2026-12-15T01:00:00Z'), durationMinutes: 30 });
    await store.createSlot('salon-a', 's-ok', { startAt: new Date('2026-12-15T02:00:00Z'), durationMinutes: 30 });
    await store.claimOpenSlot('salon-a', 's-fail', 'res-fail', 'U-blocked-secret-user');
    await store.claimOpenSlot('salon-a', 's-ok', 'res-ok', 'U-healthy-secret-user');

    let shouldFailBlockedUser = true;
    const delivered = [];
    const errorLogs = [];
    const infoLogs = [];
    const app = createDayBeforeReminderHandler({
      getStore: () => store,
      now,
      logInfo: (msg) => infoLogs.push(msg),
      logError: (msg) => errorLogs.push(msg),
      async push(tenant, toUserId, messages) {
        if (toUserId === 'U-blocked-secret-user' && shouldFailBlockedUser) {
          throw new LineMessagingError('http', 403);
        }
        delivered.push({ tenant, toUserId, text: messages[0].text });
      },
    });

    const first = await app.request('/internal/reminders/day-before', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetDate: '2026-12-15' }),
    });
    assert.equal(first.status, 200);
    const firstBody = await first.text();
    assert.deepEqual(JSON.parse(firstBody), {
      targetDate: '2026-12-15',
      targetCount: 2,
      sentCount: 1,
      skippedCount: 0,
      failedCount: 1,
    });
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].toUserId, 'U-healthy-secret-user');

    // Failed reservation has NO reminderSentAt and NO lingering lease
    const failedRec = await store.getReservation('salon-a', 'res-fail');
    assert.equal(failedRec.reminderSentAt, undefined);
    assert.equal(failedRec.reminderLeaseUntil, undefined);
    assert.equal(failedRec.reminderLeaseToken, undefined);

    // Healthy reservation IS marked sent
    const okRec = await store.getReservation('salon-a', 'res-ok');
    assert.deepEqual(okRec.reminderSentAt, now());

    // Error log exists and contains NO userId
    assert.equal(errorLogs.length, 1);
    const parsedError = JSON.parse(errorLogs[0]);
    assert.equal(parsedError.event, 'day_before_reminder_push_failed');
    assert.equal(parsedError.kind, 'http');
    assert.equal(parsedError.status, 403);
    const allLogsAndBody = [firstBody, ...infoLogs, ...errorLogs].join('\n');
    assert.ok(!allLogsAndBody.includes('U-blocked-secret-user'));
    assert.ok(!allLogsAndBody.includes('U-healthy-secret-user'));

    // Next run retries only the previously failed reservation and skips the succeeded one
    shouldFailBlockedUser = false;
    const second = await app.request('/internal/reminders/day-before', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetDate: '2026-12-15' }),
    });
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), {
      targetDate: '2026-12-15',
      targetCount: 2,
      sentCount: 1,
      skippedCount: 1,
      failedCount: 0,
    });
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1].toUserId, 'U-blocked-secret-user');
  });
}

test('endpoint defaults targetDate to JST tomorrow when omitted or {} and rejects invalid payloads', async () => {
  // 2026-12-14T15:00:00Z is 2026-12-15 00:00:00 JST -> JST tomorrow is 2026-12-16
  const now = () => new Date('2026-12-14T15:00:00Z');
  const store = createInMemoryFirestoreAdapter(now);
  await store.createSlot('salon-a', 's-dec16', { startAt: new Date('2026-12-16T01:00:00Z'), durationMinutes: 30 });
  await store.claimOpenSlot('salon-a', 's-dec16', 'r-dec16', 'U-jst-tomorrow');

  const sent = [];
  const app = createDayBeforeReminderHandler({
    getStore: () => store,
    now,
    logInfo: () => {},
    logError: () => {},
    async push(tenant, toUserId, messages) {
      sent.push({ tenant, toUserId, text: messages[0].text });
    },
  });

  // Invalid inputs -> 400 / 413
  for (const body of ['not-json', '[]', 'null', '"2026-12-16"', JSON.stringify({ targetDate: '2026-02-30' }), JSON.stringify({ targetDate: 'invalid' }), JSON.stringify({ targetDate: 20261216 })]) {
    const res = await app.request('/internal/reminders/day-before', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(res.status, 400, `expected 400 for body ${body}`);
  }
  const oversized = await app.request('/internal/reminders/day-before', {
    method: 'POST',
    body: 'x'.repeat(1025),
  });
  assert.equal(oversized.status, 413);
  assert.equal(sent.length, 0);

  // Empty JSON object -> defaults to JST tomorrow (2026-12-16)
  const ok = await app.request('/internal/reminders/day-before', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), {
    targetDate: '2026-12-16',
    targetCount: 1,
    sentCount: 1,
    skippedCount: 0,
    failedCount: 0,
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /日時：12\/16 10:00〜10:30/);
});
