import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudTasksClient } from '@google-cloud/tasks';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { DEFAULT_APPLICATION_TIMEOUT_MINUTES, REFILL_LEAD_MINUTES } from '../dist/data/types.js';
import {
  applicationTimeoutTaskId,
  enqueueApplicationTimeout,
  enqueueRefillNotify,
  enqueueSlotAutoClose,
  refillTaskId,
  resolveApplicationTimeoutMinutes,
  slotAutoCloseAt,
  slotAutoCloseTaskId,
} from '../dist/refill-task.js';
import {
  createApplicationTimeoutHandler,
  createRefillNotifyHandler,
  createSlotAutoCloseHandler,
} from '../dist/routes/refill-notify.js';
import { LiffConfigError } from '../dist/services/liff-config.js';
import { createLineMessagingClient } from '../dist/services/line-messaging.js';
import * as waitlistRefillModule from '../dist/services/waitlist-refill.js';
import {
  buildRefillApplyUri,
  createApplicationTimeoutProcessor,
  createNextRefillBatchTrigger,
  createSlotAutoCloseProcessor,
  createWaitlistRefill,
} from '../dist/services/waitlist-refill.js';

const baseNow = new Date('2026-01-01T14:30:00Z');
const tenantId = 'salon-a';
const slotId = 'first-slot';
const menuId = 'cut';
const queue = 'fixture';
const salonALiffId = '2000000001-SalonALiff';
const defaultLiffEnv = {
  LINE_LIFF_ID: '2000000000-DefaultLiff',
  LINE_TENANT_LIFF_ID_SALON_A: salonALiffId,
};

function notifyHeaders(task, { includeBatch = true } = {}) {
  const headers = {
    'X-CloudTasks-QueueName': queue,
    'X-CloudTasks-TaskName': refillTaskId(task),
    'X-Refill-Tenant': task.tenantId,
    'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
  };
  if (includeBatch) {
    headers['X-Refill-Batch'] = String(task.batchNumber ?? 1);
  }
  return headers;
}

function timeoutHeaders(task) {
  return {
    'X-CloudTasks-QueueName': queue,
    'X-CloudTasks-TaskName': applicationTimeoutTaskId(task),
    'X-Refill-Tenant': task.tenantId,
    'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
    'X-Refill-Application-Id': encodeURIComponent(task.applicationId),
  };
}

function autoCloseHeaders(task) {
  return {
    'X-CloudTasks-QueueName': queue,
    'X-CloudTasks-TaskName': slotAutoCloseTaskId(task),
    'X-Refill-Tenant': task.tenantId,
    'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
  };
}

async function fixture(leadMs = 3_600_000) {
  let clock = new Date(baseNow);
  const now = () => clock;
  const setNow = (next) => { clock = next; };
  const store = createInMemoryFirestoreAdapter(now);
  const getStore = () => store;
  const startAt = new Date(+baseNow + leadMs);
  await store.createSlot(tenantId, slotId, { startAt, durationMinutes: 45 });
  await store.createMenu(tenantId, menuId, { name: 'カット', durationMinutes: 45 });
  await store.createMenu(tenantId, 'long', { name: 'カラー', durationMinutes: 60 });
  const registerMenu = (userId, sequence, menu = menuId, tenant = tenantId) =>
    store.createWaitlist(tenant, `w-${userId}-${sequence}`, {
      targetDate: '2026-01-02',
      userId,
      menuId: menu,
      createdAt: new Date(+baseNow + sequence),
    });
  const registerFreeText = (userId, sequence, freeTextMenu = '前髪カット相談', tenant = tenantId) =>
    store.createWaitlist(tenant, `wf-${userId}-${sequence}`, {
      targetDate: '2026-01-02',
      userId,
      freeTextMenu,
      createdAt: new Date(+baseNow + sequence),
    });

  return { store, getStore, now, setNow, startAt, registerMenu, registerFreeText };
}

function withTaskEnv(t, extra = {}) {
  const env = {
    GOOGLE_CLOUD_PROJECT: 'fixture-project',
    TASKS_REGION: 'asia-northeast1',
    LINE_TASK_QUEUE: queue,
    LINE_WORKER_URL: 'https://fixture.run.app/',
    LINE_TASK_SERVICE_ACCOUNT: 'dispatch@fixture.invalid',
    ...extra,
  };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
}

test('dispatches slot-origin refill push to menu and free-text waitlists with LIFF URI button, partial failure recording, and dedupe', async () => {
  assert.equal('applySlotData' in waitlistRefillModule, false, 'legacy postback applySlotData export must be removed');
  const f = await fixture();
  await f.registerMenu('duration-mismatch', -1, 'long');
  await f.registerFreeText('cross-tenant', -3, '他店舗希望', 'salon-b');
  await f.registerFreeText('u1', 1, '前髪カットとヘッドスパ相談');
  await f.registerMenu('u2', 2);
  await f.registerFreeText('u3', 3, '縮毛矯正相談');
  await f.registerMenu('u4', 4);
  // Duplicate waitlist entry for u1 should not push twice.
  await f.registerMenu('u1', 5);

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: f.getStore,
    now: f.now,
    env: defaultLiffEnv,
    push: async (...args) => {
      pushed.push(args);
      if (args[1] === 'u2') throw new Error('blocked');
    },
  });
  const app = createRefillNotifyHandler(queue, notify);
  const task = { tenantId, slotId };
  const deliver = () => app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders(task, { includeBatch: false }),
  });

  const simultaneous = await Promise.all([deliver(), deliver()]);
  assert.deepEqual(simultaneous.map((response) => response.status).sort(), [204, 503]);
  assert.equal((await deliver()).status, 204);

  assert.deepEqual(pushed.map(([tenant, user]) => [tenant, user]), [
    [tenantId, 'u1'],
    [tenantId, 'u2'],
    [tenantId, 'u3'],
  ]);

  const expectedUri = buildRefillApplyUri(tenantId, slotId, defaultLiffEnv);
  assert.equal(expectedUri, `https://liff.line.me/${salonALiffId}?view=apply&slotId=${slotId}`);

  // Free-text recipient receives Flex card with free-text label and LIFF URI button (no postback).
  const [, , [freeTextCard], freeTextRetryKey] = pushed[0];
  assert.equal(freeTextCard.type, 'flex');
  assert.match(JSON.stringify(freeTextCard), /45分/);
  assert.match(JSON.stringify(freeTextCard), /前髪カットとヘッドスパ相談/);
  assert.equal(JSON.stringify(freeTextCard).includes('"postback"'), false);
  const freeTextButton = freeTextCard.contents.body.contents.find((item) => item.type === 'button');
  assert.deepEqual(freeTextButton.action, {
    type: 'uri',
    label: 'この枠に応募する',
    uri: expectedUri,
  });
  assert.match(freeTextRetryKey, /^[a-f0-9-]{36}$/);

  // Formal menu recipient also receives LIFF URI button.
  const [, , [menuCard]] = pushed[1];
  assert.match(JSON.stringify(menuCard), /カット/);
  const menuButton = menuCard.contents.body.contents.find((item) => item.type === 'button');
  assert.deepEqual(menuButton.action, {
    type: 'uri',
    label: 'この枠に応募する',
    uri: expectedUri,
  });

  const dispatch = await f.store.getRefillDispatch(tenantId, refillTaskId(task));
  assert.equal(dispatch.batchNumber, 1);
  assert.deepEqual(dispatch.notifiedUserIds, ['u1', 'u3']);
  assert.deepEqual(dispatch.failedUserIds, ['u2']);
  assert.deepEqual(dispatch.dispatchedAt, f.now());
  assert.equal(await f.store.getRefillDispatch('salon-b', refillTaskId(task)), undefined);
});

test('handles missing/invalid LIFF config safely without pushing or leaking PII, and supports default tenant and custom resolveApplyUri', async () => {
  // Default tenant uses LINE_LIFF_ID
  assert.equal(
    buildRefillApplyUri('default', 'slot-default', defaultLiffEnv),
    'https://liff.line.me/2000000000-DefaultLiff?view=apply&slotId=slot-default',
  );
  assert.throws(
    () => buildRefillApplyUri(tenantId, slotId, {}),
    (err) => err instanceof LiffConfigError && err.kind === 'missing_liff_id',
  );
  assert.throws(
    () => buildRefillApplyUri(tenantId, slotId, { LINE_TENANT_LIFF_ID_SALON_A: 'invalid-liff-id' }),
    (err) => err instanceof LiffConfigError && err.kind === 'invalid_liff_id',
  );

  // Missing LIFF ID: logs safe error, does not push, does not create dispatch record
  const missingFixture = await fixture();
  await missingFixture.registerMenu('u1', 1);
  const missingLogs = [];
  const notifyMissing = createWaitlistRefill({
    getStore: missingFixture.getStore,
    now: missingFixture.now,
    env: {},
    logError: (msg) => { missingLogs.push(msg); },
    push: () => assert.fail('must not push when LIFF ID is missing'),
  });
  const missingApp = createRefillNotifyHandler(queue, notifyMissing);
  assert.equal(
    (await missingApp.request('/internal/refill-notify', {
      method: 'POST',
      headers: notifyHeaders({ tenantId, slotId }),
    })).status,
    204,
  );
  assert.equal(await missingFixture.store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId })), undefined);
  assert.equal(missingLogs.length, 1);
  assert.deepEqual(JSON.parse(missingLogs[0]), {
    event: 'waitlist_refill_liff_uri_failed',
    tenantId,
    slotId,
    kind: 'missing_liff_id',
  });

  // Invalid LIFF ID and throwing/non-LIFF custom resolver: safe error log without leaking secrets
  const badFixture = await fixture();
  await badFixture.registerMenu('u1', 1);
  const badLogs = [];
  const notifyBad = createWaitlistRefill({
    getStore: badFixture.getStore,
    now: badFixture.now,
    env: { LINE_TENANT_LIFF_ID_SALON_A: 'SECRET_TOKEN_INVALID' },
    logError: (msg) => { badLogs.push(msg); },
    push: () => assert.fail('must not push when LIFF ID is invalid'),
  });
  await notifyBad({ tenantId, slotId });
  assert.equal(badLogs.length, 1);
  assert.equal(badLogs[0].includes('SECRET_TOKEN_INVALID'), false);
  assert.deepEqual(JSON.parse(badLogs[0]), {
    event: 'waitlist_refill_liff_uri_failed',
    tenantId,
    slotId,
    kind: 'invalid_liff_id',
  });

  const throwLogs = [];
  const notifyThrowingResolver = createWaitlistRefill({
    getStore: badFixture.getStore,
    now: badFixture.now,
    resolveApplyUri: () => { throw new Error('secret-token U_SECRET 山田花子'); },
    logError: (msg) => { throwLogs.push(msg); },
    push: () => assert.fail('must not push when resolveApplyUri throws'),
  });
  await notifyThrowingResolver({ tenantId, slotId });
  assert.equal(throwLogs.length, 1);
  assert.equal(throwLogs[0].includes('secret-token'), false);
  assert.equal(throwLogs[0].includes('U_SECRET'), false);
  assert.equal(throwLogs[0].includes('山田花子'), false);

  const nonLiffLogs = [];
  const notifyNonLiff = createWaitlistRefill({
    getStore: badFixture.getStore,
    now: badFixture.now,
    resolveApplyUri: () => 'https://example.invalid/phish',
    logError: (msg) => { nonLiffLogs.push(msg); },
    push: () => assert.fail('must not push non-LIFF URI'),
  });
  await notifyNonLiff({ tenantId, slotId });
  assert.equal(nonLiffLogs.length, 1);
  assert.equal(JSON.parse(nonLiffLogs[0]).kind, 'invalid_uri');

  // Valid custom resolveApplyUri DI works cleanly
  const diPushed = [];
  const customUri = `https://liff.line.me/2000000099-CustomDI?view=apply&slotId=${slotId}`;
  const notifyDi = createWaitlistRefill({
    getStore: badFixture.getStore,
    now: badFixture.now,
    resolveApplyUri: () => customUri,
    push: async (...args) => { diPushed.push(args); },
  });
  await notifyDi({ tenantId, slotId });
  assert.equal(diPushed.length, 1);
  const diBtn = diPushed[0][2][0].contents.body.contents.find((item) => item.type === 'button');
  assert.deepEqual(diBtn.action, {
    type: 'uri',
    label: 'この枠に応募する',
    uri: customUri,
  });
});

test('automatically pushes next unnotified batch without duplicates when all applicants are rejected or timed out', async () => {
  const f = await fixture(4 * 3_600_000);
  await f.registerFreeText('u1', 1, '前髪カット');
  await f.registerMenu('u2', 2);
  await f.registerMenu('u3', 3);
  await f.registerFreeText('u4', 4, 'トリートメント相談');
  await f.registerMenu('u5', 5);
  await f.registerMenu('u-too-long', 6, 'long');
  await f.registerMenu('u6', 7);
  await f.registerFreeText('other-tenant', 0, '別店舗', 'salon-b');

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: f.getStore,
    now: f.now,
    env: defaultLiffEnv,
    limit: 3,
    push: async (...args) => {
      pushed.push(args);
      // u2 fails delivery in batch 1; must still not be re-notified in batch 2.
      if (args[1] === 'u2') throw new Error('blocked');
    },
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);

  // Batch 1 pushes u1, u2 (failed), u3.
  const batch1 = { tenantId, slotId, batchNumber: 1 };
  assert.equal(
    (await notifyApp.request('/internal/refill-notify', { method: 'POST', headers: notifyHeaders(batch1) })).status,
    204,
  );
  assert.deepEqual(pushed.map(([, user]) => user), ['u1', 'u2', 'u3']);

  const enqueuedBatches = [];
  const triggerNextBatch = createNextRefillBatchTrigger({
    getStore: f.getStore,
    now: f.now,
    enqueue: async (task) => {
      enqueuedBatches.push(task);
      const res = await notifyApp.request('/internal/refill-notify', {
        method: 'POST',
        headers: notifyHeaders(task),
      });
      assert.equal(res.status, 204);
    },
  });

  // u1 and u3 apply; while u1 is reviewing, next batch trigger must be skipped.
  const sub1 = await f.store.submitApplication(tenantId, {
    applicationId: 'app-1', slotId, userId: 'u1',
    customerName: 'Customer One', visitType: 'new', freeTextMenu: '前髪カット',
  });
  assert.equal(sub1.status, 'submitted');
  assert.equal(sub1.promotedToReview, true);
  const sub3 = await f.store.submitApplication(tenantId, {
    applicationId: 'app-3', slotId, userId: 'u3',
    customerName: 'Customer Three', visitType: 'returning', menuId, menuName: 'カット',
  });
  assert.equal(sub3.status, 'submitted');
  assert.equal(sub3.promotedToReview, false);

  assert.deepEqual(await triggerNextBatch({ tenantId, slotId }), {
    status: 'skipped', reason: 'has_active_application',
  });

  // Staff rejects u1 -> u3 is promoted (not exhausted yet).
  const rej1 = await f.store.rejectApplication(tenantId, { slotId, applicationId: 'app-1' });
  assert.equal(rej1.status, 'rejected');
  assert.equal(rej1.exhausted, false);
  assert.equal(rej1.nextApplication.id, 'app-3');

  // Staff rejects u3 -> all applicants exhausted -> trigger next batch (batch 2).
  const rej3 = await f.store.rejectApplication(tenantId, { slotId, applicationId: 'app-3' });
  assert.equal(rej3.status, 'rejected');
  assert.equal(rej3.exhausted, true);

  assert.deepEqual(await triggerNextBatch({ tenantId, slotId }), { status: 'enqueued', batchNumber: 2 });
  assert.deepEqual(enqueuedBatches, [{ tenantId, slotId, batchNumber: 2 }]);
  assert.deepEqual(pushed.slice(3).map(([, user]) => user), ['u4', 'u5', 'u6']);
  const batch2Btn = pushed[3][2][0].contents.body.contents.find((item) => item.type === 'button');
  assert.deepEqual(batch2Btn.action, {
    type: 'uri',
    label: 'この枠に応募する',
    uri: `https://liff.line.me/${salonALiffId}?view=apply&slotId=${slotId}`,
  });
  // Distinct retry keys across batches and zero duplicates across all notified/failed users.
  assert.equal(new Set(pushed.map(([, user]) => user)).size, 6);

  // Batch 2 applicant u4 applies and times out -> exhausted, no more unnotified recipients remain.
  const sub4 = await f.store.submitApplication(tenantId, {
    applicationId: 'app-4', slotId, userId: 'u4',
    customerName: 'Customer Four', visitType: 'new', freeTextMenu: 'トリートメント相談',
  });
  assert.equal(sub4.status, 'submitted');
  f.setNow(new Date(sub4.application.reviewDeadlineAt.getTime()));

  const timeoutProcessor = createApplicationTimeoutProcessor({
    getStore: f.getStore,
    enqueueNextBatch: triggerNextBatch,
  });
  const timeoutRes = await timeoutProcessor({ tenantId, slotId, applicationId: 'app-4' });
  assert.equal(timeoutRes.status, 'timed_out');
  assert.equal(timeoutRes.exhausted, true);
  assert.deepEqual(await triggerNextBatch({ tenantId, slotId }), { status: 'no_more_recipients' });
  assert.equal(pushed.length, 6);
});

test('skips refill dispatch for blocked, closed, reserved, or sub-60-minute slots', async () => {
  // 1 ms below 60 min lead time
  const soon = await fixture(3_600_000 - 1);
  await soon.registerFreeText('u1', 1, '相談');
  const notifySoon = createWaitlistRefill({
    getStore: soon.getStore, now: soon.now, env: defaultLiffEnv, push: () => assert.fail('unexpected push below lead time'),
  });
  await notifySoon({ tenantId, slotId });
  assert.equal(await soon.store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId })), undefined);

  // Blocked slot
  const blocked = await fixture();
  await blocked.registerMenu('u1', 1);
  await blocked.store.setSlotBlocked(tenantId, slotId, true);
  const notifyBlocked = createWaitlistRefill({
    getStore: blocked.getStore, now: blocked.now, env: defaultLiffEnv, push: () => assert.fail('blocked slot must not push'),
  });
  await notifyBlocked({ tenantId, slotId });
  assert.equal(await blocked.store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId })), undefined);

  // Closed slot
  const closed = await fixture();
  await closed.registerMenu('u1', 1);
  await closed.store.closeSlot(tenantId, { slotId, reason: 'staff_cancelled' });
  const notifyClosed = createWaitlistRefill({
    getStore: closed.getStore, now: closed.now, env: defaultLiffEnv, push: () => assert.fail('closed slot must not push'),
  });
  await notifyClosed({ tenantId, slotId });
  assert.equal(await closed.store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId })), undefined);
});

test('enqueues refill-notify, application-timeout (configurable default 30m), and slot-auto-close (1h before) tasks', async (t) => {
  withTaskEnv(t, { APPLICATION_TIMEOUT_MINUTES: undefined });
  const send = t.mock.method(CloudTasksClient.prototype, 'createTask', async () => [{}]);

  // 1. enqueueRefillNotify for slot batch 1
  const slotTask = { tenantId, slotId };
  await enqueueRefillNotify(slotTask);
  assert.equal(refillTaskId(slotTask), refillTaskId({ tenantId, slotId, batchNumber: 1 }));
  assert.notEqual(refillTaskId(slotTask), refillTaskId({ tenantId, slotId, batchNumber: 2 }));
  assert.notEqual(refillTaskId(slotTask), refillTaskId({ tenantId: 'salon-b', slotId }));
  assert.notEqual(refillTaskId(slotTask), refillTaskId({ tenantId, slotId: 'second-slot' }));
  {
    const { parent, task } = send.mock.calls[0].arguments[0];
    assert.equal(parent, 'projects/fixture-project/locations/asia-northeast1/queues/fixture');
    assert.equal(task.name, `${parent}/tasks/${refillTaskId(slotTask)}`);
    assert.equal(task.scheduleTime, undefined);
    assert.deepEqual(task.httpRequest, {
      httpMethod: 'POST',
      url: 'https://fixture.run.app/internal/refill-notify',
      headers: {
        'X-Refill-Tenant': tenantId,
        'X-Refill-Slot-Id': slotId,
        'X-Refill-Batch': '1',
      },
      oidcToken: { audience: 'https://fixture.run.app', serviceAccountEmail: 'dispatch@fixture.invalid' },
    });
  }

  // 2. enqueueApplicationTimeout default 30 min
  assert.equal(resolveApplicationTimeoutMinutes(undefined, {}), DEFAULT_APPLICATION_TIMEOUT_MINUTES);
  assert.equal(DEFAULT_APPLICATION_TIMEOUT_MINUTES, 30);
  const timeoutTask = { tenantId, slotId, applicationId: 'app-1' };
  await enqueueApplicationTimeout({ ...timeoutTask, now: baseNow });
  {
    const { parent, task } = send.mock.calls[1].arguments[0];
    const expectedMs = baseNow.getTime() + 30 * 60_000;
    assert.equal(task.name, `${parent}/tasks/${applicationTimeoutTaskId(timeoutTask)}`);
    assert.deepEqual(task.scheduleTime, { seconds: Math.floor(expectedMs / 1000), nanos: 0 });
    assert.deepEqual(task.httpRequest, {
      httpMethod: 'POST',
      url: 'https://fixture.run.app/internal/application-timeout',
      headers: {
        'X-Refill-Tenant': tenantId,
        'X-Refill-Slot-Id': slotId,
        'X-Refill-Application-Id': 'app-1',
      },
      oidcToken: { audience: 'https://fixture.run.app', serviceAccountEmail: 'dispatch@fixture.invalid' },
    });
  }

  // 3. enqueueApplicationTimeout honors APPLICATION_TIMEOUT_MINUTES env var
  process.env.APPLICATION_TIMEOUT_MINUTES = '15';
  assert.equal(resolveApplicationTimeoutMinutes(), 15);
  await enqueueApplicationTimeout({ ...timeoutTask, applicationId: 'app-env', now: baseNow });
  {
    const { task } = send.mock.calls[2].arguments[0];
    const expectedMs = baseNow.getTime() + 15 * 60_000;
    assert.deepEqual(task.scheduleTime, { seconds: Math.floor(expectedMs / 1000), nanos: 0 });
  }
  for (const invalid of ['0', '-5', '15.5', 'abc']) {
    assert.throws(() => resolveApplicationTimeoutMinutes(undefined, { APPLICATION_TIMEOUT_MINUTES: invalid }));
  }

  // 4. enqueueApplicationTimeout explicit scheduleTime
  const explicitDeadline = new Date('2026-01-01T15:12:34.500Z');
  await enqueueApplicationTimeout({ ...timeoutTask, applicationId: 'app-explicit', scheduleTime: explicitDeadline });
  {
    const { task } = send.mock.calls[3].arguments[0];
    assert.deepEqual(task.scheduleTime, {
      seconds: Math.floor(explicitDeadline.getTime() / 1000),
      nanos: 500_000_000,
    });
  }

  // 5. enqueueSlotAutoClose schedules 1 hour (REFILL_LEAD_MINUTES) before startAt
  assert.equal(REFILL_LEAD_MINUTES, 60);
  const startAt = new Date('2026-01-02T05:00:00Z');
  assert.deepEqual(slotAutoCloseAt(startAt), new Date('2026-01-02T04:00:00Z'));
  await enqueueSlotAutoClose({ tenantId, slotId, startAt });
  {
    const { parent, task } = send.mock.calls[4].arguments[0];
    const closeMs = startAt.getTime() - 60 * 60_000;
    assert.equal(task.name, `${parent}/tasks/${slotAutoCloseTaskId({ tenantId, slotId })}`);
    assert.deepEqual(task.scheduleTime, { seconds: Math.floor(closeMs / 1000), nanos: 0 });
    assert.deepEqual(task.httpRequest, {
      httpMethod: 'POST',
      url: 'https://fixture.run.app/internal/slot-auto-close',
      headers: {
        'X-Refill-Tenant': tenantId,
        'X-Refill-Slot-Id': slotId,
      },
      oidcToken: { audience: 'https://fixture.run.app', serviceAccountEmail: 'dispatch@fixture.invalid' },
    });
  }

  // Duplicate ALREADY_EXISTS (code 6) is accepted idempotently; other codes reject.
  send.mock.mockImplementation(async () => { throw Object.assign(new Error(), { code: 6 }); });
  await enqueueRefillNotify(slotTask);
  await enqueueApplicationTimeout({ ...timeoutTask, now: baseNow });
  await enqueueSlotAutoClose({ tenantId, slotId, startAt });

  send.mock.mockImplementation(async () => { throw Object.assign(new Error(), { code: 7 }); });
  await assert.rejects(enqueueRefillNotify(slotTask), { code: 7 });
  await assert.rejects(enqueueApplicationTimeout({ ...timeoutTask, now: baseNow }), { code: 7 });
  await assert.rejects(enqueueSlotAutoClose({ tenantId, slotId, startAt }), { code: 7 });
});

test('internal routes verify every required header and reject malformed or mismatched identities', async () => {
  // 1. /internal/refill-notify
  const refillCalls = [];
  const refillApp = createRefillNotifyHandler(queue, async (input) => { refillCalls.push(input); });
  const refillTask = { tenantId, slotId, batchNumber: 2 };
  const validRefill = notifyHeaders(refillTask);
  const reqRefill = (headers) => refillApp.request('/internal/refill-notify', { method: 'POST', headers });
  for (const key of Object.keys(validRefill)) {
    const missing = { ...validRefill };
    delete missing[key];
    assert.equal((await reqRefill(missing)).status, 400);
    assert.equal((await reqRefill({ ...validRefill, [key]: '%' })).status, 400);
  }
  for (const badBatch of ['0', '-1', '1.5', '01', 'abc']) {
    assert.equal((await reqRefill({ ...validRefill, 'X-Refill-Batch': badBatch })).status, 400);
  }
  assert.deepEqual(refillCalls, []);
  assert.equal((await reqRefill(validRefill)).status, 204);
  // Also accepts slot-origin batch 1 without X-Refill-Batch header.
  assert.equal((await reqRefill(notifyHeaders({ tenantId, slotId }, { includeBatch: false }))).status, 204);
  assert.deepEqual(refillCalls, [
    { tenantId, slotId, batchNumber: 2 },
    { tenantId, slotId, batchNumber: 1 },
  ]);

  // 2. /internal/application-timeout
  const timeoutCalls = [];
  const timeoutApp = createApplicationTimeoutHandler(queue, async (input) => { timeoutCalls.push(input); });
  const timeoutTask = { tenantId, slotId, applicationId: 'app-1' };
  const validTimeout = timeoutHeaders(timeoutTask);
  const reqTimeout = (headers) => timeoutApp.request('/internal/application-timeout', { method: 'POST', headers });
  for (const key of Object.keys(validTimeout)) {
    const missing = { ...validTimeout };
    delete missing[key];
    assert.equal((await reqTimeout(missing)).status, 400);
    assert.equal((await reqTimeout({ ...validTimeout, [key]: '%' })).status, 400);
  }
  assert.deepEqual(timeoutCalls, []);
  assert.equal((await reqTimeout(validTimeout)).status, 204);
  assert.deepEqual(timeoutCalls, [timeoutTask]);

  // 3. /internal/slot-auto-close
  const closeCalls = [];
  const closeApp = createSlotAutoCloseHandler(queue, async (input) => { closeCalls.push(input); });
  const closeTask = { tenantId, slotId };
  const validClose = autoCloseHeaders(closeTask);
  const reqClose = (headers) => closeApp.request('/internal/slot-auto-close', { method: 'POST', headers });
  for (const key of Object.keys(validClose)) {
    const missing = { ...validClose };
    delete missing[key];
    assert.equal((await reqClose(missing)).status, 400);
    assert.equal((await reqClose({ ...validClose, [key]: '%' })).status, 400);
  }
  assert.deepEqual(closeCalls, []);
  assert.equal((await reqClose(validClose)).status, 204);
  assert.deepEqual(closeCalls, [closeTask]);
});

test('POST /internal/application-timeout handles not_due retry (503), promotion, next-timeout scheduling, and idempotent 204', async () => {
  const f = await fixture(4 * 3_600_000);
  const sub1 = await f.store.submitApplication(tenantId, {
    applicationId: 'app-1', slotId, userId: 'u1',
    customerName: 'First Applicant', visitType: 'new', freeTextMenu: 'カット',
    reviewTimeoutMinutes: 20,
  });
  const sub2 = await f.store.submitApplication(tenantId, {
    applicationId: 'app-2', slotId, userId: 'u2',
    customerName: 'Second Applicant', visitType: 'returning', menuId, menuName: 'カット',
    reviewTimeoutMinutes: 20,
  });
  assert.equal(sub1.status, 'submitted');
  assert.equal(sub2.status, 'submitted');

  const scheduledTimeouts = [];
  const promotions = [];
  const processor = createApplicationTimeoutProcessor({
    getStore: f.getStore,
    timeoutMinutes: 20,
    enqueueTimeout: async (input) => { scheduledTimeouts.push(input); },
    onPromoted: async (event) => { promotions.push(event); },
  });
  const app = createApplicationTimeoutHandler(queue, processor);
  const task1 = { tenantId, slotId, applicationId: 'app-1' };
  const deliver1 = () => app.request('/internal/application-timeout', {
    method: 'POST',
    headers: timeoutHeaders(task1),
  });

  // 1 ms before reviewDeadlineAt -> 503 retry without mutating state.
  f.setNow(new Date(sub1.application.reviewDeadlineAt.getTime() - 1));
  assert.equal((await deliver1()).status, 503);
  assert.equal((await f.store.getApplication(tenantId, 'app-1')).status, 'reviewing');
  assert.equal(scheduledTimeouts.length, 0);

  // At reviewDeadlineAt -> times out app-1, promotes app-2, enqueues next timeout, returns 204.
  f.setNow(new Date(sub1.application.reviewDeadlineAt.getTime()));
  assert.equal((await deliver1()).status, 204);
  assert.equal((await f.store.getApplication(tenantId, 'app-1')).status, 'timed_out');
  const app2 = await f.store.getApplication(tenantId, 'app-2');
  assert.equal(app2.status, 'reviewing');
  assert.deepEqual(scheduledTimeouts, [{
    tenantId,
    slotId,
    applicationId: 'app-2',
    scheduleTime: app2.reviewDeadlineAt,
  }]);
  assert.equal(promotions.length, 1);
  assert.equal(promotions[0].nextApplication.id, 'app-2');

  // Repeated delivery of already timed-out application is idempotent (204, no duplicate enqueue).
  assert.equal((await deliver1()).status, 204);
  assert.equal(scheduledTimeouts.length, 1);
  assert.equal(promotions.length, 1);

  // Missing application is also idempotent (204).
  const missingTask = { tenantId, slotId, applicationId: 'nonexistent' };
  assert.equal(
    (await app.request('/internal/application-timeout', { method: 'POST', headers: timeoutHeaders(missingTask) })).status,
    204,
  );
});

test('POST /internal/slot-auto-close retries before startAt-1h (503) and idempotently closes slot at 1h before startAt (204)', async () => {
  const f = await fixture(2 * 3_600_000);
  await f.store.submitApplication(tenantId, {
    applicationId: 'app-1', slotId, userId: 'u1',
    customerName: 'Applicant', visitType: 'new', freeTextMenu: 'カット',
  });
  const closedEvents = [];
  const processor = createSlotAutoCloseProcessor({
    getStore: f.getStore,
    now: f.now,
    onAutoClosed: async (event) => { closedEvents.push(event); },
  });
  const app = createSlotAutoCloseHandler(queue, processor);
  const task = { tenantId, slotId };
  const deliver = () => app.request('/internal/slot-auto-close', {
    method: 'POST',
    headers: autoCloseHeaders(task),
  });

  // 1 ms before auto-close deadline (startAt - 1h) -> 503 retry, slot remains open.
  const closeAt = slotAutoCloseAt(f.startAt);
  f.setNow(new Date(closeAt.getTime() - 1));
  assert.equal((await deliver()).status, 503);
  assert.equal((await f.store.getSlot(tenantId, slotId)).status, 'open');
  assert.equal(closedEvents.length, 0);

  // At startAt - 1h -> closes slot with reason auto_closed, closes pending applications, returns 204.
  f.setNow(closeAt);
  assert.equal((await deliver()).status, 204);
  const closedSlot = await f.store.getSlot(tenantId, slotId);
  assert.equal(closedSlot.status, 'closed');
  assert.equal(closedSlot.closedReason, 'auto_closed');
  assert.equal((await f.store.getApplication(tenantId, 'app-1')).status, 'closed');
  assert.equal(closedEvents.length, 1);
  assert.equal(closedEvents[0].applications.length, 1);

  // Repeated delivery is idempotent (204) and does not re-fire onAutoClosed.
  assert.equal((await deliver()).status, 204);
  assert.equal(closedEvents.length, 1);

  // Already-reserved slot is untouched and returns 204 idempotently.
  const futureStart = new Date(closeAt.getTime() + 2 * 3_600_000);
  await f.store.createSlot(tenantId, 'approved-slot', { startAt: futureStart, durationMinutes: 45 });
  const winSub = await f.store.submitApplication(tenantId, {
    applicationId: 'win-app', slotId: 'approved-slot', userId: 'u-win',
    customerName: 'Winner', visitType: 'returning', menuId, menuName: 'カット',
  });
  assert.equal(winSub.status, 'submitted');
  assert.equal((await f.store.approveApplication(tenantId, { slotId: 'approved-slot', applicationId: 'win-app' })).status, 'approved');
  f.setNow(slotAutoCloseAt(futureStart));
  assert.equal(
    (await app.request('/internal/slot-auto-close', {
      method: 'POST',
      headers: autoCloseHeaders({ tenantId, slotId: 'approved-slot' }),
    })).status,
    204,
  );
  assert.equal((await f.store.getSlot(tenantId, 'approved-slot')).status, 'reserved');
  assert.equal(closedEvents.length, 1);

  // Missing slot returns 204 idempotently.
  assert.equal(
    (await app.request('/internal/slot-auto-close', {
      method: 'POST',
      headers: autoCloseHeaders({ tenantId, slotId: 'missing-slot' }),
    })).status,
    204,
  );
});

test('recognizes prior acceptance of a LINE retry key via the Messaging API', async () => {
  const key = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const client = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_A: 'fixture' },
    fetch: async (_, { headers }) => {
      assert.equal(headers['X-Line-Retry-Key'], key);
      return new Response(null, { status: 409, headers: { 'X-Line-Accepted-Request-Id': 'fixture' } });
    },
  });
  await client.pushMessage(tenantId, 'user', [{ type: 'text', text: 'fixture' }], key);
});
