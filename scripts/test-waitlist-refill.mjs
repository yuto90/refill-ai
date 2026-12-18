import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CloudTasksClient } from '@google-cloud/tasks';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { DEFAULT_APPLICATION_TIMEOUT_MINUTES, jstDateString, REFILL_LEAD_MINUTES } from '../dist/data/types.js';
import {
  applicationTimeoutTaskId,
  enqueueApplicationTimeout,
  enqueueRefillEscalation,
  enqueueRefillNotify,
  enqueueSlotAutoClose,
  refillCloudTaskId,
  refillEscalationTaskId,
  refillTaskId,
  resolveApplicationTimeoutMinutes,
  resolveRefillEscalationDelayMinutes,
  slotAutoCloseAt,
  slotAutoCloseTaskId,
} from '../dist/refill-task.js';
import { createLineWorker } from '../dist/routes/line-worker.js';
import {
  createApplicationTimeoutHandler,
  createRefillEscalationHandler,
  createRefillNotifyHandler,
  createSlotAutoCloseHandler,
} from '../dist/routes/refill-notify.js';
import {
  APPLICATION_REVIEW_TIMEOUT_ENV_KEY,
  createApplicationFlow,
  resolveApplicationTimeoutMinutes as resolveFlowApplicationTimeoutMinutes,
} from '../dist/services/application-flow.js';
import { LiffConfigError } from '../dist/services/liff-config.js';
import { createLineMessagingClient, LineMessagingError } from '../dist/services/line-messaging.js';
import * as waitlistRefillModule from '../dist/services/waitlist-refill.js';
import {
  buildRefillApplyUri,
  buildRefillFlexStopUri,
  createApplicationTimeoutProcessor,
  createNextRefillBatchTrigger,
  createRefillEscalationProcessor,
  createSlotAutoCloseProcessor,
  createWaitlistRefill,
  previewSlotRefillRecipients,
} from '../dist/services/waitlist-refill.js';
import {
  findOpenSlotsForDate,
  findOpenSlotsForFlexWaitlist,
  findOpenSlotsForWaitlists,
} from '../dist/services/open-slot-finder.js';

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
    'X-CloudTasks-TaskName': refillCloudTaskId(task),
    'X-Refill-Tenant': task.tenantId,
    'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
  };
  if (includeBatch) {
    headers['X-Refill-Batch'] = String(task.batchNumber ?? 1);
  }
  if (task.resumeTriggerId !== undefined) {
    headers['X-Refill-Resume-Trigger'] = encodeURIComponent(task.resumeTriggerId);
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

function escalateHeaders(task) {
  return {
    'X-CloudTasks-QueueName': queue,
    'X-CloudTasks-TaskName': refillEscalationTaskId(task),
    'X-Refill-Tenant': task.tenantId,
    'X-Refill-Slot-Id': encodeURIComponent(task.slotId),
    'X-Refill-Batch': String(task.batchNumber),
    ...(task.scheduleAtMs !== undefined && {
      'X-Refill-Escalation-At': String(task.scheduleAtMs),
    }),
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

test('prioritizes date-specified waitlists over flex waitlists, immediately notifies flex when date has 0 candidates, and enforces all flex exclusions and 1/day JST limit', async () => {
  // 2026-03-07 is Saturday (holiday). 10:00 JST = 01:00Z -> holiday_morning
  let clock = new Date('2026-03-06T23:00:00Z'); // 2026-03-07 08:00 JST
  const now = () => clock;
  const setNow = (d) => { clock = d instanceof Date ? d : new Date(d); };
  const store = createInMemoryFirestoreAdapter(now);

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createMenu(tenantId, 'perm', { name: 'パーマ', durationMinutes: 90 });

  const sat10 = new Date('2026-03-07T01:00:00Z'); // 2026-03-07 10:00 JST (holiday_morning)
  const sat11 = new Date('2026-03-07T02:00:00Z'); // 2026-03-07 11:00 JST (holiday_morning)
  const sun10 = new Date('2026-03-08T01:00:00Z'); // 2026-03-08 10:00 JST (holiday_morning)
  await store.createSlot(tenantId, 'slot-date-first', { startAt: sat10, durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-flex-only', { startAt: sat11, durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-next-day', { startAt: sun10, durationMinutes: 45 });

  // Date-specified user on 2026-03-07 (also has a flex waitlist! Date notification must NOT count against flex 1/day limit)
  await store.upsertWaitlistProfile(tenantId, 'u-date-1', { customerName: '日付1', visitType: 'new', menuId: 'cut' });
  await store.createWaitlist(tenantId, 'w-date-1', { targetDate: '2026-03-07', userId: 'u-date-1', menuId: 'cut', createdAt: new Date(+clock + 1) });
  await store.saveFlexWaitlist(tenantId, 'u-date-1', ['holiday_morning'], new Date(+clock + 1));

  // User with waiting date waitlist for 2026-03-07 with too-long menu (90m > 45m) + flex waitlist -> MUST be excluded from flex on 2026-03-07
  await store.upsertWaitlistProfile(tenantId, 'u-date-long', { customerName: '長メニュー日付', visitType: 'returning', menuId: 'cut' });
  await store.createWaitlist(tenantId, 'w-date-long', { targetDate: '2026-03-07', userId: 'u-date-long', menuId: 'perm', createdAt: new Date(+clock + 2) });
  await store.saveFlexWaitlist(tenantId, 'u-date-long', ['holiday_morning'], new Date(+clock + 2));

  // Excluded flex candidates:
  // 1) Wrong band (weekday_morning)
  await store.upsertWaitlistProfile(tenantId, 'u-wrong-band', { customerName: 'マス違い', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-wrong-band', ['weekday_morning'], new Date(+clock + 3));
  // 2) Menu duration > slot duration (perm 90m > 45m)
  await store.upsertWaitlistProfile(tenantId, 'u-too-long', { customerName: '所要時間超過', visitType: 'new', menuId: 'perm' });
  await store.saveFlexWaitlist(tenantId, 'u-too-long', ['holiday_morning'], new Date(+clock + 4));
  // 3) No profile in menu store
  await store.saveFlexWaitlist(tenantId, 'u-no-profile', ['holiday_morning'], new Date(+clock + 5));
  // 4) Expired flex waitlist (saved 61 days earlier)
  await store.upsertWaitlistProfile(tenantId, 'u-expired', { customerName: '期限切れ', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-expired', ['holiday_morning'], new Date(+clock - 61 * 24 * 60 * 60 * 1000));
  // 5) Already notified today via flex (2026-03-07 JST)
  await store.upsertWaitlistProfile(tenantId, 'u-already-today', { customerName: '本日案内済', visitType: 'returning', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-already-today', ['holiday_morning'], new Date(+clock + 6));
  await store.markFlexWaitlistNotified(tenantId, 'u-already-today', '2026-03-07', clock);

  // Eligible flex candidates in FIFO order
  await store.upsertWaitlistProfile(tenantId, 'u-flex-1', { customerName: 'ゆる1', visitType: 'returning', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-flex-1', ['holiday_morning'], new Date(+clock + 10));
  await store.upsertWaitlistProfile(tenantId, 'u-flex-2', { customerName: 'ゆる2', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-flex-2', ['holiday_morning'], new Date(+clock + 20));
  await store.upsertWaitlistProfile(tenantId, 'u-flex-3', { customerName: 'ゆる3', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-flex-3', ['holiday_morning'], new Date(+clock + 30));

  const pushed = [];
  const scheduledEscalations = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 2,
    enqueueEscalation: async (task) => { scheduledEscalations.push(task); },
    push: async (tenant, user, messages, key) => { pushed.push({ tenant, user, messages, key }); },
  });

  // Case 1: slot-date-first has 1 date candidate (even though limit=2) -> ONLY u-date-1 gets notified (date card, no flex)
  await notify({ tenantId, slotId: 'slot-date-first', batchNumber: 1 });
  assert.deepEqual(pushed.map((p) => p.user), ['u-date-1']);
  const dateCard = pushed[0].messages[0];
  assert.equal(JSON.stringify(dateCard).includes('ゆる登録'), false);
  assert.equal(JSON.stringify(dateCard).includes('この案内を止める'), false);
  // Date-specified notification must NOT update lastNotifiedJstDate
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-date-1', now())).lastNotifiedJstDate, undefined);
  assert.equal(scheduledEscalations.length, 1);
  assert.equal(scheduledEscalations[0].batchNumber, 1);

  // Case 2: slot-flex-only on 2026-03-07 has 0 date candidates for u-flex-1/2/3 — cancel u-date-1's date waitlist first
  // so 2026-03-07 has 0 eligible date candidates (u-date-long still has a waiting 90m date waitlist so it's excluded from flex!)
  await store.cancelWaitlist(tenantId, { waitlistId: 'w-date-1', userId: 'u-date-1' });
  await notify({ tenantId, slotId: 'slot-flex-only', batchNumber: 1 });
  // u-date-1 was notified via DATE earlier today (NOT flex!), and cancelled date waitlist -> eligible for flex today!
  // Plus u-flex-1 (limit=2). u-date-long, u-wrong-band, u-too-long, u-no-profile, u-expired, u-already-today all excluded!
  assert.deepEqual(pushed.slice(1).map((p) => p.user), ['u-date-1', 'u-flex-1']);

  const flexCard = pushed[2].messages[0];
  assert.equal(flexCard.type, 'flex');
  assert.match(JSON.stringify(flexCard), /ゆる登録（土日祝 午前）からのご案内です/);
  const buttons = flexCard.contents.body.contents.filter((item) => item.type === 'button').map((item) => item.action);
  assert.deepEqual(buttons, [
    {
      type: 'uri',
      label: 'この枠に応募する',
      uri: `https://liff.line.me/${salonALiffId}?view=apply&slotId=slot-flex-only`,
    },
    {
      type: 'uri',
      label: 'この案内を止める',
      uri: buildRefillFlexStopUri(tenantId, defaultLiffEnv),
    },
  ]);
  assert.equal(buttons[1].uri, `https://liff.line.me/${salonALiffId}?flex=stop`);

  // Dispatch metadata and 1/day JST lastNotifiedJstDate recorded
  const flexDispatch = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-flex-only', batchNumber: 1 }));
  assert.equal(flexDispatch.source, 'flex');
  assert.equal(flexDispatch.band, 'holiday_morning');
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-flex-1', now())).lastNotifiedJstDate, '2026-03-07');

  // Case 3: Another slot opens on the SAME JST day (2026-03-07) -> u-date-1 and u-flex-1 skipped (1/day limit), u-flex-2 and u-flex-3 get notified!
  await store.createSlot(tenantId, 'slot-same-day-2', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });
  await notify({ tenantId, slotId: 'slot-same-day-2', batchNumber: 1 });
  assert.deepEqual(pushed.slice(3).map((p) => p.user), ['u-flex-2', 'u-flex-3']);

  // Case 4: Next JST day (2026-03-08 08:00 JST = 2026-03-07T23:00:00Z) -> u-already-today & u-date-1 can be notified again!
  setNow('2026-03-07T23:00:00Z');
  await notify({ tenantId, slotId: 'slot-next-day', batchNumber: 1 });
  assert.deepEqual(pushed.slice(5).map((p) => p.user), ['u-date-1', 'u-date-long']);

  // Case 5: Free-text store (0 menus) sends flex waitlist without menu duration filter
  const freeTenant = 'salon-free';
  const freeStore = createInMemoryFirestoreAdapter(now);
  await freeStore.createSlot(freeTenant, 'slot-free-1', { startAt: sun10, durationMinutes: 15 });
  await freeStore.upsertWaitlistProfile(freeTenant, 'u-free-flex', {
    customerName: '自由ゆる',
    visitType: 'new',
    freeTextMenu: '前髪カット相談',
  });
  await freeStore.saveFlexWaitlist(freeTenant, 'u-free-flex', ['holiday_morning'], now());
  const freePushed = [];
  const freeNotify = createWaitlistRefill({
    getStore: () => freeStore,
    now,
    env: { LINE_TENANT_LIFF_ID_SALON_FREE: '2000000009-FreeLiff' },
    push: async (_t, user, messages) => { freePushed.push({ user, messages }); },
  });
  await freeNotify({ tenantId: freeTenant, slotId: 'slot-free-1', batchNumber: 1 });
  assert.deepEqual(freePushed.map((p) => p.user), ['u-free-flex']);
  assert.match(JSON.stringify(freePushed[0].messages[0]), /前髪カット相談/);
  assert.match(JSON.stringify(freePushed[0].messages[0]), /ゆる登録（土日祝 午前）からのご案内です/);
});

test('30-minute no-response escalation advances date batches then flex batches idempotently and skips on active app, fill, cancel, or deadline', async (t) => {
  withTaskEnv(t, { APPLICATION_REVIEW_TIMEOUT_MINUTES: undefined, APPLICATION_TIMEOUT_MINUTES: undefined });
  const send = t.mock.method(CloudTasksClient.prototype, 'createTask', async () => [{}]);

  // Enqueue escalation task checks env precedence (APPLICATION_REVIEW_TIMEOUT_MINUTES > APPLICATION_TIMEOUT_MINUTES > default 30)
  assert.equal(resolveRefillEscalationDelayMinutes(undefined, {}), 30);
  assert.equal(resolveRefillEscalationDelayMinutes(undefined, { APPLICATION_TIMEOUT_MINUTES: '20' }), 20);
  assert.equal(
    resolveRefillEscalationDelayMinutes(undefined, {
      APPLICATION_REVIEW_TIMEOUT_MINUTES: '10',
      APPLICATION_TIMEOUT_MINUTES: '20',
    }),
    10,
  );
  assert.throws(() => resolveRefillEscalationDelayMinutes(0));
  assert.throws(() => resolveRefillEscalationDelayMinutes(undefined, { APPLICATION_REVIEW_TIMEOUT_MINUTES: 'abc' }));

  const escTask = { tenantId, slotId: 'slot-esc', batchNumber: 1 };
  await enqueueRefillEscalation({ ...escTask, now: baseNow });
  {
    const { parent, task } = send.mock.calls[0].arguments[0];
    const expectedMs = baseNow.getTime() + 30 * 60_000;
    assert.equal(task.name, `${parent}/tasks/${refillEscalationTaskId(escTask)}`);
    assert.deepEqual(task.scheduleTime, { seconds: Math.floor(expectedMs / 1000), nanos: 0 });
    assert.deepEqual(task.httpRequest, {
      httpMethod: 'POST',
      url: 'https://fixture.run.app/internal/refill-escalate',
      headers: {
        'X-Refill-Tenant': tenantId,
        'X-Refill-Slot-Id': 'slot-esc',
        'X-Refill-Batch': '1',
      },
      oidcToken: { audience: 'https://fixture.run.app', serviceAccountEmail: 'dispatch@fixture.invalid' },
    });
  }
  send.mock.mockImplementation(async () => { throw Object.assign(new Error(), { code: 6 }); });
  await enqueueRefillEscalation({ ...escTask, now: baseNow });

  // /internal/refill-escalate header verification
  const escCalls = [];
  const escVerifyApp = createRefillEscalationHandler(queue, async (input) => { escCalls.push(input); });
  const validEscHeaders = escalateHeaders(escTask);
  for (const key of Object.keys(validEscHeaders)) {
    const missing = { ...validEscHeaders };
    delete missing[key];
    assert.equal((await escVerifyApp.request('/internal/refill-escalate', { method: 'POST', headers: missing })).status, 400);
    assert.equal((await escVerifyApp.request('/internal/refill-escalate', { method: 'POST', headers: { ...validEscHeaders, [key]: '%' } })).status, 400);
  }
  assert.equal((await escVerifyApp.request('/internal/refill-escalate', { method: 'POST', headers: validEscHeaders })).status, 204);
  assert.deepEqual(escCalls, [escTask]);

  // Full phased escalation flow: 2 date candidates (limit=1) -> 2 flex candidates (limit=1)
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const setNow = (d) => { clock = d instanceof Date ? d : new Date(d); };
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  const startAt = new Date('2026-03-07T02:50:00Z'); // Sat 11:50 JST (holiday_morning, 2h50m ahead)
  await store.createSlot(tenantId, 'slot-esc', { startAt, durationMinutes: 45 });

  await store.createWaitlist(tenantId, 'w-d1', { targetDate: '2026-03-07', userId: 'u-d1', menuId: 'cut', createdAt: new Date(+clock + 1) });
  await store.createWaitlist(tenantId, 'w-d2', { targetDate: '2026-03-07', userId: 'u-d2', menuId: 'cut', createdAt: new Date(+clock + 2) });
  await store.upsertWaitlistProfile(tenantId, 'u-f1', { customerName: 'ゆる1', visitType: 'new', menuId: 'cut' });
  await store.upsertWaitlistProfile(tenantId, 'u-f2', { customerName: 'ゆる2', visitType: 'returning', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-f1', ['holiday_morning'], new Date(+clock + 3));
  await store.saveFlexWaitlist(tenantId, 'u-f2', ['holiday_morning'], new Date(+clock + 4));

  const pushed = [];
  const enqueuedRefills = [];
  const enqueuedEscalations = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    escalationDelayMinutes: 30,
    enqueueEscalation: async (task) => { enqueuedEscalations.push(task); },
    push: async (_t, user, messages) => { pushed.push({ user, messages }); },
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedRefills.push(task); },
  });
  const escApp = createRefillEscalationHandler(queue, escalate);

  // Batch 1 -> u-d1 (date), schedules escalation 1 for +30m
  await notify({ tenantId, slotId: 'slot-esc', batchNumber: 1 });
  assert.deepEqual(pushed.map((p) => p.user), ['u-d1']);
  assert.equal(enqueuedEscalations.length, 1);

  // 1 ms before 30m -> 503 not_due
  setNow(new Date(enqueuedEscalations[0].scheduleTime.getTime() - 1));
  assert.equal((await escApp.request('/internal/refill-escalate', { method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-esc', batchNumber: 1 }) })).status, 503);
  assert.equal(enqueuedRefills.length, 0);

  // At +30m -> escalates batch 1 -> enqueues batch 2 (still date-specified priority!)
  setNow(enqueuedEscalations[0].scheduleTime);
  assert.equal((await escApp.request('/internal/refill-escalate', { method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-esc', batchNumber: 1 }) })).status, 204);
  assert.deepEqual(enqueuedRefills, [{ tenantId, slotId: 'slot-esc', batchNumber: 2 }]);

  // Execute batch 2 -> u-d2 (date), schedules escalation 2
  await notify(enqueuedRefills[0]);
  assert.deepEqual(pushed.map((p) => p.user), ['u-d1', 'u-d2']);
  assert.equal(enqueuedEscalations.length, 2);

  // Duplicate retry of batch 1 escalation after batch 2 exists -> idempotent 204, does NOT enqueue batch 3!
  assert.equal((await escApp.request('/internal/refill-escalate', { method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-esc', batchNumber: 1 }) })).status, 204);
  assert.equal(enqueuedRefills.length, 1);

  // At +60m -> escalates batch 2 -> date exhausted, transitions to batch 3 (flex u-f1!)
  setNow(enqueuedEscalations[1].scheduleTime);
  assert.equal((await escApp.request('/internal/refill-escalate', { method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-esc', batchNumber: 2 }) })).status, 204);
  assert.deepEqual(enqueuedRefills[1], { tenantId, slotId: 'slot-esc', batchNumber: 3 });
  await notify(enqueuedRefills[1]);
  assert.deepEqual(pushed.map((p) => p.user), ['u-d1', 'u-d2', 'u-f1']);
  assert.match(JSON.stringify(pushed[2].messages[0]), /ゆる登録（土日祝 午前）からのご案内です/);
  assert.equal(enqueuedEscalations.length, 3);

  // At +90m -> escalates batch 3 -> next flex batch 4 (u-f2)
  setNow(enqueuedEscalations[2].scheduleTime);
  assert.equal((await escApp.request('/internal/refill-escalate', { method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-esc', batchNumber: 3 }) })).status, 204);
  await notify(enqueuedRefills[2]);
  assert.deepEqual(pushed.map((p) => p.user), ['u-d1', 'u-d2', 'u-f1', 'u-f2']);

  // Guard checks: active application, closed/reserved slot, and past 1h deadline all skip escalation
  // Use Sunday 2026-03-08 14:00 JST (holiday_afternoon, no date waitlists on 2026-03-08) so batch 1 goes directly to u-f3
  await store.createSlot(tenantId, 'slot-guard', { startAt: new Date('2026-03-08T05:00:00Z'), durationMinutes: 45 });
  await store.upsertWaitlistProfile(tenantId, 'u-f3', { customerName: 'ゆる3', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-f3', ['holiday_afternoon'], clock);
  await store.upsertWaitlistProfile(tenantId, 'u-f4', { customerName: 'ゆる4', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-f4', ['holiday_afternoon'], new Date(+clock + 10));
  await notify({ tenantId, slotId: 'slot-guard', batchNumber: 1 });
  // u-f3 applies -> reviewing
  await store.submitApplication(tenantId, {
    applicationId: 'app-guard',
    slotId: 'slot-guard',
    userId: 'u-f3',
    customerName: 'ゆる3',
    visitType: 'new',
    menuId: 'cut',
  });
  setNow(new Date(+clock + 31 * 60_000));
  assert.deepEqual(
    await escalate({ tenantId, slotId: 'slot-guard', batchNumber: 1 }),
    { status: 'skipped', reason: 'has_active_application' },
  );

  // Even after u-f3 is rejected (and its exhaustion next-batch trigger was already handled),
  // batch 1 had an application -> batch_has_application
  await store.rejectApplication(tenantId, { slotId: 'slot-guard', applicationId: 'app-guard' });
  await store.clearSlotNextBatchPending(tenantId, 'slot-guard', 'app-guard');
  assert.deepEqual(
    await escalate({ tenantId, slotId: 'slot-guard', batchNumber: 1 }),
    { status: 'skipped', reason: 'batch_has_application' },
  );
  // Meanwhile triggerNextBatch transitions naturally from exhausted applicants to u-f4!
  const triggerNext = createNextRefillBatchTrigger({
    getStore: () => store,
    now,
    enqueue: async (task) => { enqueuedRefills.push(task); },
  });
  assert.deepEqual(await triggerNext({ tenantId, slotId: 'slot-guard' }), { status: 'enqueued', batchNumber: 2 });

  // Closed slot skips
  await store.closeSlot(tenantId, { slotId: 'slot-guard', reason: 'staff_cancelled' });
  assert.deepEqual(
    await escalate({ tenantId, slotId: 'slot-guard', batchNumber: 2 }),
    { status: 'skipped', reason: 'slot_not_open' },
  );

  // Past 1h lead time skips
  await store.createSlot(tenantId, 'slot-deadline', { startAt: new Date('2026-03-07T06:00:00Z'), durationMinutes: 45 });
  await store.acquireRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-deadline', batchNumber: 1 }), {
    slotId: 'slot-deadline',
    batchNumber: 1,
    recipients: [{ userId: 'u-d1', menuId: 'cut', menuName: 'カット', source: 'date' }],
  });
  setNow(new Date('2026-03-07T05:00:01Z')); // 59m59s before start -> too_close
  assert.deepEqual(
    await escalate({ tenantId, slotId: 'slot-deadline', batchNumber: 1 }),
    { status: 'skipped', reason: 'too_close' },
  );
});

test('logs PII-free errors when escalation scheduling or flex stop URI resolution fails', async () => {
  const clock = new Date('2026-03-07T00:00:00Z');
  const store = createInMemoryFirestoreAdapter(() => clock);
  await store.createSlot(tenantId, 'slot-err', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 30 });
  await store.upsertWaitlistProfile(tenantId, 'U_SECRET_999', {
    customerName: '秘匿 太郎',
    visitType: 'new',
    freeTextMenu: '秘匿メニュー',
  });
  await store.saveFlexWaitlist(tenantId, 'U_SECRET_999', ['holiday_morning'], clock);

  const logs = [];
  const pushed = [];
  let failEscalation = true;
  const scheduledEscalations = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now: () => clock,
    env: defaultLiffEnv,
    resolveFlexStopUri: () => { throw new Error('U_SECRET_999 秘匿 太郎'); },
    enqueueEscalation: async (task) => {
      if (failEscalation) throw new Error('U_SECRET_999 秘匿 太郎');
      scheduledEscalations.push(task);
    },
    logError: (msg) => { logs.push(msg); },
    push: async (_t, user, messages) => { pushed.push({ user, messages }); },
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);

  // First attempt: LINE push succeeds, escalation enqueue fails -> HTTP 503 retry, escalationPending=true, PII-free logs
  const res1 = await notifyApp.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-err', batchNumber: 1 }),
  });
  assert.equal(res1.status, 503);
  assert.equal(pushed.length, 1);
  assert.equal(logs.length, 2);
  for (const log of logs) {
    assert.equal(log.includes('U_SECRET_999'), false);
    assert.equal(log.includes('秘匿'), false);
  }
  const pendingDispatch = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-err', batchNumber: 1 }));
  assert.equal(pendingDispatch.escalationPending, true);
  assert.equal(pendingDispatch.escalationTaskId, refillEscalationTaskId({ tenantId, slotId: 'slot-err', batchNumber: 1 }));
  assert.ok(pendingDispatch.escalationScheduleAt instanceof Date);

  // Retry after Cloud Tasks recovers -> returns 204, DOES NOT re-push LINE, re-enqueues identical escalation task, clears escalationPending
  failEscalation = false;
  const res2 = await notifyApp.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-err', batchNumber: 1 }),
  });
  assert.equal(res2.status, 204);
  assert.equal(pushed.length, 1, 'LINE push must NOT be re-sent on escalation retry');
  assert.equal(scheduledEscalations.length, 1);
  assert.equal(scheduledEscalations[0].batchNumber, 1);
  assert.deepEqual(scheduledEscalations[0].scheduleTime, pendingDispatch.escalationScheduleAt);
  const completedDispatch = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-err', batchNumber: 1 }));
  assert.equal(completedDispatch.escalationPending, false);

  // Third duplicate delivery -> idempotent 204, no extra LINE push and no extra escalation enqueue
  const res3 = await notifyApp.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-err', batchNumber: 1 }),
  });
  assert.equal(res3.status, 204);
  assert.equal(pushed.length, 1);
  assert.equal(scheduledEscalations.length, 1);
});

test('suppresses batch dispatch when an application arrives before delivery and resumes cleanly with fresh batchNumber after rejection', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const setNow = (d) => { clock = d instanceof Date ? d : new Date(d); };
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-race-app', {
    startAt: new Date('2026-03-07T02:30:00Z'), // Sat 11:30 JST (holiday_morning)
    durationMinutes: 45,
  });

  await store.createWaitlist(tenantId, 'w-d1', { targetDate: '2026-03-07', userId: 'u-d1', menuId: 'cut', createdAt: new Date(+clock + 1) });
  await store.upsertWaitlistProfile(tenantId, 'u-f1', { customerName: 'ゆる1', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-f1', ['holiday_morning'], new Date(+clock + 2));

  const pushed = [];
  const enqueuedRefills = [];
  const enqueuedEscalations = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    escalationDelayMinutes: 30,
    enqueueEscalation: async (task) => { enqueuedEscalations.push(task); },
    push: async (_t, user, messages) => { pushed.push({ user, messages }); },
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedRefills.push(task); },
  });
  const triggerNext = createNextRefillBatchTrigger({
    getStore: () => store,
    now,
    enqueue: async (task) => { enqueuedRefills.push(task); },
  });

  // Batch 1 notifies u-d1
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-race-app', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed.map((p) => p.user), ['u-d1']);

  // At +30m, escalation fires and enqueues batchNumber 2
  setNow(enqueuedEscalations[0].scheduleTime);
  assert.deepEqual(await escalate({ tenantId, slotId: 'slot-race-app', batchNumber: 1 }), {
    status: 'enqueued',
    batchNumber: 2,
  });
  assert.deepEqual(enqueuedRefills, [{ tenantId, slotId: 'slot-race-app', batchNumber: 2 }]);

  // Before batch 2 executes, u-d1 applies -> reviewing!
  const sub = await store.submitApplication(tenantId, {
    applicationId: 'app-interrupt',
    slotId: 'slot-race-app',
    userId: 'u-d1',
    customerName: '日付1',
    visitType: 'new',
    menuId: 'cut',
  });
  assert.equal(sub.status, 'submitted');

  // Batch 2 arrives -> MUST be suppressed (0 pushes sent, no batch-2 dispatch doc created, refillBatchSequence bumped to 2)
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-race-app', batchNumber: 2 }),
  })).status, 204);
  assert.deepEqual(pushed.map((p) => p.user), ['u-d1'], 'must NOT send batch 2 while active application exists');
  assert.equal(
    await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-race-app', batchNumber: 2 })),
    undefined,
  );
  assert.equal((await store.getSlot(tenantId, 'slot-race-app')).refillBatchSequence, 2);

  // Staff rejects u-d1 -> exhausted -> triggerNextBatch allocates fresh batchNumber 3 (avoids batch 2 Cloud Tasks tombstone!)
  const rej = await store.rejectApplication(tenantId, { slotId: 'slot-race-app', applicationId: 'app-interrupt' });
  assert.equal(rej.status, 'rejected');
  assert.equal(rej.exhausted, true);
  assert.deepEqual(await triggerNext({ tenantId, slotId: 'slot-race-app' }), {
    status: 'enqueued',
    batchNumber: 3,
  });

  // Delivering batch 3 now succeeds and notifies u-f1!
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-race-app', batchNumber: 3 }),
  })).status, 204);
  assert.deepEqual(pushed.map((p) => p.user), ['u-d1', 'u-f1']);
});

test('enforces 1/day JST flex limit atomically across concurrent slots and after same-day stop and re-register', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-conc-1', { startAt: new Date('2026-03-07T01:30:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-conc-2', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-rereg', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-race', { customerName: '並行ゆる', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-race', ['holiday_morning'], clock);

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 3,
    push: async (_t, user, messages, key) => { pushed.push({ user, messages, key }); },
  });

  // 1. Two slots dispatched concurrently -> u-race MUST receive only 1 push!
  await Promise.all([
    notify({ tenantId, slotId: 'slot-conc-1', batchNumber: 1 }),
    notify({ tenantId, slotId: 'slot-conc-2', batchNumber: 1 }),
  ]);
  assert.equal(pushed.filter((p) => p.user === 'u-race').length, 1);

  // 2. u-race stops flex waitlist and re-registers on the SAME JST day -> still blocked for today, next candidate gets notified!
  await store.deleteFlexWaitlist(tenantId, 'u-race');
  await store.saveFlexWaitlist(tenantId, 'u-race', ['holiday_morning'], new Date(+clock + 1000));
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-race', now())).lastNotifiedJstDate, undefined);

  await store.upsertWaitlistProfile(tenantId, 'u-fresh', { customerName: '別ゆる', visitType: 'returning', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-fresh', ['holiday_morning'], new Date(+clock + 2000));

  await notify({ tenantId, slotId: 'slot-rereg', batchNumber: 1 });
  assert.deepEqual(pushed.map((p) => p.user), ['u-race', 'u-fresh']);
});

test('does not timer-advance date-specified Batch 2 in date-only stores (0 active flex waitlists at T=30m), while preserving reject/timeout flow', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-date-only', {
    startAt: new Date('2026-03-07T02:30:00Z'), // holiday_morning
    durationMinutes: 45,
  });
  await store.createWaitlist(tenantId, 'w-1', { targetDate: '2026-03-07', userId: 'u-1', menuId: 'cut', createdAt: new Date(+clock + 1) });
  await store.createWaitlist(tenantId, 'w-2', { targetDate: '2026-03-07', userId: 'u-2', menuId: 'cut', createdAt: new Date(+clock + 2) });
  // Even an expired flex waitlist must NOT trigger escalation at T=30m!
  await store.upsertWaitlistProfile(tenantId, 'u-exp', { customerName: '期限切', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-exp', ['holiday_morning'], new Date(+clock - 61 * 24 * 60 * 60 * 1000));

  const pushed = [];
  const escalations = [];
  const enqueuedNext = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    escalationDelayMinutes: 30,
    enqueueEscalation: async (task) => { escalations.push(task); },
    push: async (_t, user) => { pushed.push(user); },
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedNext.push(task); },
  });
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  await notify({ tenantId, slotId: 'slot-date-only', batchNumber: 1 });
  assert.deepEqual(pushed, ['u-1']);
  assert.equal(escalations.length, 1, 'T=0 schedules 30m check so late flex signups before T=30m can be caught');

  // At T=30m with 0 active flex waitlists: escalation skips cleanly with HTTP 204 and sends 0 notifications!
  clock = new Date(clock.getTime() + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-date-only', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(enqueuedNext, [], 'date-only store must NOT timer-advance date Batch 2');
  assert.deepEqual(pushed, ['u-1']);

  // Rejection still triggers Batch 2 cleanly as before!
  await store.submitApplication(tenantId, {
    applicationId: 'app-date-only-1', slotId: 'slot-date-only', userId: 'u-1', customerName: '日付1', visitType: 'new', menuId: 'cut',
  });
  await store.rejectApplication(tenantId, { slotId: 'slot-date-only', applicationId: 'app-date-only-1' });
  const triggerNext = createNextRefillBatchTrigger({ getStore: () => store, now, enqueue: async (task) => { enqueuedNext.push(task); } });
  assert.deepEqual(await triggerNext({ tenantId, slotId: 'slot-date-only', triggerApplicationId: 'app-date-only-1' }), { status: 'enqueued', batchNumber: 2 });
  await notify(enqueuedNext[0]);
  assert.deepEqual(pushed, ['u-1', 'u-2']);
});

test('excludes profiles referencing deactivated long menus even when store has 0 remaining active menus', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);

  // Store initially had only 1 menu (90m), then staff deactivated it (leaving 0 active menus)
  await store.createMenu(tenantId, 'perm-90', { name: '縮毛矯正', durationMinutes: 90, active: true });
  await store.upsertWaitlistProfile(tenantId, 'u-inactive-menu', {
    customerName: '非公開メニュー客',
    visitType: 'returning',
    menuId: 'perm-90',
  });
  await store.saveFlexWaitlist(tenantId, 'u-inactive-menu', ['holiday_morning'], new Date(+clock + 1));

  // Deactivate the only menu
  await store.setMenuActive(tenantId, 'perm-90', false);

  // Also add a user with no profile (must be excluded) and a user with a real free-text profile (must be notified)
  await store.saveFlexWaitlist(tenantId, 'u-no-prof', ['holiday_morning'], new Date(+clock + 2));
  await store.upsertWaitlistProfile(tenantId, 'u-real-free', {
    customerName: '自由記述客',
    visitType: 'new',
    freeTextMenu: '前髪カット相談',
  });
  await store.saveFlexWaitlist(tenantId, 'u-real-free', ['holiday_morning'], new Date(+clock + 3));

  // Staff opens a short 30m slot
  await store.createSlot(tenantId, 'slot-short-30', {
    startAt: new Date('2026-03-07T02:00:00Z'), // holiday_morning
    durationMinutes: 30,
  });

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 3,
    push: async (_t, user, messages) => { pushed.push({ user, messages }); },
  });

  await notify({ tenantId, slotId: 'slot-short-30', batchNumber: 1 });
  assert.deepEqual(pushed.map((p) => p.user), ['u-real-free']);
  assert.match(JSON.stringify(pushed[0].messages[0]), /前髪カット相談/);
});

test('retries transient LINE push failures with 503 and same retry key without re-sending succeeded recipients, and releases daily claim on permanent 4xx failure', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-transient', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-permanent', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });

  for (const [uid, offset] of [['u-ok', 1], ['u-transient', 2], ['u-perm', 3]]) {
    await store.upsertWaitlistProfile(tenantId, uid, { customerName: uid, visitType: 'returning', menuId: 'cut' });
    await store.saveFlexWaitlist(tenantId, uid, ['holiday_morning'], new Date(+clock + offset));
  }

  let failTransient = true;
  const attempts = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 2,
    push: async (_t, user, _messages, key) => {
      attempts.push({ user, key });
      if (user === 'u-transient' && failTransient) {
        throw new LineMessagingError('timeout');
      }
      if (user === 'u-perm') {
        throw new LineMessagingError('http', 403);
      }
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Attempt 1: u-ok succeeds, u-transient times out -> HTTP 503, dispatch NOT completed, daily claim preserved for u-transient
  const res1 = await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-transient', batchNumber: 1 }),
  });
  assert.equal(res1.status, 503);
  assert.deepEqual(attempts.map((a) => a.user), ['u-ok', 'u-transient']);
  const transientKey1 = attempts[1].key;
  const midDispatch = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-transient', batchNumber: 1 }));
  assert.equal(midDispatch.dispatchedAt, undefined);
  assert.deepEqual(midDispatch.notifiedUserIds, ['u-ok']);
  assert.deepEqual(midDispatch.failedUserIds, []);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-transient', '2026-03-07'), true);

  // Attempt 2: recovers -> u-ok NOT re-sent, u-transient retried with EXACT SAME X-Line-Retry-Key -> HTTP 204
  failTransient = false;
  const res2 = await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-transient', batchNumber: 1 }),
  });
  assert.equal(res2.status, 204);
  assert.deepEqual(attempts.map((a) => a.user), ['u-ok', 'u-transient', 'u-transient']);
  assert.equal(attempts[2].key, transientKey1);
  const doneDispatch = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-transient', batchNumber: 1 }));
  assert.ok(doneDispatch.dispatchedAt instanceof Date);
  assert.deepEqual(doneDispatch.notifiedUserIds, ['u-ok', 'u-transient']);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-transient', now())).lastNotifiedJstDate, '2026-03-07');

  // Permanent 403 failure on u-perm -> releases daily claim (does NOT burn daily quota), marks failedUserIds, returns 204
  const resPerm = await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-permanent', batchNumber: 1 }),
  });
  assert.equal(resPerm.status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-perm', '2026-03-07'), false);
  const permDispatch = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-permanent', batchNumber: 1 }));
  assert.deepEqual(permDispatch.failedUserIds, ['u-perm']);
});

test('suppresses send when an application becomes reviewing AFTER lease acquisition and resumes cleanly after rejection', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-post-lease', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-flex-wait', { customerName: 'ゆる待機', visitType: 'returning', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-flex-wait', ['holiday_morning'], clock);

  let injectApplicationAfterLease = true;
  const origAcquire = store.acquireRefillDispatch.bind(store);
  store.acquireRefillDispatch = async (...args) => {
    const acquired = await origAcquire(...args);
    if (injectApplicationAfterLease && typeof acquired === 'object') {
      injectApplicationAfterLease = false;
      await store.submitApplication(tenantId, {
        applicationId: 'app-post-lease',
        slotId: 'slot-post-lease',
        userId: 'u-interrupter',
        customerName: '割り込み客',
        visitType: 'new',
        menuId: 'cut',
      });
    }
    return acquired;
  };
  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 2,
    push: async (_t, user) => { pushed.push(user); },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Batch 1 acquires lease, then u-interrupter submits reviewing app before push -> 0 pushes, unsent dispatch aborted, refillBatchSequence=1
  const res1 = await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-post-lease', batchNumber: 1 }),
  });
  assert.equal(res1.status, 204);
  assert.deepEqual(pushed, []);
  assert.equal(
    await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-post-lease', batchNumber: 1 })),
    undefined,
  );
  assert.equal((await store.getSlot(tenantId, 'slot-post-lease')).refillBatchSequence, 1);

  // Reject u-interrupter -> triggerNextBatch allocates batch 2 -> u-flex-wait was NOT excluded and gets notified!
  await store.rejectApplication(tenantId, { slotId: 'slot-post-lease', applicationId: 'app-post-lease' });
  const enqueued = [];
  const triggerNext = createNextRefillBatchTrigger({
    getStore: () => store,
    now,
    enqueue: async (task) => { enqueued.push(task); },
  });
  assert.deepEqual(await triggerNext({ tenantId, slotId: 'slot-post-lease' }), { status: 'enqueued', batchNumber: 2 });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders(enqueued[0]),
  })).status, 204);
  assert.deepEqual(pushed, ['u-flex-wait']);
});

test('re-validates stopped flex waitlist and deactivated menu before retry send and releases unattempted daily claim while protecting pushAttempted claim', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-reval-stop', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-reval-menu', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-reval-attempted', { startAt: new Date('2026-03-07T02:45:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-stop', { customerName: '停止客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-stop', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-menu-off', { customerName: '非公開客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-menu-off', ['holiday_morning'], new Date(+clock + 2));
  await store.upsertWaitlistProfile(tenantId, 'u-attempted-stop', { customerName: '試行後停止客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-attempted-stop', ['holiday_morning'], new Date(+clock + 3));

  // Fail beginRefillPushAttempt once on slot-reval-stop and slot-reval-menu so claim is held but pushAttempted=false.
  let failBeginStop = true;
  let failBeginMenu = true;
  const origBegin = store.beginRefillPushAttempt.bind(store);
  store.beginRefillPushAttempt = async (t, input) => {
    if (failBeginStop && input.slotId === 'slot-reval-stop') {
      failBeginStop = false;
      throw new Error('simulated transient error before push attempt');
    }
    if (failBeginMenu && input.slotId === 'slot-reval-menu') {
      failBeginMenu = false;
      throw new Error('simulated transient error before push attempt');
    }
    return origBegin(t, input);
  };

  let failPushNetwork = false;
  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user) => {
      if (failPushNetwork) throw new LineMessagingError('network');
      pushed.push(user);
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // 1. u-stop hits transient error BEFORE pushAttempted -> holds unattempted daily claim -> stops flex waitlist -> retry skips & releases claim
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-reval-stop', batchNumber: 1 }),
  })).status, 503);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-stop', '2026-03-07'), true);

  await store.deleteFlexWaitlist(tenantId, 'u-stop');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-reval-stop', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, [], 'stopped flex waitlist must NOT be pushed on retry');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-stop', '2026-03-07'), false, 'unattempted daily claim must be released');

  // 2. u-menu-off hits transient error BEFORE pushAttempted -> menu deactivated before retry -> skipped and unattempted daily claim released
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-reval-menu', batchNumber: 1 }),
  })).status, 503);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-menu-off', '2026-03-07'), true);

  await store.setMenuActive(tenantId, 'cut', false);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-reval-menu', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, [], 'deactivated menu recipient must NOT be pushed on retry');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-menu-off', '2026-03-07'), false);

  // 3. u-attempted-stop hits network error DURING push (pushAttempted=true) -> stops flex waitlist before retry -> skipped, claim stays protected!
  await store.deleteFlexWaitlist(tenantId, 'u-menu-off');
  await store.setMenuActive(tenantId, 'cut', true);
  failPushNetwork = true;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-reval-attempted', batchNumber: 1 }),
  })).status, 503);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-attempted-stop', '2026-03-07'), true);

  await store.deleteFlexWaitlist(tenantId, 'u-attempted-stop');
  failPushNetwork = false;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-reval-attempted', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, [], 'stopped flex waitlist must NOT be pushed on retry');
  assert.equal(
    await store.hasFlexDailyNotification(tenantId, 'u-attempted-stop', '2026-03-07'),
    true,
    'pushAttempted daily claim must remain protected after uncertain network push',
  );
});

test('backfills backup flex candidates immediately up to batch limit when losing concurrent daily claim race', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-bf-1', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-bf-2', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });

  for (const [uid, offset] of [['u-bf-1', 1], ['u-bf-2', 2], ['u-bf-3', 3]]) {
    await store.upsertWaitlistProfile(tenantId, uid, { customerName: uid, visitType: 'new', menuId: 'cut' });
    await store.saveFlexWaitlist(tenantId, uid, ['holiday_morning'], new Date(+clock + offset));
  }

  const pushedBySlot = new Map();
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 2,
    push: async (_t, user, messages) => {
      const uri = messages[0].contents.body.contents.find((c) => c.type === 'button').action.uri;
      const slot = new URL(uri).searchParams.get('slotId');
      const list = pushedBySlot.get(slot) ?? [];
      list.push(user);
      pushedBySlot.set(slot, list);
    },
  });

  // Both slots start concurrently with candidate pool [u-bf-1, u-bf-2, u-bf-3] and limit=2.
  // One slot wins u-bf-1 and u-bf-2 (or splits), and the losing slot immediately backfills from u-bf-3 without waiting 30m!
  await Promise.all([
    notify({ tenantId, slotId: 'slot-bf-1', batchNumber: 1 }),
    notify({ tenantId, slotId: 'slot-bf-2', batchNumber: 1 }),
  ]);
  const allPushed = [...(pushedBySlot.get('slot-bf-1') ?? []), ...(pushedBySlot.get('slot-bf-2') ?? [])];
  assert.equal(allPushed.length, 3, 'all 3 eligible flex candidates must be notified across the two concurrent slots');
  assert.deepEqual([...new Set(allPushed)].sort(), ['u-bf-1', 'u-bf-2', 'u-bf-3']);
  assert.ok((pushedBySlot.get('slot-bf-1')?.length ?? 0) >= 1);
  assert.ok((pushedBySlot.get('slot-bf-2')?.length ?? 0) >= 1);
});

test('schedules 30-minute escalation for date-specified batches when tenant has active flex waitlist in ANY band', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const setNow = (d) => { clock = d instanceof Date ? d : new Date(d); };
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-diff-band', {
    startAt: new Date('2026-03-07T02:30:00Z'), // Sat 11:30 JST (holiday_morning)
    durationMinutes: 45,
  });

  // Tenant has active flex waitlist ONLY in weekday_evening (NOT holiday_morning), plus 2 date waitlists on Sat
  await store.upsertWaitlistProfile(tenantId, 'u-other-band', { customerName: '別マス客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-other-band', ['weekday_evening'], clock);
  await store.createWaitlist(tenantId, 'w-db-1', { targetDate: '2026-03-07', userId: 'u-db-1', menuId: 'cut', createdAt: new Date(+clock + 1) });
  await store.createWaitlist(tenantId, 'w-db-2', { targetDate: '2026-03-07', userId: 'u-db-2', menuId: 'cut', createdAt: new Date(+clock + 2) });

  const pushed = [];
  const escalations = [];
  const enqueuedRefills = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    escalationDelayMinutes: 30,
    enqueueEscalation: async (task) => { escalations.push(task); },
    push: async (_t, user) => { pushed.push(user); },
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedRefills.push(task); },
  });

  await notify({ tenantId, slotId: 'slot-diff-band', batchNumber: 1 });
  assert.deepEqual(pushed, ['u-db-1']);
  assert.equal(escalations.length, 1, 'tenant with active flex waitlist in another band must schedule 30m timer');

  setNow(escalations[0].scheduleTime);
  assert.deepEqual(await escalate({ tenantId, slotId: 'slot-diff-band', batchNumber: 1 }), {
    status: 'enqueued',
    batchNumber: 2,
  });
  await notify(enqueuedRefills[0]);
  assert.deepEqual(pushed, ['u-db-1', 'u-db-2']);
});

test('fault injection: post-push Firestore failure protects pushAttempted claim across active-app interruption and converges owned_pending to owned_sent', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-post-fs-1', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-post-fs-2', { startAt: new Date('2026-03-07T02:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-post-fs-other', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-post-fs-converge', { startAt: new Date('2026-03-07T02:45:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-post-1', { customerName: '障害1', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-post-1', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-post-2', { customerName: '障害2', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-post-2', ['holiday_morning'], new Date(+clock + 2));

  // Case A: push succeeds -> single-transaction recordRefillPushSucceeded throws once -> retry succeeds with same retryKey & commits owned_sent!
  // Case B: push succeeds -> recordRefillPushSucceeded throws -> active application arrives before redelivery -> claim stays protected (never released) -> another slot cannot double-notify u-post-2!
  let failRecordUser1Once = true;
  let failRecordUser2Once = true;
  const origRecordPushSucceeded = store.recordRefillPushSucceeded.bind(store);
  store.recordRefillPushSucceeded = async (t, input) => {
    if (failRecordUser1Once && input.userId === 'u-post-1') {
      failRecordUser1Once = false;
      throw new Error('simulated Firestore unavailable after LINE push (case A)');
    }
    if (failRecordUser2Once && input.userId === 'u-post-2') {
      failRecordUser2Once = false;
      throw new Error('simulated Firestore unavailable after LINE push (case B)');
    }
    return origRecordPushSucceeded(t, input);
  };

  let failConvergeOnce = true;
  const origConfirmDaily = store.confirmFlexDailyNotificationSent.bind(store);
  store.confirmFlexDailyNotificationSent = async (t, input) => {
    if (failConvergeOnce && input.userId === 'u-post-converge') {
      failConvergeOnce = false;
      throw new Error('simulated Firestore error on owned_pending convergence');
    }
    return origConfirmDaily(t, input);
  };

  const pushed = [];
  const logs = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: (msg) => { logs.push(msg); },
    push: async (_t, user, _messages, key) => { pushed.push({ user, key }); },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Case A attempt 1: push succeeded, recordRefillPushSucceeded failed -> HTTP 503, daily claim STILL HELD
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-post-fs-1', batchNumber: 1 }),
  })).status, 503);
  assert.deepEqual(pushed.map((p) => p.user), ['u-post-1']);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-post-1', '2026-03-07'), true);

  // Case A retry: retries with exact same X-Line-Retry-Key -> commits notifiedUserIds + owned_sent atomically -> HTTP 204
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-post-fs-1', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushed.length, 2);
  assert.equal(pushed[0].key, pushed[1].key, 'must reuse identical X-Line-Retry-Key on retry');
  const disp1Id = refillTaskId({ tenantId, slotId: 'slot-post-fs-1', batchNumber: 1 });
  assert.deepEqual((await store.getRefillDispatch(tenantId, disp1Id)).notifiedUserIds, ['u-post-1']);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-post-1',
      jstDate: '2026-03-07',
      dispatchId: disp1Id,
      slotId: 'slot-post-fs-1',
      retryKey: pushed[0].key,
    }),
    'owned_sent',
  );

  // Case B attempt 1: push succeeded for u-post-2, post-push Firestore write failed -> HTTP 503, pushAttempted=true persisted
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-post-fs-2', batchNumber: 1 }),
  })).status, 503);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-post-2', '2026-03-07'), true);

  // Active application arrives BEFORE Case B redelivery!
  await store.submitApplication(tenantId, {
    applicationId: 'app-case-b-interrupt',
    slotId: 'slot-post-fs-2',
    userId: 'u-other-applicant',
    customerName: '割込客',
    visitType: 'new',
    menuId: 'cut',
  });

  // Case B redelivery: sees active application -> MUST NOT release u-post-2's pushAttempted daily claim!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-post-fs-2', batchNumber: 1 }),
  })).status, 204);
  assert.equal(
    await store.hasFlexDailyNotification(tenantId, 'u-post-2', '2026-03-07'),
    true,
    'pushAttempted daily claim must NOT be released when interrupted by active application',
  );
  // Another slot on the same JST day MUST NOT double-notify u-post-2!
  const pushedBeforeOtherSlot = pushed.length;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-post-fs-other', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushed.length, pushedBeforeOtherSlot, 'u-post-2 must NOT receive a second flex push on another slot today');

  // Case C: legacy/partial state where user is already in notifiedUserIds while daily claim is still owned_pending ('claimed')
  await store.upsertWaitlistProfile(tenantId, 'u-post-converge', { customerName: '収束客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-post-converge', ['holiday_morning'], new Date(+clock + 3));
  const convDispatchId = refillTaskId({ tenantId, slotId: 'slot-post-fs-converge', batchNumber: 1 });
  const convAcq = await store.acquireRefillDispatch(tenantId, convDispatchId, {
    slotId: 'slot-post-fs-converge',
    batchNumber: 1,
    source: 'flex',
    band: 'holiday_morning',
    recipients: [],
  });
  const convKey = createHash('sha256').update(JSON.stringify([convDispatchId, 'u-post-converge', '2026-03-07'])).digest();
  convKey[6] = (convKey[6] & 0x0f) | 0x40;
  convKey[8] = (convKey[8] & 0x3f) | 0x80;
  const h = convKey.subarray(0, 16).toString('hex');
  const convRetryKey = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
  await store.claimFlexDailyNotificationAndAddRecipient(tenantId, {
    dispatchId: convDispatchId,
    leaseUntil: convAcq.leaseUntil,
    slotId: 'slot-post-fs-converge',
    jstDate: '2026-03-07',
    retryKey: convRetryKey,
    recipient: { userId: 'u-post-converge', menuId: 'cut', menuName: 'カット', source: 'flex', band: 'holiday_morning' },
  });
  // Simulate partial write: notifiedUserIds recorded, daily claim left as 'claimed' (owned_pending), lease released.
  await store.updateRefillDispatch(tenantId, convDispatchId, convAcq.leaseUntil, { userId: 'u-post-converge', failed: false });
  await store.updateRefillDispatch(tenantId, convDispatchId, convAcq.leaseUntil, { releaseLease: true });

  // Redelivery 1: confirmFlexDailyNotificationSent throws -> HTTP 503, dispatch NOT completed with owned_pending!
  const pushedBeforeConv = pushed.length;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-post-fs-converge', batchNumber: 1 }),
  })).status, 503);
  assert.equal(pushed.length, pushedBeforeConv, 'must NOT re-push already notified user');
  assert.equal((await store.getRefillDispatch(tenantId, convDispatchId)).dispatchedAt, undefined);

  // Redelivery 2: confirmFlexDailyNotificationSent succeeds -> HTTP 204, no re-push, daily claim converged to owned_sent!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-post-fs-converge', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushed.length, pushedBeforeConv, 'still must NOT re-push already notified user');
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-post-converge',
      jstDate: '2026-03-07',
      dispatchId: convDispatchId,
      slotId: 'slot-post-fs-converge',
      retryKey: convRetryKey,
    }),
    'owned_sent',
    'owned_pending daily claim must converge to owned_sent before dispatch completes',
  );
  assert.ok(logs.length >= 3);
});

test('fault injection: state changes right after claim and before push abort safely and release daily claim, and atomic claim+addRecipient failure never orphans claim', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-prepush-stop', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-prepush-app', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-claim-fail', { startAt: new Date('2026-03-07T02:45:00Z'), durationMinutes: 45 });

  for (const [uid, offset] of [['u-mid-stop', 1], ['u-mid-backup', 2], ['u-mid-app', 3], ['u-claim-fail', 4]]) {
    await store.upsertWaitlistProfile(tenantId, uid, { customerName: uid, visitType: 'new', menuId: 'cut' });
    await store.saveFlexWaitlist(tenantId, uid, ['holiday_morning'], new Date(+clock + offset));
  }

  let stopAfterClaim = true;
  let appAfterClaim = true;
  let failClaimOnce = true;
  const origClaimAndAdd = store.claimFlexDailyNotificationAndAddRecipient.bind(store);
  store.claimFlexDailyNotificationAndAddRecipient = async (t, input) => {
    if (failClaimOnce && input.slotId === 'slot-claim-fail') {
      failClaimOnce = false;
      throw new Error('simulated atomic claim+addRecipient failure');
    }
    const res = await origClaimAndAdd(t, input);
    if (stopAfterClaim && input.recipient.userId === 'u-mid-stop') {
      stopAfterClaim = false;
      await store.deleteFlexWaitlist(t, 'u-mid-stop');
    }
    if (appAfterClaim && input.recipient.userId === 'u-mid-app') {
      appAfterClaim = false;
      await store.submitApplication(t, {
        applicationId: 'app-mid-interrupt',
        slotId: 'slot-prepush-app',
        userId: 'u-interrupter',
        customerName: '直前応募客',
        visitType: 'new',
        menuId: 'cut',
      });
    }
    return res;
  };

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user) => { pushed.push(user); },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // 1. u-mid-stop stops flex waitlist AFTER claim and BEFORE push -> NOT pushed, daily claim released, backfills u-mid-backup!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-prepush-stop', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-mid-backup']);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-mid-stop', '2026-03-07'), false);

  // 2. Application becomes reviewing AFTER u-mid-app claimed and BEFORE push -> NOT pushed, daily claim released, dispatch aborted!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-prepush-app', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-mid-backup']);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-mid-app', '2026-03-07'), false);
  assert.equal(
    await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-prepush-app', batchNumber: 1 })),
    undefined,
  );

  // 3. Atomic claim+addRecipient failure -> returns 503, NO orphaned claim, does NOT complete empty batch; retry succeeds!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-claim-fail', batchNumber: 1 }),
  })).status, 503);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-mid-app', '2026-03-07'), false);
  assert.equal(
    (await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-claim-fail', batchNumber: 1 }))).dispatchedAt,
    undefined,
  );
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-claim-fail', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-mid-backup', 'u-mid-app']);
});

test('fault injection: LINE 500 retry interrupted by reviewing application releases unattempted daily claim, preserves sent and pushAttempted claims, and resumes after rejection', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-500-int', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-sent-1', { customerName: '送信済1', visitType: 'returning', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-sent-1', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-500-2', { customerName: '500失敗2', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-500-2', ['holiday_morning'], new Date(+clock + 2));
  await store.upsertWaitlistProfile(tenantId, 'u-unattempted-3', { customerName: '未試行3', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-unattempted-3', ['holiday_morning'], new Date(+clock + 3));

  let failSecondWith500 = true;
  let failThirdBeginOnce = true;
  const origBegin = store.beginRefillPushAttempt.bind(store);
  store.beginRefillPushAttempt = async (t, input) => {
    if (failThirdBeginOnce && input.userId === 'u-unattempted-3') {
      failThirdBeginOnce = false;
      throw new Error('simulated transient DB error before u-unattempted-3 push');
    }
    return origBegin(t, input);
  };
  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 3,
    logError: () => {},
    push: async (_t, user) => {
      if (user === 'u-500-2' && failSecondWith500) {
        throw new LineMessagingError('http', 500);
      }
      pushed.push(user);
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Attempt 1: u-sent-1 succeeds, u-500-2 fails with LINE 500 (pushAttempted=true), u-unattempted-3 claimed but fails before pushAttempted -> HTTP 503
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-500-int', batchNumber: 1 }),
  })).status, 503);
  assert.deepEqual(pushed, ['u-sent-1']);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-sent-1', '2026-03-07'), true);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-500-2', '2026-03-07'), true);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-unattempted-3', '2026-03-07'), true);

  // Before retry: u-sent-1 applies -> reviewing!
  await store.submitApplication(tenantId, {
    applicationId: 'app-sent-1',
    slotId: 'slot-500-int',
    userId: 'u-sent-1',
    customerName: '送信済1',
    visitType: 'returning',
    menuId: 'cut',
  });

  // Attempt 2 (retry): sees active application -> releases u-unattempted-3's unattempted daily claim, preserves u-sent-1 and u-500-2 (pushAttempted), returns 204!
  failSecondWith500 = false;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-500-int', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-sent-1']);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-sent-1', '2026-03-07'), true, 'sent claim must stay');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-500-2', '2026-03-07'), true, 'pushAttempted claim must stay protected');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-unattempted-3', '2026-03-07'), false, 'unattempted claim must be released');
  const trimmedDisp = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-500-int', batchNumber: 1 }));
  assert.deepEqual(trimmedDisp.recipients.map((r) => r.userId), ['u-sent-1', 'u-500-2']);
  assert.ok(trimmedDisp.dispatchedAt instanceof Date);

  // Staff rejects u-sent-1 -> triggerNextBatch enqueues batch 2 -> u-unattempted-3 is notified cleanly!
  await store.rejectApplication(tenantId, { slotId: 'slot-500-int', applicationId: 'app-sent-1' });
  const enqueued = [];
  const triggerNext = createNextRefillBatchTrigger({
    getStore: () => store,
    now,
    enqueue: async (task) => { enqueued.push(task); },
  });
  assert.deepEqual(
    await triggerNext({ tenantId, slotId: 'slot-500-int', triggerApplicationId: 'app-sent-1' }),
    { status: 'enqueued', batchNumber: 2 },
  );
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders(enqueued[0]),
  })).status, 204);
  assert.deepEqual(pushed, ['u-sent-1', 'u-unattempted-3']);

  // Stale triggerNextBatch with old triggerApplicationId must NOT clear a newer nextBatchPendingTriggerId (CAS check)
  await store.createSlot(tenantId, 'slot-cas-trigger', { startAt: new Date('2026-03-07T03:00:00Z'), durationMinutes: 45 });
  await store.submitApplication(tenantId, {
    applicationId: 'app-new-pending',
    slotId: 'slot-cas-trigger',
    userId: 'u-cas-user',
    customerName: 'CAS客',
    visitType: 'new',
    menuId: 'cut',
  });
  await store.rejectApplication(tenantId, { slotId: 'slot-cas-trigger', applicationId: 'app-new-pending' });
  assert.equal((await store.getSlot(tenantId, 'slot-cas-trigger')).nextBatchPendingTriggerId, 'app-new-pending');
  await triggerNext({ tenantId, slotId: 'slot-cas-trigger', triggerApplicationId: 'app-old-stale' });
  assert.equal((await store.getSlot(tenantId, 'slot-cas-trigger')).nextBatchPendingTriggerId, 'app-new-pending');
  await triggerNext({ tenantId, slotId: 'slot-cas-trigger', triggerApplicationId: 'app-new-pending' });
  assert.equal((await store.getSlot(tenantId, 'slot-cas-trigger')).nextBatchPendingTriggerId, undefined);
});

test('fault injection: active application arriving during final menu fetch aborts both flex and date sends before push', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut-flex', { name: 'カットFlex', durationMinutes: 45 });
  await store.createMenu(tenantId, 'cut-date', { name: 'カットDate', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-menu-race-flex', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-menu-race-date', { startAt: new Date('2026-03-08T02:00:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-race-flex', { customerName: 'Flex競合客', visitType: 'new', menuId: 'cut-flex' });
  await store.saveFlexWaitlist(tenantId, 'u-race-flex', ['holiday_morning'], new Date(+clock + 1));
  await store.createWaitlist(tenantId, 'w-race-date', {
    targetDate: '2026-03-08',
    userId: 'u-race-date',
    menuId: 'cut-date',
    createdAt: new Date(+clock + 1),
  });

  // Inject active application DURING the final store.getMenu call (after claim for flex, during revalidation for date)!
  let flexMenuGets = 0;
  let dateMenuGets = 0;
  const origGetMenu = store.getMenu.bind(store);
  store.getMenu = async (t, menuId) => {
    const menu = await origGetMenu(t, menuId);
    if (menuId === 'cut-flex') {
      flexMenuGets++;
      // 1st getMenu is during pre-claim revalidateFlexRecipient, 2nd is during post-claim pre-push revalidateFlexRecipient!
      if (flexMenuGets === 2) {
        await store.submitApplication(t, {
          applicationId: 'app-menu-race-flex',
          slotId: 'slot-menu-race-flex',
          userId: 'u-early-flex-app',
          customerName: 'メニュー読込中応募Flex',
          visitType: 'new',
          menuId: 'cut-flex',
        });
      }
    }
    if (menuId === 'cut-date') {
      dateMenuGets++;
      // 1st getMenu is selectRefillCandidates, 2nd is revalidateDateRecipient right before beginRefillPushAttempt!
      if (dateMenuGets === 2) {
        await store.submitApplication(t, {
          applicationId: 'app-menu-race-date',
          slotId: 'slot-menu-race-date',
          userId: 'u-early-date-app',
          customerName: 'メニュー読込中応募Date',
          visitType: 'new',
          menuId: 'cut-date',
        });
      }
    }
    return menu;
  };

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    push: async (_t, user) => { pushed.push(user); },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Flex slot: application arrived during final menu fetch -> NOT pushed, daily claim released, dispatch aborted!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-menu-race-flex', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, []);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-race-flex', '2026-03-07'), false);
  assert.equal(await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-menu-race-flex', batchNumber: 1 })), undefined);

  // Date slot: application arrived during final menu fetch -> NOT pushed, dispatch aborted!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-menu-race-date', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, []);
  assert.equal(await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-menu-race-date', batchNumber: 1 })), undefined);

  // After staff rejects both applicants, both recipients can be notified cleanly!
  await store.rejectApplication(tenantId, { slotId: 'slot-menu-race-flex', applicationId: 'app-menu-race-flex' });
  await store.rejectApplication(tenantId, { slotId: 'slot-menu-race-date', applicationId: 'app-menu-race-date' });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-menu-race-flex', batchNumber: 2 }),
  })).status, 204);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-menu-race-date', batchNumber: 2 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-race-flex', 'u-race-date']);
});

test('fault injection: claim release failure returns HTTP 503 and slot close after LINE 500 releases unattempted claim while protecting pushAttempted claim', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-close-cleanup', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-close-other', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-close-500', { customerName: '500客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-close-500', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-close-unattempted', { customerName: '未試行客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-close-unattempted', ['holiday_morning'], new Date(+clock + 2));

  let failBeginUnattemptedOnce = true;
  const origBegin = store.beginRefillPushAttempt.bind(store);
  store.beginRefillPushAttempt = async (t, input) => {
    if (failBeginUnattemptedOnce && input.userId === 'u-close-unattempted') {
      failBeginUnattemptedOnce = false;
      throw new Error('simulated transient DB error before u-close-unattempted push');
    }
    return origBegin(t, input);
  };

  let failReleaseOnce = true;
  const origRelease = store.releaseFlexDailyNotificationClaim.bind(store);
  store.releaseFlexDailyNotificationClaim = async (t, input) => {
    if (failReleaseOnce && input.userId === 'u-close-unattempted') {
      failReleaseOnce = false;
      throw new Error('simulated Firestore failure during claim release');
    }
    return origRelease(t, input);
  };

  const pushed = [];
  const logs = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 2,
    logError: (msg) => { logs.push(msg); },
    push: async (_t, user) => {
      if (user === 'u-close-500') throw new LineMessagingError('http', 500);
      pushed.push(user);
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Attempt 1: u-close-500 gets LINE 500 (pushAttempted=true), u-close-unattempted claimed & added (!pushAttempted) -> HTTP 503
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-close-cleanup', batchNumber: 1 }),
  })).status, 503);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-close-500', '2026-03-07'), true);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-close-unattempted', '2026-03-07'), true);

  // Slot is closed before redelivery!
  await store.closeSlot(tenantId, { slotId: 'slot-close-cleanup', reason: 'staff_cancelled' });

  // Redelivery 1: releaseFlexDailyNotificationClaim throws -> MUST return HTTP 503 (never swallow as 204!)
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-close-cleanup', batchNumber: 1 }),
  })).status, 503);
  const dispId = refillTaskId({ tenantId, slotId: 'slot-close-cleanup', batchNumber: 1 });
  assert.equal((await store.getRefillDispatch(tenantId, dispId)).dispatchedAt, undefined, 'dispatch must remain open when claim release fails');

  // Redelivery 2: claim release succeeds -> returns HTTP 204, unattempted claim released, pushAttempted claim preserved!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-close-cleanup', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-close-500', '2026-03-07'), true, 'pushAttempted claim must stay protected');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-close-unattempted', '2026-03-07'), false, 'unattempted claim must be released on slot close');
  assert.ok((await store.getRefillDispatch(tenantId, dispId)).dispatchedAt instanceof Date);

  // Released u-close-unattempted can now be notified on another open slot today!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-close-other', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-close-unattempted']);
  assert.ok(logs.some((l) => l.includes('waitlist_refill_release_flex_claim_failed')));
});

test('fault injection: newly registered date waitlist after failed atomic flex claim is selected and notified on redelivery instead of completing empty', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-date-arrives', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-flex-wait', { customerName: 'ゆる客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-flex-wait', ['holiday_morning'], new Date(+clock + 1));

  let failAtomicClaimOnce = true;
  const origClaimAndAdd = store.claimFlexDailyNotificationAndAddRecipient.bind(store);
  store.claimFlexDailyNotificationAndAddRecipient = async (t, input) => {
    if (failAtomicClaimOnce) {
      failAtomicClaimOnce = false;
      throw new Error('simulated transient failure on atomic claim+addRecipient');
    }
    return origClaimAndAdd(t, input);
  };

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user, messages) => { pushed.push({ user, messages }); },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Attempt 1: 0 date waitlists -> selects flex pool -> atomic claim+addRecipient fails -> HTTP 503 (dispatch exists with source='flex', recipients=[])
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-date-arrives', batchNumber: 1 }),
  })).status, 503);
  const dispId = refillTaskId({ tenantId, slotId: 'slot-date-arrives', batchNumber: 1 });
  const pendingEmpty = await store.getRefillDispatch(tenantId, dispId);
  assert.equal(pendingEmpty.source, 'flex');
  assert.deepEqual(pendingEmpty.recipients, []);
  assert.equal(pendingEmpty.dispatchedAt, undefined);

  // Before redelivery: a date-specified customer registers for 2026-03-07!
  await store.createWaitlist(tenantId, 'w-new-date', {
    targetDate: '2026-03-07',
    userId: 'u-new-date',
    menuId: 'cut',
    createdAt: new Date(+clock + 5),
  });

  // Attempt 2 (redelivery): MUST NOT complete empty! Re-selects with date priority -> updates dispatch to source='date' and notifies u-new-date!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-date-arrives', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed.map((p) => p.user), ['u-new-date']);
  const serializedCard = JSON.stringify(pushed[0].messages);
  assert.ok(!serializedCard.includes('ゆる登録'), 'date-specified card must not include flex notice');
  assert.ok(!serializedCard.includes('?flex=stop'), 'date-specified card must not include flex stop button');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-new-date', '2026-03-07'), false);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-flex-wait', '2026-03-07'), false);
  const finalDisp = await store.getRefillDispatch(tenantId, dispId);
  assert.equal(finalDisp.source, 'date');
  assert.equal(finalDisp.band, undefined);
  assert.deepEqual(finalDisp.notifiedUserIds, ['u-new-date']);
});

test('fault injection: JST midnight rollover (23:59 -> 00:01) re-claims todayJst atomically without duplicate day-2 sends or lastNotifiedJstDate rollback', async () => {
  let clock = new Date('2026-03-07T14:59:00Z'); // Sat 2026-03-07 23:59 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });

  // All slots start on Sun 2026-03-08 10:00-11:30 JST (holiday_morning, well past 1h lead time at both 23:59 and 00:01)
  await store.createSlot(tenantId, 'slot-roll-a1', { startAt: new Date('2026-03-08T01:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-roll-a2', { startAt: new Date('2026-03-08T01:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-roll-b1', { startAt: new Date('2026-03-08T01:30:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-roll-b2', { startAt: new Date('2026-03-08T01:45:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-roll-c1', { startAt: new Date('2026-03-08T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-roll-c2', { startAt: new Date('2026-03-08T02:15:00Z'), durationMinutes: 45 });

  for (const [uid, offset] of [['u-roll-a', 1], ['u-roll-b', 2], ['u-roll-c', 3]]) {
    await store.upsertWaitlistProfile(tenantId, uid, { customerName: uid, visitType: 'new', menuId: 'cut' });
    await store.saveFlexWaitlist(tenantId, uid, ['holiday_morning'], new Date(+clock + offset));
  }

  let failBeginA1Once = true;
  let failBeginB1Once = true;
  const origBegin = store.beginRefillPushAttempt.bind(store);
  store.beginRefillPushAttempt = async (t, input) => {
    if (failBeginA1Once && input.slotId === 'slot-roll-a1') {
      failBeginA1Once = false;
      throw new Error('transient DB error at 23:59 JST before push (A1)');
    }
    if (failBeginB1Once && input.slotId === 'slot-roll-b1') {
      failBeginB1Once = false;
      throw new Error('transient DB error at 23:59 JST before push (B1)');
    }
    return origBegin(t, input);
  };

  let failPushC1With500Once = true;
  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user) => {
      if (failPushC1With500Once && user === 'u-roll-c') {
        failPushC1With500Once = false;
        throw new LineMessagingError('http', 500);
      }
      pushed.push({ user, jstDate: jstDateString(clock) });
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // At 2026-03-07 23:59 JST:
  // - slot-roll-a1 claims u-roll-a for 2026-03-07 (!pushAttempted) -> 503
  // - slot-roll-b1 claims u-roll-b for 2026-03-07 (!pushAttempted) -> 503
  // - slot-roll-c1 claims u-roll-c for 2026-03-07, attempts push -> LINE 500 (pushAttempted=true) -> 503
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-roll-a1', batchNumber: 1 }),
  })).status, 503);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-roll-b1', batchNumber: 1 }),
  })).status, 503);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-roll-c1', batchNumber: 1 }),
  })).status, 503);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-roll-a', '2026-03-07'), true);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-roll-b', '2026-03-07'), true);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-roll-c', '2026-03-07'), true);

  // Clock crosses JST midnight to 2026-03-08 00:01 JST!
  clock = new Date('2026-03-07T15:01:00Z');

  // Case A: slot-roll-a1 redelivers on 2026-03-08 -> releases 2026-03-07 claim, re-claims 2026-03-08, sends once to u-roll-a!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-roll-a1', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-roll-a', '2026-03-07'), false);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-roll-a', '2026-03-08'), true);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-roll-a', clock)).lastNotifiedJstDate, '2026-03-08');

  // Case B & C: another slot on 2026-03-08 notifies u-roll-b and u-roll-c FIRST!
  // slot-roll-a2 skips u-roll-a (already claimed for 2026-03-08!) and picks u-roll-b!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-roll-a2', batchNumber: 1 }),
  })).status, 204);
  // slot-roll-b2 skips u-roll-a & u-roll-b and picks u-roll-c!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-roll-b2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, [
    { user: 'u-roll-a', jstDate: '2026-03-08' },
    { user: 'u-roll-b', jstDate: '2026-03-08' },
    { user: 'u-roll-c', jstDate: '2026-03-08' },
  ]);

  // Now slot-roll-b1 (!pushAttempted) redelivers on 2026-03-08 -> releases 2026-03-07 claim, sees 2026-03-08 already_claimed -> NO 2nd push to u-roll-b, NO rollback!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-roll-b1', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-roll-b', '2026-03-07'), false);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-roll-b', clock)).lastNotifiedJstDate, '2026-03-08');

  // Now slot-roll-c1 (Day D LINE 500 -> pushAttempted=true, original Day D key preserved) redelivers on 2026-03-08 ->
  // sees 2026-03-08 already_claimed by slot-roll-b2 -> skips push (NO 2nd push on 2026-03-08, NO rollback, Day D not falsely marked sent)!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-roll-c1', batchNumber: 1 }),
  })).status, 204);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-roll-c', clock)).lastNotifiedJstDate, '2026-03-08');
  // Every user received at most 1 notification on 2026-03-08!
  assert.deepEqual(pushed, [
    { user: 'u-roll-a', jstDate: '2026-03-08' },
    { user: 'u-roll-b', jstDate: '2026-03-08' },
    { user: 'u-roll-c', jstDate: '2026-03-08' },
  ]);
});

test('fault injection: interrupted cleanup converges notifiedUserIds owned_pending to owned_sent and keeps uncertain pushAttempted as owned_pending without falsely marking sent', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-conv-app', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-conv-close', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-conv-notified', { startAt: new Date('2026-03-07T02:45:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-conv-other', { startAt: new Date('2026-03-07T03:00:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-conv-app', { customerName: '中断保護1', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-conv-app', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-conv-close', { customerName: '中断保護2', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-conv-close', ['holiday_morning'], new Date(+clock + 2));
  await store.upsertWaitlistProfile(tenantId, 'u-conv-sent', { customerName: '送信済収束3', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-conv-sent', ['holiday_morning'], new Date(+clock + 3));

  // Both u-conv-app and u-conv-close succeed LINE push, then fail post-push atomic Firestore write -> pushAttempted=true, NOT in notifiedUserIds, daily claim is owned_pending!
  const origRecord = store.recordRefillPushSucceeded.bind(store);
  let failAppRecord = true;
  let failCloseRecord = true;
  store.recordRefillPushSucceeded = async (t, input) => {
    if (failAppRecord && input.userId === 'u-conv-app') {
      failAppRecord = false;
      throw new Error('simulated post-push Firestore failure (app)');
    }
    if (failCloseRecord && input.userId === 'u-conv-close') {
      failCloseRecord = false;
      throw new Error('simulated post-push Firestore failure (close)');
    }
    return origRecord(t, input);
  };

  let failConvergeSentOnce = true;
  const origConfirm = store.confirmFlexDailyNotificationSent.bind(store);
  store.confirmFlexDailyNotificationSent = async (t, input) => {
    if (failConvergeSentOnce && input.userId === 'u-conv-sent') {
      failConvergeSentOnce = false;
      throw new Error('simulated convergence failure for confirmed sent recipient during interrupted cleanup');
    }
    return origConfirm(t, input);
  };

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user, _messages, key) => { pushed.push({ user, key }); },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Attempt 1 for both: push succeeds -> post-push Firestore fails -> HTTP 503 (owned_pending)
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-conv-app', batchNumber: 1 }),
  })).status, 503);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-conv-close', batchNumber: 1 }),
  })).status, 503);

  const dispAppId = refillTaskId({ tenantId, slotId: 'slot-conv-app', batchNumber: 1 });
  const dispCloseId = refillTaskId({ tenantId, slotId: 'slot-conv-close', batchNumber: 1 });

  // Interrupt slot-conv-app with an active application, and close slot-conv-close!
  await store.submitApplication(tenantId, {
    applicationId: 'app-interrupt-conv',
    slotId: 'slot-conv-app',
    userId: 'u-conv-app',
    customerName: '中断保護1',
    visitType: 'new',
    menuId: 'cut',
  });
  await store.closeSlot(tenantId, { slotId: 'slot-conv-close', reason: 'staff_cancelled' });

  // Uncertain pushAttempted && !sent recipients: keep owned_pending (at-most-once protection) without falsely marking owned_sent or lastNotifiedJstDate!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-conv-app', batchNumber: 1 }),
  })).status, 204);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-conv-close', batchNumber: 1 }),
  })).status, 204);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-conv-app', jstDate: '2026-03-07', dispatchId: dispAppId, slotId: 'slot-conv-app', retryKey: pushed[0].key,
    }),
    'owned_pending',
    'uncertain pushAttempted recipient must stay owned_pending (never falsely promoted to owned_sent)',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-conv-app', clock)).lastNotifiedJstDate, undefined);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-conv-close', jstDate: '2026-03-07', dispatchId: dispCloseId, slotId: 'slot-conv-close', retryKey: pushed[1].key,
    }),
    'owned_pending',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-conv-close', clock)).lastNotifiedJstDate, undefined);

  // Confirmed sent recipient (in notifiedUserIds) with owned_pending claim DOES converge to owned_sent on slot close (with 503 retry on failure)!
  const dispSentId = refillTaskId({ tenantId, slotId: 'slot-conv-notified', batchNumber: 1 });
  const sentAcq = await store.acquireRefillDispatch(tenantId, dispSentId, {
    slotId: 'slot-conv-notified', batchNumber: 1, source: 'flex', band: 'holiday_morning', recipients: [],
  });
  const sentKeyBuf = createHash('sha256').update(JSON.stringify([dispSentId, 'u-conv-sent', '2026-03-07'])).digest();
  sentKeyBuf[6] = (sentKeyBuf[6] & 0x0f) | 0x40;
  sentKeyBuf[8] = (sentKeyBuf[8] & 0x3f) | 0x80;
  const sh = sentKeyBuf.subarray(0, 16).toString('hex');
  const sentRetryKey = `${sh.slice(0, 8)}-${sh.slice(8, 12)}-${sh.slice(12, 16)}-${sh.slice(16, 20)}-${sh.slice(20, 32)}`;
  await store.claimFlexDailyNotificationAndAddRecipient(tenantId, {
    dispatchId: dispSentId, leaseUntil: sentAcq.leaseUntil, slotId: 'slot-conv-notified',
    jstDate: '2026-03-07', retryKey: sentRetryKey,
    recipient: { userId: 'u-conv-sent', menuId: 'cut', menuName: 'カット', source: 'flex', band: 'holiday_morning' },
  });
  await store.updateRefillDispatch(tenantId, dispSentId, sentAcq.leaseUntil, { userId: 'u-conv-sent', failed: false });
  await store.updateRefillDispatch(tenantId, dispSentId, sentAcq.leaseUntil, { releaseLease: true });
  await store.closeSlot(tenantId, { slotId: 'slot-conv-notified', reason: 'staff_cancelled' });

  // First close redelivery: convergence fails -> HTTP 503!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-conv-notified', batchNumber: 1 }),
  })).status, 503);
  // Second close redelivery: convergence succeeds -> HTTP 204, owned_sent!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-conv-notified', batchNumber: 1 }),
  })).status, 204);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-conv-sent', jstDate: '2026-03-07', dispatchId: dispSentId, slotId: 'slot-conv-notified', retryKey: sentRetryKey,
    }),
    'owned_sent',
  );

  // Another open slot today MUST NOT double-notify any of the 3 protected users!
  const beforeOther = pushed.length;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-conv-other', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushed.length, beforeOther);
});

test('fault injection: LINE 400 permanent failure followed by claim release failure releases claim on interrupted redelivery so user is eligible for another slot today', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-400-close', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-400-app', { startAt: new Date('2026-03-07T02:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-400-other-1', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-400-other-2', { startAt: new Date('2026-03-07T02:45:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-400-a', { customerName: '400客A', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-400-a', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-400-b', { customerName: '400客B', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-400-b', ['holiday_morning'], new Date(+clock + 2));

  // Simulate recordRefillPushPermanentFailure failing on attempt 1 so fallback releases daily claim;
  // also fail claim release twice for u-400-a (attempt 1 AND first interrupted redelivery) and once for u-400-b!
  const origRecordPermFail = store.recordRefillPushPermanentFailure.bind(store);
  store.recordRefillPushPermanentFailure = async (t, input) => {
    if (input.userId === 'u-400-a' || input.userId === 'u-400-b') {
      throw new Error('simulated atomic permanent failure tx error');
    }
    return origRecordPermFail(t, input);
  };
  let failReleaseACount = 2;
  let failReleaseBCount = 1;
  const origRelease = store.releaseFlexDailyNotificationClaim.bind(store);
  store.releaseFlexDailyNotificationClaim = async (t, input) => {
    if (input.userId === 'u-400-a' && failReleaseACount > 0) {
      failReleaseACount--;
      throw new Error('simulated Firestore error releasing permanentFailed claim (A)');
    }
    if (input.userId === 'u-400-b' && failReleaseBCount > 0) {
      failReleaseBCount--;
      throw new Error('simulated Firestore error releasing permanentFailed claim (B)');
    }
    return origRelease(t, input);
  };

  let failFirstSlotsWith400 = true;
  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user) => {
      if (failFirstSlotsWith400) {
        throw new LineMessagingError('http', 400);
      }
      pushed.push(user);
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Attempt 1 on slot-400-close (u-400-a) and slot-400-app (u-400-b): LINE 400 -> permanentFailed persisted -> claim release throws -> HTTP 503!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-close', batchNumber: 1 }),
  })).status, 503);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-app', batchNumber: 1 }),
  })).status, 503);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-400-a', '2026-03-07'), true);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-400-b', '2026-03-07'), true);

  // Interrupt both before redelivery: close slot-400-close and submit active app on slot-400-app!
  await store.closeSlot(tenantId, { slotId: 'slot-400-close', reason: 'staff_cancelled' });
  await store.submitApplication(tenantId, {
    applicationId: 'app-400-interrupt',
    slotId: 'slot-400-app',
    userId: 'u-other-400',
    customerName: '割込客',
    visitType: 'new',
    menuId: 'cut',
  });

  // slot-400-close redelivery 1: claim release fails again -> HTTP 503 (never swallowed as 204!)
  const dispCloseId = refillTaskId({ tenantId, slotId: 'slot-400-close', batchNumber: 1 });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-close', batchNumber: 1 }),
  })).status, 503);
  assert.equal((await store.getRefillDispatch(tenantId, dispCloseId)).dispatchedAt, undefined);

  // slot-400-close redelivery 2: claim release succeeds -> HTTP 204, u-400-a's daily claim RELEASED!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-close', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-400-a', '2026-03-07'), false);
  assert.ok((await store.getRefillDispatch(tenantId, dispCloseId)).dispatchedAt instanceof Date);

  // slot-400-app redelivery: active app interruption -> HTTP 204, u-400-b's daily claim RELEASED!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-app', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-400-b', '2026-03-07'), false);

  // Both undelivered users are back in the eligible pool for other open slots on the same JST day!
  failFirstSlotsWith400 = false;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-other-1', batchNumber: 1 }),
  })).status, 204);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-other-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-400-a', 'u-400-b']);
});

test('fault injection: live JST midnight rollover during execution triggers beginRefillPushAttempt rollover without day-2 duplicate send', async () => {
  let clock = new Date('2026-03-07T14:59:59Z'); // Sat 2026-03-07 23:59:59 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-live-mid-1', { startAt: new Date('2026-03-08T01:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-live-mid-2', { startAt: new Date('2026-03-08T01:30:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-live-mid', { customerName: '実行中跨ぎ客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-live-mid', ['holiday_morning'], new Date(+clock + 1));

  // Cross JST midnight RIGHT inside the post-claim menu fetch (before beginRefillPushAttempt)!
  let menuGets = 0;
  const origGetMenu = store.getMenu.bind(store);
  store.getMenu = async (t, menuId) => {
    const res = await origGetMenu(t, menuId);
    menuGets++;
    if (menuGets === 2) {
      clock = new Date('2026-03-07T15:00:01Z'); // Sun 2026-03-08 00:00:01 JST
    }
    return res;
  };

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    push: async (_t, user) => { pushed.push({ user, jstDate: jstDateString(clock) }); },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // slot-live-mid-1 claimed 2026-03-07, crossed midnight before push -> beginRefillPushAttempt detects date_rolled_over -> atomically rolls claim to 2026-03-08 and sends!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-live-mid-1', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, [{ user: 'u-live-mid', jstDate: '2026-03-08' }]);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-live-mid', '2026-03-07'), false);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-live-mid', '2026-03-08'), true);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-live-mid', clock)).lastNotifiedJstDate, '2026-03-08');

  // Another slot on 2026-03-08 MUST NOT send a second message!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-live-mid-2', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushed.length, 1);
});

test('fault injection: failed Day D -> Day D+1 rollover after Day D LINE 429 never marks Day D sent and still delivers with new retryKey on retry', async () => {
  let clock = new Date('2026-03-07T14:59:00Z'); // Sat 2026-03-07 23:59 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-roll-fail-1', { startAt: new Date('2026-03-08T01:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-roll-fail-2', { startAt: new Date('2026-03-08T01:30:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-roll-500', { customerName: '429ロール失敗客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-roll-500', ['holiday_morning'], new Date(+clock + 1));

  let failRolloverOnce = true;
  const origRollover = store.rolloverFlexDailyNotificationClaim.bind(store);
  store.rolloverFlexDailyNotificationClaim = async (t, input) => {
    if (failRolloverOnce) {
      failRolloverOnce = false;
      throw new Error('simulated transient Firestore failure during Day D -> Day D+1 rollover');
    }
    return origRollover(t, input);
  };

  let failFirstPushWith429 = true;
  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user, _messages, key) => {
      if (failFirstPushWith429) {
        failFirstPushWith429 = false;
        throw new LineMessagingError('http', 429);
      }
      pushed.push({ user, key, jstDate: jstDateString(clock) });
      return 'sent';
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Attempt 1 (2026-03-07 23:59 JST): explicit LINE 429 -> clears pushAttempted -> HTTP 503
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-roll-fail-1', batchNumber: 1 }),
  })).status, 503);

  // Advance across JST midnight to 2026-03-08 00:01 JST
  clock = new Date('2026-03-07T15:01:00Z');

  // Attempt 2: rollover throws -> HTTP 503, Day D claim MUST NOT be marked sent!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-roll-fail-1', batchNumber: 1 }),
  })).status, 503);
  const dispId = refillTaskId({ tenantId, slotId: 'slot-roll-fail-1', batchNumber: 1 });
  const keyForDate = (d) => {
    const buf = createHash('sha256').update(JSON.stringify([dispId, 'u-roll-500', d])).digest();
    buf[6] = (buf[6] & 0x0f) | 0x40;
    buf[8] = (buf[8] & 0x3f) | 0x80;
    const h = buf.subarray(0, 16).toString('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
  };
  const keyDayD = keyForDate('2026-03-07');
  const keyDayD1 = keyForDate('2026-03-08');
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-roll-500', jstDate: '2026-03-07', dispatchId: dispId, slotId: 'slot-roll-fail-1', retryKey: keyDayD,
    }),
    'owned_pending',
    'failed rollover must NEVER falsely mark Day D claim as owned_sent',
  );
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-roll-500', '2026-03-08'), false);

  // Attempt 3: rollover succeeds -> actually delivers push on 2026-03-08 with NEW Day D+1 retryKey -> Day D+1 owned_sent, Day D deleted!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-roll-fail-1', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, [{ user: 'u-roll-500', key: keyDayD1, jstDate: '2026-03-08' }]);
  assert.notEqual(keyDayD, keyDayD1, 'Day D+1 rollover must use a distinct retryKey bound to Day D+1');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-roll-500', '2026-03-07'), false);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-roll-500', jstDate: '2026-03-08', dispatchId: dispId, slotId: 'slot-roll-fail-1', retryKey: keyDayD1,
    }),
    'owned_sent',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-roll-500', clock)).lastNotifiedJstDate, '2026-03-08');

  // Another slot on 2026-03-08 MUST NOT double-send!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-roll-fail-2', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushed.length, 1);
});

test('single-claim invariant (Invariant 4): same-day 409 already_accepted confirms single claimJstDate, and same-day retry 429/400 after 500 preserves ambiguous claim', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 2026-03-07 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sameday-409-a', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sameday-409-b', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sameday-r429', { startAt: new Date('2026-03-07T04:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sameday-r400', { startAt: new Date('2026-03-07T04:30:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-sd-409', { customerName: '同日409客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-sd-409', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-sd-r429', { customerName: '再送429客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-sd-r429', ['holiday_afternoon'], new Date(+clock + 2));
  await store.upsertWaitlistProfile(tenantId, 'u-sd-r400', { customerName: '再送400客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-sd-r400', ['holiday_afternoon'], new Date(+clock + 3));

  const acceptedKeys = new Set();
  const fetchCalls = [];
  const callCountByUser = new Map();
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_A: 'token-fixture' },
    fetch: async (_url, init) => {
      const retryHeader = init.headers['X-Line-Retry-Key'];
      const payload = JSON.parse(init.body);
      const count = (callCountByUser.get(payload.to) ?? 0) + 1;
      callCountByUser.set(payload.to, count);
      fetchCalls.push({ to: payload.to, retryKey: retryHeader, jstDate: jstDateString(clock), count });
      if (payload.to === 'u-sd-r429') {
        return new Response(null, { status: count === 1 ? 500 : 429 });
      }
      if (payload.to === 'u-sd-r400') {
        return new Response(null, { status: count === 1 ? 500 : 400 });
      }
      if (retryHeader && acceptedKeys.has(retryHeader)) {
        return new Response(null, { status: 409, headers: { 'X-Line-Accepted-Request-Id': 'req-same-day' } });
      }
      if (retryHeader) acceptedKeys.add(retryHeader);
      return new Response('{}', { status: 200 });
    },
  });

  // Fail post-push Firestore write once after same-day LINE 200 for u-sd-409!
  let failPostPushOnce = true;
  const origRecord = store.recordRefillPushSucceeded.bind(store);
  store.recordRefillPushSucceeded = async (t, input) => {
    if (failPostPushOnce && input.userId === 'u-sd-409') {
      failPostPushOnce = false;
      throw new Error('simulated Firestore failure after same-day LINE 200');
    }
    return origRecord(t, input);
  };

  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: lineClient.pushMessage,
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Part A: Same-day 200 + DB fail -> HTTP 503 -> same-day retry gets 409 already_accepted -> confirms single claimJstDate as owned_sent!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sameday-409-a', batchNumber: 1 }),
  })).status, 503);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sameday-409-a', batchNumber: 1 }),
  })).status, 204);
  const sd409Calls = fetchCalls.filter((c) => c.to === 'u-sd-409');
  assert.equal(sd409Calls.length, 2);
  assert.equal(sd409Calls[0].retryKey, sd409Calls[1].retryKey);
  const disp409Id = refillTaskId({ tenantId, slotId: 'slot-sameday-409-a', batchNumber: 1 });
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-sd-409', jstDate: '2026-03-07', dispatchId: disp409Id, slotId: 'slot-sameday-409-a', retryKey: sd409Calls[0].retryKey,
    }),
    'owned_sent',
    'same-day 409 already_accepted must confirm single claimJstDate as owned_sent',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-sd-409', clock)).lastNotifiedJstDate, '2026-03-07');
  // Another slot on same day MUST NOT double-notify u-sd-409!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sameday-409-b', batchNumber: 1 }),
  })).status, 204);
  assert.equal(fetchCalls.filter((c) => c.to === 'u-sd-409').length, 2);

  // Part B: Same-day retry 429 (after prior 500 -> wasAlreadyAttempted === true) preserves pushAttempted & owned_pending even after slot close!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sameday-r429', batchNumber: 1 }),
  })).status, 503); // 500
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sameday-r429', batchNumber: 1 }),
  })).status, 503); // retry 429 -> must NOT clear pushAttempted!
  await store.closeSlot(tenantId, { slotId: 'slot-sameday-r429', reason: 'staff_cancelled' });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sameday-r429', batchNumber: 1 }),
  })).status, 204);
  const r429Key = fetchCalls.find((c) => c.to === 'u-sd-r429').retryKey;
  const dispR429Id = refillTaskId({ tenantId, slotId: 'slot-sameday-r429', batchNumber: 1 });
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-sd-r429', jstDate: '2026-03-07', dispatchId: dispR429Id, slotId: 'slot-sameday-r429', retryKey: r429Key,
    }),
    'owned_pending',
    'retry 429 after prior 500 must keep owned_pending (never release or mark sent)',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-sd-r429', clock)).lastNotifiedJstDate, undefined);

  // Part C: Same-day retry 400 (after prior 500 -> wasAlreadyAttempted === true) records permanentFailed WITHOUT releasing ambiguous owned_pending claim!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sameday-r400', batchNumber: 1 }),
  })).status, 503); // 500
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sameday-r400', batchNumber: 1 }),
  })).status, 204); // retry 400 -> failedUserIds + permanentFailed=true, claim stays owned_pending!
  const r400Key = fetchCalls.find((c) => c.to === 'u-sd-r400').retryKey;
  const dispR400Id = refillTaskId({ tenantId, slotId: 'slot-sameday-r400', batchNumber: 1 });
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-sd-r400', jstDate: '2026-03-07', dispatchId: dispR400Id, slotId: 'slot-sameday-r400', retryKey: r400Key,
    }),
    'owned_pending',
    'retry 400 after prior 500 must keep ambiguous Day D claim as owned_pending (never release or mark sent)',
  );
  assert.deepEqual((await store.getRefillDispatch(tenantId, dispR400Id)).failedUserIds, ['u-sd-r400']);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-sd-r400', clock)).lastNotifiedJstDate, undefined);
});

test('fault injection: LINE 400 with failing recordRefillPushPermanentFailure releases daily claim via fallback safely on BOTH slot close AND open-slot redelivery (claim_lost)', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-400-txfail-close', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-400-txfail-open', { startAt: new Date('2026-03-07T02:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-400-txfail-other-1', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-400-txfail-other-2', { startAt: new Date('2026-03-07T02:45:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-400-txfail-a', { customerName: '400書込失敗A', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-400-txfail-a', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-400-txfail-b', { customerName: '400書込失敗B', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-400-txfail-b', ['holiday_morning'], new Date(+clock + 2));

  // Simulate failure on BOTH atomic recordRefillPushPermanentFailure AND markPermanentFailedUserId dispatch write!
  const origRecordPermFail = store.recordRefillPushPermanentFailure.bind(store);
  store.recordRefillPushPermanentFailure = async (t, input) => {
    if (input.userId === 'u-400-txfail-a' || input.userId === 'u-400-txfail-b') {
      throw new Error('simulated Firestore dispatch write error after LINE 400');
    }
    return origRecordPermFail(t, input);
  };
  const origUpdateDispatch = store.updateRefillDispatch.bind(store);
  store.updateRefillDispatch = async (t, id, lease, update) => {
    if ('markPermanentFailedUserId' in update && (update.markPermanentFailedUserId === 'u-400-txfail-a' || update.markPermanentFailedUserId === 'u-400-txfail-b')) {
      throw new Error('simulated Firestore markPermanentFailedUserId failure');
    }
    return origUpdateDispatch(t, id, lease, update);
  };

  let failWith400 = true;
  const pushed = [];
  let pushAttempts = 0;
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user) => {
      pushAttempts++;
      if (failWith400) throw new LineMessagingError('http', 400);
      pushed.push(user);
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Attempt 1 on slot-400-txfail-close (u-400-txfail-a): LINE 400 -> fallback releases daily claim directly -> HTTP 503
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-txfail-close', batchNumber: 1 }),
  })).status, 503);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-400-txfail-a', '2026-03-07'), false);

  // Subcase A: Slot closes BEFORE redelivery -> interrupted cleanup returns 204, Day D stays free and NOT sent!
  await store.closeSlot(tenantId, { slotId: 'slot-400-txfail-close', reason: 'staff_cancelled' });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-txfail-close', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-400-txfail-a', '2026-03-07'), false);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-400-txfail-a', clock)).lastNotifiedJstDate, undefined);

  // Notify u-400-txfail-a on other-1 so u-400-txfail-b is selected next for slot-400-txfail-open
  failWith400 = false;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-txfail-other-1', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-400-txfail-a']);

  // Subcase B: Attempt 1 on slot-400-txfail-open (u-400-txfail-b): LINE 400 -> fallback releases daily claim -> HTTP 503
  failWith400 = true;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-txfail-open', batchNumber: 1 }),
  })).status, 503);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-400-txfail-b', '2026-03-07'), false);

  // Slot stays OPEN on redelivery: beginRefillPushAttempt MUST return claim_lost (ZERO re-push, NO claim recreation, NO Day D sent)!
  failWith400 = false;
  const attemptsBeforeRedelivery = pushAttempts;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-txfail-open', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushAttempts, attemptsBeforeRedelivery, 'redelivery after fallback claim release must NOT re-push (claim_lost)');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-400-txfail-b', '2026-03-07'), false);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-400-txfail-b', clock)).lastNotifiedJstDate, undefined);

  // u-400-txfail-b is still eligible and notified on another open slot today!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-400-txfail-other-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-400-txfail-a', 'u-400-txfail-b']);
});

test('single-claim invariant (Invariant 3 #2): pushAttempted=true (Day D 5xx or 200+DB-fail) crossing JST midnight skips safely without pushing, touching Day D+1, or marking Day D sent', async () => {
  let clock = new Date('2026-03-07T14:59:00Z'); // Sat 2026-03-07 23:59 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sc-500-d1', { startAt: new Date('2026-03-08T01:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sc-200fail-d1', { startAt: new Date('2026-03-08T01:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sc-day2-other-1', { startAt: new Date('2026-03-08T01:30:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sc-day2-other-2', { startAt: new Date('2026-03-08T01:45:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-sc-500', { customerName: '跨ぎ500客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-sc-500', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-sc-200fail', { customerName: '跨ぎ200障害客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-sc-200fail', ['holiday_morning'], new Date(+clock + 2));

  let fail200DbOnce = true;
  const origRecord = store.recordRefillPushSucceeded.bind(store);
  store.recordRefillPushSucceeded = async (t, input) => {
    if (fail200DbOnce && input.userId === 'u-sc-200fail') {
      fail200DbOnce = false;
      throw new Error('simulated DB failure after Day D LINE 200');
    }
    return origRecord(t, input);
  };

  let fail500Once = true;
  const pushCalls = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user, _messages, key) => {
      pushCalls.push({ user, key, jstDate: jstDateString(clock) });
      if (user === 'u-sc-500' && fail500Once) {
        fail500Once = false;
        throw new LineMessagingError('http', 500);
      }
      return 'sent';
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Day D (23:59 JST): u-sc-500 gets LINE 500 -> HTTP 503; u-sc-200fail gets LINE 200 + DB failure -> HTTP 503
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-500-d1', batchNumber: 1 }),
  })).status, 503);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-200fail-d1', batchNumber: 1 }),
  })).status, 503);
  assert.equal(pushCalls.length, 2);
  const key500 = pushCalls[0].key;
  const key200 = pushCalls[1].key;

  // Cross JST midnight to Day D+1 (2026-03-08 00:01 JST)
  clock = new Date('2026-03-07T15:01:00Z');

  // Redeliveries of BOTH slots on Day D+1 MUST return 204 WITHOUT calling LINE, WITHOUT touching Day D+1, and WITHOUT marking Day D sent!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-500-d1', batchNumber: 1 }),
  })).status, 204);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-200fail-d1', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushCalls.length, 2, 'must NOT call LINE on Day D+1 for pushAttempted=true Day D recipients');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-sc-500', '2026-03-08'), false, 'Day D+1 claim must NOT be touched');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-sc-200fail', '2026-03-08'), false, 'Day D+1 claim must NOT be touched');
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-sc-500', clock)).lastNotifiedJstDate, undefined, 'Day D must NOT be marked sent');
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-sc-200fail', clock)).lastNotifiedJstDate, undefined, 'Day D must NOT be marked sent');

  const disp500Id = refillTaskId({ tenantId, slotId: 'slot-sc-500-d1', batchNumber: 1 });
  const disp200Id = refillTaskId({ tenantId, slotId: 'slot-sc-200fail-d1', batchNumber: 1 });
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-sc-500', jstDate: '2026-03-07', dispatchId: disp500Id, slotId: 'slot-sc-500-d1', retryKey: key500,
    }),
    'owned_pending',
  );
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-sc-200fail', jstDate: '2026-03-07', dispatchId: disp200Id, slotId: 'slot-sc-200fail-d1', retryKey: key200,
    }),
    'owned_pending',
  );

  // Other open slots on Day D+1 cleanly notify each user once!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-day2-other-1', batchNumber: 1 }),
  })).status, 204);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-day2-other-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushCalls.slice(2).map((c) => ({ user: c.user, jstDate: c.jstDate })), [
    { user: 'u-sc-500', jstDate: '2026-03-08' },
    { user: 'u-sc-200fail', jstDate: '2026-03-08' },
  ]);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-sc-500', clock)).lastNotifiedJstDate, '2026-03-08');
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-sc-200fail', clock)).lastNotifiedJstDate, '2026-03-08');
});

test('fault injection (Round 7): beginRefillPushAttempt evaluates live now() inside transaction AND total DB outage after LINE 400 + slot close never falsely marks sent/owned_sent/lastNotifiedJstDate', async () => {
  // Part 1: Clock crosses JST midnight INSIDE beginRefillPushAttempt transaction -> returns date_rolled_over without setting pushAttempted!
  let clock = new Date('2026-03-07T14:59:59Z'); // Sat 2026-03-07 23:59:59 JST
  let calls = 0;
  const advancingNow = () => {
    calls++;
    // Advance clock past JST midnight right when beginRefillPushAttempt calls now() inside its transaction!
    if (calls >= 1) return clock;
    return clock;
  };
  const store = createInMemoryFirestoreAdapter(advancingNow);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r7-in-tx-mid', { startAt: new Date('2026-03-08T01:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r7-in-tx-other', { startAt: new Date('2026-03-08T01:30:00Z'), durationMinutes: 45 });
  await store.upsertWaitlistProfile(tenantId, 'u-r7-intx', { customerName: 'Tx内跨ぎ客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r7-intx', ['holiday_morning'], new Date(+clock + 1));

  // Wrap beginRefillPushAttempt to advance clock RIGHT BEFORE passing live `now` into the real transaction!
  let flippedInTx = false;
  const origBegin = store.beginRefillPushAttempt.bind(store);
  store.beginRefillPushAttempt = async (t, input) => {
    assert.equal(typeof input.now, 'function', 'waitlist-refill must pass live now() callback to beginRefillPushAttempt');
    const wrappedInput = {
      ...input,
      now: () => {
        if (!flippedInTx) {
          flippedInTx = true;
          clock = new Date('2026-03-07T15:00:01Z'); // Crosses midnight inside the transaction!
        }
        return input.now();
      },
    };
    return origBegin(t, wrappedInput);
  };

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now: advancingNow,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user) => { pushed.push({ user, jstDate: jstDateString(clock) }); },
  });
  const app = createRefillNotifyHandler(queue, notify);

  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r7-in-tx-mid', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, [{ user: 'u-r7-intx', jstDate: '2026-03-08' }]);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r7-intx', '2026-03-07'), false);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r7-intx', '2026-03-08'), true);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r7-in-tx-other', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushed.length, 1);

  // Part 2: LINE 400 followed by ALL Firestore writes failing -> slot closes -> interrupted cleanup MUST NOT write sent/owned_sent/lastNotifiedJstDate!
  await store.createSlot(tenantId, 'slot-r7-400-total', { startAt: new Date('2026-03-08T02:00:00Z'), durationMinutes: 45 });
  await store.upsertWaitlistProfile(tenantId, 'u-r7-400-total', { customerName: '全障害400客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r7-400-total', ['holiday_morning'], new Date(+clock + 2));

  let failAllAfter400 = true;
  const origPermFail = store.recordRefillPushPermanentFailure.bind(store);
  store.recordRefillPushPermanentFailure = async (t, input) => {
    if (failAllAfter400 && input.userId === 'u-r7-400-total') throw new Error('total DB outage (permFail)');
    return origPermFail(t, input);
  };
  const origRelease = store.releaseFlexDailyNotificationClaim.bind(store);
  store.releaseFlexDailyNotificationClaim = async (t, input) => {
    if (failAllAfter400 && input.userId === 'u-r7-400-total') throw new Error('total DB outage (release)');
    return origRelease(t, input);
  };
  const origUpdate = store.updateRefillDispatch.bind(store);
  store.updateRefillDispatch = async (t, id, lease, update) => {
    if (failAllAfter400 && 'markPermanentFailedUserId' in update && update.markPermanentFailedUserId === 'u-r7-400-total') {
      throw new Error('total DB outage (markPermanentFailed)');
    }
    return origUpdate(t, id, lease, update);
  };

  const notify400 = createWaitlistRefill({
    getStore: () => store,
    now: advancingNow,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async () => { throw new LineMessagingError('http', 400); },
  });
  const app400 = createRefillNotifyHandler(queue, notify400);

  // Attempt 1: LINE 400 + ALL Firestore writes fail -> HTTP 503
  assert.equal((await app400.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r7-400-total', batchNumber: 1 }),
  })).status, 503);

  // DB recovers, slot closes before redelivery!
  failAllAfter400 = false;
  await store.closeSlot(tenantId, { slotId: 'slot-r7-400-total', reason: 'staff_cancelled' });

  // Redelivery runs interrupted cleanup -> returns 204, MUST NOT mark notifiedUserIds, owned_sent, or lastNotifiedJstDate!
  assert.equal((await app400.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r7-400-total', batchNumber: 1 }),
  })).status, 204);
  const totalDispId = refillTaskId({ tenantId, slotId: 'slot-r7-400-total', batchNumber: 1 });
  const totalDisp = await store.getRefillDispatch(tenantId, totalDispId);
  assert.deepEqual(totalDisp.notifiedUserIds, [], 'undelivered user must NOT be marked notified');
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r7-400-total', clock)).lastNotifiedJstDate, undefined, 'lastNotifiedJstDate must NOT be set');
  const kBuf = createHash('sha256').update(JSON.stringify([totalDispId, 'u-r7-400-total', '2026-03-08'])).digest();
  kBuf[6] = (kBuf[6] & 0x0f) | 0x40;
  kBuf[8] = (kBuf[8] & 0x3f) | 0x80;
  const kh = kBuf.subarray(0, 16).toString('hex');
  const totalKey = `${kh.slice(0, 8)}-${kh.slice(8, 12)}-${kh.slice(12, 16)}-${kh.slice(16, 20)}-${kh.slice(20, 32)}`;
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r7-400-total', jstDate: '2026-03-08', dispatchId: totalDispId, slotId: 'slot-r7-400-total', retryKey: totalKey,
    }),
    'owned_pending',
    'uncertain claim must stay owned_pending and NEVER be falsely promoted to owned_sent',
  );
});

test('single-claim invariant (Invariant 3 #1): unattempted and initial-429-reset recipients roll over atomically across JST midnight, and skip safely if Day D+1 already claimed', async () => {
  let clock = new Date('2026-03-07T14:59:00Z'); // Sat 2026-03-07 23:59 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sc-roll-claimed-1', { startAt: new Date('2026-03-08T01:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sc-roll-claimed-2', { startAt: new Date('2026-03-08T01:30:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-sc-roll-taken', { customerName: '翌日既確保客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-sc-roll-taken', ['holiday_morning'], new Date(+clock + 1));

  let return429Once = true;
  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user, _messages, key) => {
      if (return429Once) {
        return429Once = false;
        throw new LineMessagingError('http', 429);
      }
      pushed.push({ user, key, jstDate: jstDateString(clock) });
      return 'sent';
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Day D (23:59 JST): initial 429 -> clears pushAttempted -> HTTP 503
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-roll-claimed-1', batchNumber: 1 }),
  })).status, 503);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-sc-roll-taken', '2026-03-07'), true);

  // Cross JST midnight to Day D+1 (00:01 JST) and let another slot claim & notify u-sc-roll-taken on Day D+1 first!
  clock = new Date('2026-03-07T15:01:00Z');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-roll-claimed-2', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].jstDate, '2026-03-08');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-sc-roll-taken', '2026-03-08'), true);

  // Now slot-sc-roll-claimed-1 redelivers on Day D+1 -> rollover releases Day D, sees Day D+1 already_claimed -> skips safely (204, zero duplicate send, Day D+1 untouched)!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-roll-claimed-1', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushed.length, 1, 'must NOT double-send when Day D+1 is already claimed by another slot');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-sc-roll-taken', '2026-03-07'), false, 'stale Day D claim must be released');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-sc-roll-taken', '2026-03-08'), true, 'Day D+1 claim owned by slot 2 must remain intact');
});

test('single-claim invariant (Invariant 2): post-commit JST midnight guard right after beginRefillPushAttempt skips safely without calling LINE or touching Day D+1 (both initial and retry gates)', async () => {
  let clock = new Date('2026-03-07T14:59:50Z'); // Sat 2026-03-07 23:59:50 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sc-pc-init-1', { startAt: new Date('2026-03-08T01:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sc-pc-init-2', { startAt: new Date('2026-03-08T01:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sc-pc-retry-1', { startAt: new Date('2026-03-08T01:30:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-sc-pc-retry-2', { startAt: new Date('2026-03-08T01:45:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-sc-pc-init', { customerName: '初回直後跨ぎ客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-sc-pc-init', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-sc-pc-retry', { customerName: '再送直後跨ぎ客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-sc-pc-retry', ['holiday_morning'], new Date(+clock + 2));

  let flipInitialPostCommit = true;
  let retryBeginCount = 0;
  const origBegin = store.beginRefillPushAttempt.bind(store);
  store.beginRefillPushAttempt = async (t, input) => {
    const res = await origBegin(t, input);
    if (flipInitialPostCommit && input.userId === 'u-sc-pc-init' && res.status === 'ready') {
      flipInitialPostCommit = false;
      clock = new Date('2026-03-07T15:00:01Z'); // Sun 2026-03-08 00:00:01 JST
    }
    if (input.userId === 'u-sc-pc-retry' && res.status === 'ready') {
      retryBeginCount++;
      if (retryBeginCount === 2) {
        clock = new Date('2026-03-07T15:00:01Z'); // Sun 2026-03-08 00:00:01 JST right after retry gate commit!
      }
    }
    return res;
  };

  let failRetryFirstWith500 = true;
  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user, _messages, key) => {
      if (user === 'u-sc-pc-retry' && failRetryFirstWith500) {
        failRetryFirstWith500 = false;
        throw new LineMessagingError('http', 500);
      }
      pushed.push({ user, key, jstDate: jstDateString(clock) });
      return 'sent';
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Part A: Initial gate commits on Day D, clock crosses to Day D+1 right before push() ->
  // MUST skip without calling LINE, without touching Day D+1, without marking Day D sent, returning 204!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-pc-init-1', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushed.length, 0, 'post-commit midnight guard must NOT call LINE');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-sc-pc-init', '2026-03-08'), false, 'must NOT touch Day D+1');
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-sc-pc-init', clock)).lastNotifiedJstDate, undefined, 'must NOT mark Day D sent');

  // Another slot on Day D+1 cleanly notifies u-sc-pc-init once!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-pc-init-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed.map((p) => ({ user: p.user, jstDate: p.jstDate })), [{ user: 'u-sc-pc-init', jstDate: '2026-03-08' }]);

  // Part B: Retry gate (reset clock to Day D 23:59:50 JST for u-sc-pc-retry)
  clock = new Date('2026-03-07T14:59:50Z');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-pc-retry-1', batchNumber: 1 }),
  })).status, 503); // Day D LINE 500

  clock = new Date('2026-03-07T14:59:59Z');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-pc-retry-1', batchNumber: 1 }),
  })).status, 204); // Retry gate commits on Day D, clock crosses to Day D+1 right before push -> skips safely!
  assert.equal(pushed.length, 1, 'retry gate post-commit midnight guard must NOT call LINE');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-sc-pc-retry', '2026-03-08'), false, 'must NOT touch Day D+1');
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-sc-pc-retry', clock)).lastNotifiedJstDate, undefined, 'must NOT mark Day D sent');

  // Another slot on Day D+1 cleanly notifies u-sc-pc-retry once!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-sc-pc-retry-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed.map((p) => ({ user: p.user, jstDate: p.jstDate })), [
    { user: 'u-sc-pc-init', jstDate: '2026-03-08' },
    { user: 'u-sc-pc-retry', jstDate: '2026-03-08' },
  ]);
});

test('single-claim invariant (Invariant 2): beginRefillPushAttempt atomically rejects stopped flexWaitlist or deactivated menu inside transaction and releases claim for backup candidate', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut-live', { name: 'カット', durationMinutes: 45 });
  await store.createMenu(tenantId, 'cut-off', { name: '限定メニュー', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-tx-reval-1', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-tx-reval-2', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-tx-stop', { customerName: 'Tx停止客', visitType: 'new', menuId: 'cut-live' });
  await store.saveFlexWaitlist(tenantId, 'u-tx-stop', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-tx-menuoff', { customerName: 'Tx非公開客', visitType: 'new', menuId: 'cut-off' });
  await store.saveFlexWaitlist(tenantId, 'u-tx-menuoff', ['holiday_morning'], new Date(+clock + 2));
  await store.upsertWaitlistProfile(tenantId, 'u-tx-backup', { customerName: 'Tx補欠客', visitType: 'new', menuId: 'cut-live' });
  await store.saveFlexWaitlist(tenantId, 'u-tx-backup', ['holiday_morning'], new Date(+clock + 3));

  // Mutate state RIGHT BEFORE beginRefillPushAttempt runs (AFTER pre-push revalidateFlexRecipient already passed!)
  let deletedStop = false;
  let deactivatedMenu = false;
  const origBegin = store.beginRefillPushAttempt.bind(store);
  store.beginRefillPushAttempt = async (t, input) => {
    if (!deletedStop && input.userId === 'u-tx-stop') {
      deletedStop = true;
      await store.deleteFlexWaitlist(t, 'u-tx-stop');
    }
    if (!deactivatedMenu && input.userId === 'u-tx-menuoff') {
      deactivatedMenu = true;
      await store.setMenuActive(t, 'cut-off', false);
    }
    return origBegin(t, input);
  };

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    push: async (_t, user) => { pushed.push(user); },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // u-tx-stop fails in-tx flexWaitlist check -> claim released; u-tx-menuoff fails in-tx menu check -> claim released; u-tx-backup is promoted and notified!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-tx-reval-1', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-tx-backup']);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-tx-stop', '2026-03-07'), false);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-tx-menuoff', '2026-03-07'), false);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-tx-backup', '2026-03-07'), true);
});

test('fault injection (Round 8): initial explicit LINE 429 clears pushAttempted so slot close or active-app interrupt releases daily claim for another slot today', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r8-429-close', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r8-429-app', { startAt: new Date('2026-03-07T02:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r8-429-other-1', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r8-429-other-2', { startAt: new Date('2026-03-07T02:45:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-r8-429-a', { customerName: '429客A', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r8-429-a', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-r8-429-b', { customerName: '429客B', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r8-429-b', ['holiday_morning'], new Date(+clock + 2));

  let return429 = true;
  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user) => {
      if (return429) throw new LineMessagingError('http', 429);
      pushed.push(user);
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Initial attempts hit explicit LINE 429 -> clearRefillPushAttemptOnRateLimit resets pushAttempted -> HTTP 503
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r8-429-close', batchNumber: 1 }),
  })).status, 503);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r8-429-app', batchNumber: 1 }),
  })).status, 503);

  // Close slot-r8-429-close and submit active app on slot-r8-429-app before redelivery!
  await store.closeSlot(tenantId, { slotId: 'slot-r8-429-close', reason: 'staff_cancelled' });
  await store.submitApplication(tenantId, {
    applicationId: 'app-r8-429-int',
    slotId: 'slot-r8-429-app',
    userId: 'u-r8-interrupter',
    customerName: '割込客',
    visitType: 'new',
    menuId: 'cut',
  });

  // Redeliveries release BOTH daily claims cleanly!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r8-429-close', batchNumber: 1 }),
  })).status, 204);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r8-429-app', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r8-429-a', '2026-03-07'), false);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r8-429-b', '2026-03-07'), false);

  // Both undelivered users are notified cleanly on other open slots today!
  return429 = false;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r8-429-other-1', batchNumber: 1 }),
  })).status, 204);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r8-429-other-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-r8-429-a', 'u-r8-429-b']);
});

test('fault injection (Round 11 #1): expired Worker 1 fallback claim release after initial 400 is ignored by lease fence while Worker 2 retries, preventing same-day duplicate send', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r11-fence-1', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r11-fence-2', { startAt: new Date('2026-03-07T02:30:00Z'), durationMinutes: 45 });
  await store.upsertWaitlistProfile(tenantId, 'u-r11-fence', { customerName: 'リースフェンス客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r11-fence', ['holiday_morning'], new Date(+clock + 1));

  // Worker 1: initial LINE 400 -> recordRefillPushPermanentFailure fails transiently -> pauses right before fallback releaseFlexDailyNotificationClaim!
  let failPermFailOnce = true;
  const origPermFail = store.recordRefillPushPermanentFailure.bind(store);
  store.recordRefillPushPermanentFailure = async (t, input) => {
    if (failPermFailOnce && input.userId === 'u-r11-fence') {
      failPermFailOnce = false;
      throw new Error('simulated transient Firestore failure on recordRefillPushPermanentFailure');
    }
    return origPermFail(t, input);
  };

  let releaseFallbackGateResolve;
  const releaseFallbackReached = new Promise((resolve) => { releaseFallbackGateResolve = resolve; });
  let allowWorker1FallbackResolve;
  const allowWorker1Fallback = new Promise((resolve) => { allowWorker1FallbackResolve = resolve; });
  let fallbackResult;
  const origRelease = store.releaseFlexDailyNotificationClaim.bind(store);
  store.releaseFlexDailyNotificationClaim = async (t, input) => {
    releaseFallbackGateResolve();
    await allowWorker1Fallback;
    fallbackResult = await origRelease(t, input);
    return fallbackResult;
  };

  let worker2MidPushResolve;
  const worker2MidPush = new Promise((resolve) => { worker2MidPushResolve = resolve; });
  let allowWorker2PushFinishResolve;
  const allowWorker2PushFinish = new Promise((resolve) => { allowWorker2PushFinishResolve = resolve; });

  let pushCall = 0;
  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user, _messages, key) => {
      pushCall++;
      if (pushCall === 1) {
        throw new LineMessagingError('http', 400); // Worker 1 hits initial 400
      }
      if (pushCall === 2) {
        // Worker 2 is actively mid-push while Worker 1's stale fallback runs!
        worker2MidPushResolve();
        await allowWorker2PushFinish;
      }
      pushed.push({ user, key, call: pushCall });
      return 'sent';
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Start Worker 1 -> pauses right before fallback releaseFlexDailyNotificationClaim
  const worker1Promise = app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-fence-1', batchNumber: 1 }),
  });
  await releaseFallbackReached;

  // Advance clock past Worker 1's 25s lease so Worker 2 acquires a fresh leaseId!
  clock = new Date(clock.getTime() + 30_000);
  const worker2Promise = app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-fence-1', batchNumber: 1 }),
  });
  await worker2MidPush;

  // While Worker 2 is actively pushing, resume expired Worker 1's fallback claim release!
  allowWorker1FallbackResolve();
  const worker1Res = await worker1Promise;
  assert.equal(worker1Res.status, 503);
  assert.equal(fallbackResult, false, 'stale-leased Worker 1 fallback release MUST be ignored (false)');
  assert.equal(
    await store.hasFlexDailyNotification(tenantId, 'u-r11-fence', '2026-03-07'),
    true,
    'Worker 2 active daily claim must NOT be deleted by expired Worker 1 fallback',
  );

  // Finish Worker 2 push -> commits owned_sent cleanly!
  allowWorker2PushFinishResolve();
  const worker2Res = await worker2Promise;
  assert.equal(worker2Res.status, 204);
  assert.equal(pushed.length, 1);

  // Another open slot today MUST NOT send a second flex notification!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-fence-2', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushed.length, 1, 'lease fence must prevent same-day duplicate send on another slot');
});

test('fault injection (Round 11 #2a & #2b): initial 429 transient reset failure recovers and releases on close, while 200+DB-fail or 500 followed by 429 never mis-releases', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r11-429-rec', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r11-429-rec-other', { startAt: new Date('2026-03-07T02:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r11-200-429', { startAt: new Date('2026-03-07T04:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r11-500-429', { startAt: new Date('2026-03-07T04:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r11-aft-other', { startAt: new Date('2026-03-07T04:30:00Z'), durationMinutes: 45 });

  // Morning user (Test 2a): initial 429 + 1 transient failure in clearRefillPushAttemptOnRateLimit -> subsequent 429s -> close -> released!
  await store.upsertWaitlistProfile(tenantId, 'u-r11-429-rec', { customerName: '429回復客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r11-429-rec', ['holiday_morning'], new Date(+clock + 1));

  // Afternoon users (Test 2b):
  // - u-r11-200-429: Attempt 1 gets LINE 200 + DB fail, Attempt 2 gets LINE 429, then close -> claim MUST stay protected!
  // - u-r11-500-429: Attempt 1 gets LINE 500, Attempt 2 gets LINE 429, then close -> claim MUST stay protected!
  await store.upsertWaitlistProfile(tenantId, 'u-r11-200-429', { customerName: '200後429客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r11-200-429', ['holiday_afternoon'], new Date(+clock + 2));
  await store.upsertWaitlistProfile(tenantId, 'u-r11-500-429', { customerName: '500後429客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r11-500-429', ['holiday_afternoon'], new Date(+clock + 3));

  // Fail clearRefillPushAttemptOnRateLimit ONCE on u-r11-429-rec!
  let failResetOnce = true;
  let resetCalls = 0;
  const origReset = store.clearRefillPushAttemptOnRateLimit.bind(store);
  store.clearRefillPushAttemptOnRateLimit = async (t, input) => {
    resetCalls++;
    if (failResetOnce && input.userId === 'u-r11-429-rec') {
      failResetOnce = false;
      throw new Error('simulated transient tx error on initial 429 reset');
    }
    return origReset(t, input);
  };

  let fail200DbOnce = true;
  const origRecord = store.recordRefillPushSucceeded.bind(store);
  store.recordRefillPushSucceeded = async (t, input) => {
    if (fail200DbOnce && input.userId === 'u-r11-200-429') {
      fail200DbOnce = false;
      throw new Error('simulated DB failure after LINE 200');
    }
    return origRecord(t, input);
  };

  let forceRec429 = true;
  const callsByUser = new Map();
  const delivered = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user) => {
      const n = (callsByUser.get(user) ?? 0) + 1;
      callsByUser.set(user, n);
      if (user === 'u-r11-429-rec' && forceRec429) {
        throw new LineMessagingError('http', 429);
      }
      if (user === 'u-r11-200-429') {
        if (n === 1) {
          delivered.push(user);
          return 'sent';
        }
        throw new LineMessagingError('http', 429);
      }
      if (user === 'u-r11-500-429') {
        throw new LineMessagingError('http', n === 1 ? 500 : 429);
      }
      delivered.push(user);
      return 'sent';
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Test 2a:
  // Attempt 1: initial 429 -> reset fails once, immediate lease-fenced retry succeeds -> HTTP 503
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-429-rec', batchNumber: 1 }),
  })).status, 503);
  assert.equal(resetCalls, 2, 'clearPushAttemptOnRateLimit must immediately retry once after transient failure');
  // Attempt 2: LINE still returns 429 -> still unattempted, resets cleanly -> HTTP 503
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-429-rec', batchNumber: 1 }),
  })).status, 503);
  // Slot closes while all LINE responses were explicit 429 -> redelivery MUST release daily claim!
  await store.closeSlot(tenantId, { slotId: 'slot-r11-429-rec', reason: 'staff_cancelled' });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-429-rec', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r11-429-rec', '2026-03-07'), false, 'claim must NOT be stranded');
  // Another open slot today notifies u-r11-429-rec cleanly!
  forceRec429 = false;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-429-rec-other', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r11-429-rec']);

  // Test 2b:
  // (i) u-r11-200-429: Attempt 1 gets 200 + DB fail -> HTTP 503; Attempt 2 gets 429 -> HTTP 503 -> slot close -> claim MUST stay held!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-200-429', batchNumber: 1 }),
  })).status, 503);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-200-429', batchNumber: 1 }),
  })).status, 503);
  await store.closeSlot(tenantId, { slotId: 'slot-r11-200-429', reason: 'staff_cancelled' });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-200-429', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r11-200-429', '2026-03-07'), true, '200+DB-fail then 429 must NEVER release claim');

  // (ii) u-r11-500-429: Attempt 1 gets 500 -> HTTP 503; Attempt 2 gets 429 -> HTTP 503 -> slot close -> claim MUST stay held!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-500-429', batchNumber: 1 }),
  })).status, 503);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-500-429', batchNumber: 1 }),
  })).status, 503);
  await store.closeSlot(tenantId, { slotId: 'slot-r11-500-429', reason: 'staff_cancelled' });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-500-429', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r11-500-429', '2026-03-07'), true, '500 then 429 must NEVER release claim');

  // Another afternoon slot today MUST NOT double-notify either protected user!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-aft-other', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r11-429-rec', 'u-r11-200-429']);
});

test('fault injection (Round 11 #3): rejection next-batch trigger racing ahead of interrupted Batch 1 cleanup never loses or double-notifies remaining date-specified recipient B', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r11-race-interleave', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r11-race-precheck', { startAt: new Date('2026-03-08T02:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r11-race-normal', { startAt: new Date('2026-03-09T02:30:00Z'), durationMinutes: 45 });

  // Subcase A: Batch 1 sends A -> A applies -> Batch 1 interrupted and PAUSED right before trimRecipientsToProcessed ->
  // staff rejects A -> next-batch trigger supersedes Batch 1 & notifies B -> delayed Batch 1 cleanup resumes!
  await store.createWaitlist(tenantId, 'wl-r11-a1', {
    targetDate: '2026-03-07', userId: 'u-r11-a1', menuId: 'cut', createdAt: new Date(+clock + 1),
  });
  await store.createWaitlist(tenantId, 'wl-r11-b1', {
    targetDate: '2026-03-07', userId: 'u-r11-b1', menuId: 'cut', createdAt: new Date(+clock + 2),
  });

  let cleanupReachedResolve;
  const cleanupReached = new Promise((resolve) => { cleanupReachedResolve = resolve; });
  let allowCleanupResumeResolve;
  const allowCleanupResume = new Promise((resolve) => { allowCleanupResumeResolve = resolve; });

  const origUpdateDispatch = store.updateRefillDispatch.bind(store);
  store.updateRefillDispatch = async (t, id, lease, update) => {
    if (id === refillTaskId({ tenantId, slotId: 'slot-r11-race-interleave', batchNumber: 1 }) && 'trimRecipientsToProcessed' in update) {
      cleanupReachedResolve();
      await allowCleanupResume;
    }
    return origUpdateDispatch(t, id, lease, update);
  };

  let preCheckPauseResolve;
  const preCheckPaused = new Promise((resolve) => { preCheckPauseResolve = resolve; });
  let allowPreCheckResumeResolve;
  const allowPreCheckResume = new Promise((resolve) => { allowPreCheckResumeResolve = resolve; });

  const pushedBySlot = new Map();
  const enqueuedNext = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 2,
    logError: () => {},
    push: async (_t, user, messages) => {
      const slotUri = messages[0].contents.body.contents.find((c) => c.type === 'button').action.uri;
      const slotId = new URL(slotUri).searchParams.get('slotId');
      const list = pushedBySlot.get(slotId) ?? [];
      list.push(user);
      pushedBySlot.set(slotId, list);
      // Right after A is notified on interleave/normal slots, A immediately submits an application!
      if (slotId === 'slot-r11-race-interleave' && user === 'u-r11-a1') {
        await store.submitApplication(tenantId, {
          applicationId: 'app-r11-a1',
          slotId,
          userId: 'u-r11-a1',
          customerName: 'A1',
          visitType: 'new',
          menuId: 'cut',
        });
      }
      if (slotId === 'slot-r11-race-precheck' && user === 'u-r11-a2') {
        await store.submitApplication(tenantId, {
          applicationId: 'app-r11-a2',
          slotId,
          userId: 'u-r11-a2',
          customerName: 'A2',
          visitType: 'new',
          menuId: 'cut',
        });
        // Pause Batch 1 right after A2's push BEFORE it even checks B2!
        preCheckPauseResolve();
        await allowPreCheckResume;
      }
      if (slotId === 'slot-r11-race-normal' && user === 'u-r11-a3') {
        await store.submitApplication(tenantId, {
          applicationId: 'app-r11-a3',
          slotId,
          userId: 'u-r11-a3',
          customerName: 'A3',
          visitType: 'new',
          menuId: 'cut',
        });
      }
    },
  });
  const app = createRefillNotifyHandler(queue, notify);
  const triggerNext = createNextRefillBatchTrigger({
    getStore: () => store,
    now,
    enqueue: async (task) => { enqueuedNext.push(task); },
  });

  // Start Subcase A Batch 1 -> notifies A1 -> A1 applies -> Batch 1 pauses before trimRecipientsToProcessed!
  const batch1Promise = app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-race-interleave', batchNumber: 1 }),
  });
  await cleanupReached;

  // Staff rejects A1 BEFORE Batch 1 cleanup finishes -> triggerNext MUST select B1 and enqueue Batch 2!
  const rej1 = await store.rejectApplication(tenantId, { slotId: 'slot-r11-race-interleave', applicationId: 'app-r11-a1' });
  assert.equal(rej1.status, 'rejected');
  assert.equal(rej1.exhausted, true);
  const nextRes1 = await triggerNext({ tenantId, slotId: 'slot-r11-race-interleave', triggerApplicationId: 'app-r11-a1' });
  assert.deepEqual(nextRes1, { status: 'enqueued', batchNumber: 2 });

  // Batch 2 runs and notifies B1!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-race-interleave', batchNumber: 2 }),
  })).status, 204);

  // Now delayed Batch 1 cleanup resumes -> exits harmlessly (204), B1 notified ONCE!
  allowCleanupResumeResolve();
  assert.equal((await batch1Promise).status, 204);
  assert.deepEqual(pushedBySlot.get('slot-r11-race-interleave'), ['u-r11-a1', 'u-r11-b1']);

  // Subcase B: Batch 1 paused right after A2's push BEFORE checking B2 -> A2 rejected -> Batch 2 runs -> Batch 1 resumes!
  // Lease invalidation on supersession guarantees Batch 1 does NOT duplicate-send B2!
  await store.createWaitlist(tenantId, 'wl-r11-a2', {
    targetDate: '2026-03-08', userId: 'u-r11-a2', menuId: 'cut', createdAt: new Date(+clock + 3),
  });
  await store.createWaitlist(tenantId, 'wl-r11-b2', {
    targetDate: '2026-03-08', userId: 'u-r11-b2', menuId: 'cut', createdAt: new Date(+clock + 4),
  });
  const preCheckBatch1 = app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-race-precheck', batchNumber: 1 }),
  });
  await preCheckPaused;
  const rej2 = await store.rejectApplication(tenantId, { slotId: 'slot-r11-race-precheck', applicationId: 'app-r11-a2' });
  assert.equal(rej2.status, 'rejected');
  const nextRes2 = await triggerNext({ tenantId, slotId: 'slot-r11-race-precheck', triggerApplicationId: 'app-r11-a2' });
  assert.deepEqual(nextRes2, { status: 'enqueued', batchNumber: 2 });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-race-precheck', batchNumber: 2 }),
  })).status, 204);
  allowPreCheckResumeResolve();
  assert.equal((await preCheckBatch1).status, 204);
  assert.deepEqual(pushedBySlot.get('slot-r11-race-precheck'), ['u-r11-a2', 'u-r11-b2'], 'B2 must be notified exactly once with zero duplicate send');

  // Subcase C: Normal order (Batch 1 cleanup finishes BEFORE A3 is rejected) -> B3 still notified exactly once!
  await store.createWaitlist(tenantId, 'wl-r11-a3', {
    targetDate: '2026-03-09', userId: 'u-r11-a3', menuId: 'cut', createdAt: new Date(+clock + 5),
  });
  await store.createWaitlist(tenantId, 'wl-r11-b3', {
    targetDate: '2026-03-09', userId: 'u-r11-b3', menuId: 'cut', createdAt: new Date(+clock + 6),
  });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-race-normal', batchNumber: 1 }),
  })).status, 204);
  const rej3 = await store.rejectApplication(tenantId, { slotId: 'slot-r11-race-normal', applicationId: 'app-r11-a3' });
  assert.equal(rej3.status, 'rejected');
  const nextRes3 = await triggerNext({ tenantId, slotId: 'slot-r11-race-normal', triggerApplicationId: 'app-r11-a3' });
  assert.deepEqual(nextRes3, { status: 'enqueued', batchNumber: 2 });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r11-race-normal', batchNumber: 2 }),
  })).status, 204);
  assert.deepEqual(pushedBySlot.get('slot-r11-race-normal'), ['u-r11-a3', 'u-r11-b3']);
});

test('fault injection (Round 12 #1): in-flight initial flex push receiving 429/400/200 after supersede settles daily claim cleanly via per-recipient pushAttemptLeaseId', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });

  // Subcase A: in-flight initial LINE 429 after supersede -> releases owned_pending claim so another slot today can notify!
  // Subcase B: in-flight initial LINE 200 after supersede -> converges owned_sent + lastNotifiedJstDate so another slot today does NOT double-send!
  // Subcase C: in-flight initial LINE 400 after supersede -> releases owned_pending claim so another slot today can notify!
  await store.createSlot(tenantId, 'slot-r12-sup-429-1', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r12-sup-429-2', { startAt: new Date('2026-03-07T02:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r12-sup-200-1', { startAt: new Date('2026-03-07T04:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r12-sup-200-2', { startAt: new Date('2026-03-07T04:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r12-sup-400-1', { startAt: new Date('2026-03-07T09:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r12-sup-400-2', { startAt: new Date('2026-03-07T09:15:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-r12-429', { customerName: '置換429客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r12-429', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-r12-200', { customerName: '置換200客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r12-200', ['holiday_afternoon'], new Date(+clock + 2));
  await store.upsertWaitlistProfile(tenantId, 'u-r12-400', { customerName: '置換400客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r12-400', ['holiday_evening'], new Date(+clock + 3));

  const gates = {};
  const resumes = {};
  for (const uid of ['u-r12-429', 'u-r12-200', 'u-r12-400']) {
    let r1;
    let r2;
    gates[uid] = { reached: new Promise((res) => { r1 = res; }), reach: r1 };
    resumes[uid] = { wait: new Promise((res) => { r2 = res; }), go: r2 };
  }

  let firstCallDone = new Set();
  const delivered = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user) => {
      if (!firstCallDone.has(user) && gates[user]) {
        firstCallDone.add(user);
        gates[user].reach();
        await resumes[user].wait;
        if (user === 'u-r12-429') throw new LineMessagingError('http', 429);
        if (user === 'u-r12-400') throw new LineMessagingError('http', 400);
        delivered.push(user);
        return 'sent';
      }
      delivered.push(user);
      return 'sent';
    },
  });
  const app = createRefillNotifyHandler(queue, notify);
  const triggerNext = createNextRefillBatchTrigger({
    getStore: () => store,
    now,
    enqueue: async () => {},
  });

  // Helper to run reject -> triggerNext (supersede) while Batch 1 push is in-flight
  const supersedeWhileInFlight = async (slotId, appId) => {
    await store.submitApplication(tenantId, {
      applicationId: appId,
      slotId,
      userId: `u-other-${appId}`,
      customerName: '他応募者',
      visitType: 'new',
      menuId: 'cut',
    });
    const rej = await store.rejectApplication(tenantId, { slotId, applicationId: appId });
    assert.equal(rej.status, 'rejected');
    await triggerNext({ tenantId, slotId, triggerApplicationId: appId });
  };

  // Subcase A: in-flight initial 429 after supersede -> claim released!
  const p429 = app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r12-sup-429-1', batchNumber: 1 }),
  });
  await gates['u-r12-429'].reached;
  await supersedeWhileInFlight('slot-r12-sup-429-1', 'app-r12-sup-429');
  assert.equal(
    (await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r12-sup-429-1', batchNumber: 1 }))).superseded,
    true,
  );
  resumes['u-r12-429'].go();
  assert.equal((await p429).status, 204);
  assert.equal(
    await store.hasFlexDailyNotification(tenantId, 'u-r12-429', '2026-03-07'),
    false,
    'in-flight initial 429 after supersede must atomically release daily claim',
  );
  // Another open morning slot today notifies u-r12-429 cleanly!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r12-sup-429-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r12-429']);

  // Subcase B: in-flight 200 after supersede -> converges owned_sent & blocks 2nd afternoon slot!
  const p200 = app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r12-sup-200-1', batchNumber: 1 }),
  });
  await gates['u-r12-200'].reached;
  await supersedeWhileInFlight('slot-r12-sup-200-1', 'app-r12-sup-200');
  resumes['u-r12-200'].go();
  assert.equal((await p200).status, 204);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r12-200', clock)).lastNotifiedJstDate, '2026-03-07');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r12-sup-200-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r12-429', 'u-r12-200'], 'in-flight 200 after supersede must not allow a 2nd push today');

  // Subcase C: in-flight initial 400 after supersede -> releases owned_pending claim so another evening slot notifies!
  const p400 = app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r12-sup-400-1', batchNumber: 1 }),
  });
  await gates['u-r12-400'].reached;
  await supersedeWhileInFlight('slot-r12-sup-400-1', 'app-r12-sup-400');
  resumes['u-r12-400'].go();
  assert.equal((await p400).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r12-400', '2026-03-07'), false);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r12-sup-400-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r12-429', 'u-r12-200', 'u-r12-400']);
});

test('fault injection (Round 12 #2): timeout redelivery after transient clearSlotNextBatchPending failure never supersedes running Batch 2 or enqueues Batch 3', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r12-timeout', { startAt: new Date('2026-03-07T04:00:00Z'), durationMinutes: 45 });

  await store.createWaitlist(tenantId, 'wl-r12-t1', {
    targetDate: '2026-03-07', userId: 'u-r12-t1', menuId: 'cut', createdAt: new Date(+clock + 1),
  });
  await store.createWaitlist(tenantId, 'wl-r12-t2', {
    targetDate: '2026-03-07', userId: 'u-r12-t2', menuId: 'cut', createdAt: new Date(+clock + 2),
  });
  await store.createWaitlist(tenantId, 'wl-r12-t3', {
    targetDate: '2026-03-07', userId: 'u-r12-t3', menuId: 'cut', createdAt: new Date(+clock + 3),
  });

  let batch2MidPushResolve;
  const batch2MidPush = new Promise((resolve) => { batch2MidPushResolve = resolve; });
  let allowBatch2FinishResolve;
  const allowBatch2Finish = new Promise((resolve) => { allowBatch2FinishResolve = resolve; });

  const pushed = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user) => {
      if (user === 'u-r12-t2') {
        // Pause Batch 2 mid-push so timeout redelivery runs while Batch 2 is actively in_progress!
        batch2MidPushResolve();
        await allowBatch2Finish;
      }
      pushed.push(user);
      return 'sent';
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // 1. Batch 1 notifies u-r12-t1, who applies and later times out.
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST',
    headers: notifyHeaders({ tenantId, slotId: 'slot-r12-timeout', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-r12-t1']);
  await store.submitApplication(tenantId, {
    applicationId: 'app-r12-t1',
    slotId: 'slot-r12-timeout',
    userId: 'u-r12-t1',
    customerName: 'タイムアウト客1',
    visitType: 'new',
    menuId: 'cut',
    reviewTimeoutMinutes: 30,
  });

  // Advance clock past 30-minute review deadline
  clock = new Date(clock.getTime() + 31 * 60_000);

  // Fail clearSlotNextBatchPending ONCE right after Batch 2 is enqueued and starts running!
  let failClearOnce = true;
  const origClear = store.clearSlotNextBatchPending.bind(store);
  store.clearSlotNextBatchPending = async (t, s, appId) => {
    if (failClearOnce && s === 'slot-r12-timeout') {
      failClearOnce = false;
      throw new Error('simulated transient clearSlotNextBatchPending failure');
    }
    return origClear(t, s, appId);
  };

  const enqueuedBatches = [];
  let batch2Promise;
  const triggerNext = createNextRefillBatchTrigger({
    getStore: () => store,
    now,
    enqueue: async (task) => {
      enqueuedBatches.push(task.batchNumber);
      if (task.batchNumber === 2 && !batch2Promise) {
        // Immediately start Batch 2 so it is actively running (in_progress) when timeout redelivery arrives!
        batch2Promise = app.request('/internal/refill-notify', {
          method: 'POST',
          headers: notifyHeaders({ tenantId, slotId: 'slot-r12-timeout', batchNumber: 2 }),
        });
        await batch2MidPush;
      }
    },
  });
  const timeoutProcessor = createApplicationTimeoutProcessor({
    getStore: () => store,
    enqueueNextBatch: triggerNext,
    timeoutMinutes: 30,
  });

  // 2. Timeout Attempt 1: times out app-r12-t1 (persists nextBatchTargetNumber=2), enqueues & starts Batch 2,
  // then clearSlotNextBatchPending throws once -> rejects (503)!
  await assert.rejects(
    timeoutProcessor({ tenantId, slotId: 'slot-r12-timeout', applicationId: 'app-r12-t1' }),
    /simulated transient clearSlotNextBatchPending failure/,
  );
  assert.deepEqual(enqueuedBatches, [2]);
  const disp2Id = refillTaskId({ tenantId, slotId: 'slot-r12-timeout', batchNumber: 2 });
  assert.equal((await store.getRefillDispatch(tenantId, disp2Id)).dispatchedAt, undefined, 'Batch 2 must still be in-progress');
  assert.equal((await store.getSlot(tenantId, 'slot-r12-timeout')).nextBatchPendingTriggerId, 'app-r12-t1');
  assert.equal((await store.getSlot(tenantId, 'slot-r12-timeout')).nextBatchTargetNumber, 2);

  // 3. Timeout Redelivery (while Batch 2 is STILL actively running!):
  // MUST NOT supersede running Batch 2, MUST NOT enqueue Batch 3, and MUST clear pending marker cleanly!
  const redeliveryResult = await timeoutProcessor({
    tenantId,
    slotId: 'slot-r12-timeout',
    applicationId: 'app-r12-t1',
  });
  assert.equal(redeliveryResult.status, 'already_decided');
  assert.deepEqual(enqueuedBatches, [2], 'timeout redelivery must NEVER enqueue Batch 3');
  const disp2AfterRedelivery = await store.getRefillDispatch(tenantId, disp2Id);
  assert.equal(disp2AfterRedelivery.dispatchedAt, undefined, 'running Batch 2 must NOT be superseded by timeout redelivery');
  assert.equal(disp2AfterRedelivery.superseded, undefined);
  assert.equal((await store.getSlot(tenantId, 'slot-r12-timeout')).nextBatchPendingTriggerId, undefined, 'pending marker must be cleared');
  assert.equal((await store.getSlot(tenantId, 'slot-r12-timeout')).nextBatchTargetNumber, undefined);

  // 4. Resume running Batch 2 -> finishes cleanly (204) and notifies ONLY u-r12-t2 (not u-r12-t3)!
  allowBatch2FinishResolve();
  assert.equal((await batch2Promise).status, 204);
  assert.deepEqual(pushed, ['u-r12-t1', 'u-r12-t2']);
});

test('fault injection (Round 13 #1): paused timeout never supersedes running Batch 2 or enqueues Batch 3 after concurrent escalation launches Batch 2 and clears marker', async () => {
  let clock = new Date('2026-03-07T00:00:00Z');
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const overlapSlotId = 'slot-r13-overlap';
  const applicationId = 'app-r13-1';
  await store.createSlot(tenantId, overlapSlotId, { startAt: new Date('2026-03-07T04:00:00Z'), durationMinutes: 45 });
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });
  await store.upsertWaitlistProfile(tenantId, 'flex-r13', { customerName: 'Flex', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'flex-r13', ['holiday_afternoon'], clock);
  for (let i = 1; i <= 3; i++) {
    await store.createWaitlist(tenantId, `wait-r13-${i}`, {
      targetDate: '2026-03-07', userId: `user-r13-${i}`, menuId: 'cut', createdAt: new Date(+clock + i),
    });
  }
  const timeoutCommitted = Promise.withResolvers();
  const resumeTimeout = Promise.withResolvers();
  const originalTimeout = store.timeoutApplication.bind(store);
  store.timeoutApplication = async (...args) => {
    const result = await originalTimeout(...args);
    timeoutCommitted.resolve();
    await resumeTimeout.promise;
    return result;
  };
  const secondPushing = Promise.withResolvers();
  const resumeSecond = Promise.withResolvers();
  const enqueued = [];
  const scheduledEscalations = [];
  let secondResponse;
  const app = createLineWorker(queue, {
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    refillNotifyLimit: 1,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation: async (task) => { scheduledEscalations.push(task); },
    enqueue: async (task) => {
      enqueued.push(task.batchNumber);
      if (task.batchNumber === 2) {
        secondResponse = app.request('/internal/refill-notify', { method: 'POST', headers: notifyHeaders(task) });
        await secondPushing.promise;
      }
    },
    push: async (_tenant, user) => {
      if (user === 'user-r13-2') {
        secondPushing.resolve();
        await resumeSecond.promise;
      }
      return 'sent';
    },
  });
  const batch1 = { tenantId, slotId: overlapSlotId, batchNumber: 1 };
  assert.equal((await app.request('/internal/refill-notify', { method: 'POST', headers: notifyHeaders(batch1) })).status, 204);
  assert.deepEqual(scheduledEscalations.map((task) => task.batchNumber), [1]);
  await store.submitApplication(tenantId, {
    applicationId, slotId: overlapSlotId, userId: 'user-r13-1', customerName: 'Fixture', visitType: 'new',
    menuId: 'cut', reviewTimeoutMinutes: 30,
  });
  clock = new Date(+clock + 31 * 60_000);

  // Start timeout -> commits nextBatchTargetNumber=2 -> pauses before calling triggerNextBatch
  const timeoutResponse = app.request('/internal/application-timeout', {
    method: 'POST', headers: timeoutHeaders({ tenantId, slotId: overlapSlotId, applicationId }),
  });
  await timeoutCommitted.promise;
  assert.equal((await store.getSlot(tenantId, overlapSlotId)).nextBatchTargetNumber, 2);

  // Concurrent escalation runs -> launches Batch 2 (paused mid-push) and clears pending marker!
  assert.equal((await app.request('/internal/refill-escalate', { method: 'POST', headers: escalateHeaders(batch1) })).status, 204);
  const batch2Id = refillTaskId({ tenantId, slotId: overlapSlotId, batchNumber: 2 });
  assert.equal((await store.getSlot(tenantId, overlapSlotId)).nextBatchTargetNumber, undefined);
  assert.equal((await store.getRefillDispatch(tenantId, batch2Id)).dispatchedAt, undefined);

  // Resume timeout -> MUST NOT supersede running Batch 2 or enqueue Batch 3!
  resumeTimeout.resolve();
  assert.equal((await timeoutResponse).status, 204);
  const secondAfter = await store.getRefillDispatch(tenantId, batch2Id);
  resumeSecond.resolve();
  assert.equal((await secondResponse).status, 204);
  assert.deepEqual({ enqueued, superseded: secondAfter.superseded }, { enqueued: [2], superseded: undefined });
});

test('fault injection (Round 13 #2): superseded in-flight 200 transient settlement failure AND superseded 400 primary+fallback outage both recover cleanly, while expired fallback stays fenced', async () => {
  let clock = new Date('2026-03-07T00:00:00Z');
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 45 });

  await store.createSlot(tenantId, 'slot-r13-200-1', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r13-200-2', { startAt: new Date('2026-03-07T02:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r13-400-1', { startAt: new Date('2026-03-07T04:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r13-400-2', { startAt: new Date('2026-03-07T04:15:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r13-fence-1', { startAt: new Date('2026-03-07T09:00:00Z'), durationMinutes: 45 });
  await store.createSlot(tenantId, 'slot-r13-fence-2', { startAt: new Date('2026-03-07T09:15:00Z'), durationMinutes: 45 });

  await store.upsertWaitlistProfile(tenantId, 'u-r13-200', { customerName: '置換200一時障害', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r13-200', ['holiday_morning'], new Date(+clock + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-r13-400', { customerName: '置換400障害', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r13-400', ['holiday_afternoon'], new Date(+clock + 2));
  await store.upsertWaitlistProfile(tenantId, 'u-r13-fence', { customerName: '期限切れ置換客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r13-fence', ['holiday_evening'], new Date(+clock + 3));

  const gate200 = Promise.withResolvers();
  const resume200 = Promise.withResolvers();
  const gate400 = Promise.withResolvers();
  const resume400 = Promise.withResolvers();
  const worker2MidPush = Promise.withResolvers();
  const allowWorker2Finish = Promise.withResolvers();

  let first200 = true;
  let first400 = true;
  let fencePushCalls = 0;
  const delivered = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    now,
    env: defaultLiffEnv,
    limit: 1,
    logError: () => {},
    push: async (_t, user) => {
      if (user === 'u-r13-200' && first200) {
        first200 = false;
        gate200.resolve();
        await resume200.promise;
        delivered.push(user);
        return 'sent';
      }
      if (user === 'u-r13-400' && first400) {
        first400 = false;
        gate400.resolve();
        await resume400.promise;
        throw new LineMessagingError('http', 400);
      }
      if (user === 'u-r13-fence') {
        fencePushCalls++;
        if (fencePushCalls === 1) throw new LineMessagingError('http', 400);
        if (fencePushCalls === 2) {
          worker2MidPush.resolve();
          await allowWorker2Finish.promise;
        }
      }
      delivered.push(user);
      return 'sent';
    },
  });
  const app = createRefillNotifyHandler(queue, notify);
  const triggerNext = createNextRefillBatchTrigger({ getStore: () => store, now, enqueue: async () => {} });

  const supersedeWhileInFlight = async (sId, appId) => {
    await store.submitApplication(tenantId, {
      applicationId: appId, slotId: sId, userId: `u-other-${appId}`, customerName: '他応募', visitType: 'new', menuId: 'cut',
    });
    const rej = await store.rejectApplication(tenantId, { slotId: sId, applicationId: appId });
    assert.equal(rej.status, 'rejected');
    await triggerNext({ tenantId, slotId: sId, triggerApplicationId: appId, targetBatchNumber: rej.nextBatchTargetNumber });
  };

  // Part A: superseded in-flight 200 with 1 transient recordRefillPushSucceeded failure -> immediate retry converges owned_sent + lastNotifiedJstDate!
  const p200 = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r13-200-1', batchNumber: 1 }),
  });
  await gate200.promise;
  await supersedeWhileInFlight('slot-r13-200-1', 'app-r13-200');
  const origSuccess = store.recordRefillPushSucceeded.bind(store);
  let settlementAttempts = 0;
  store.recordRefillPushSucceeded = async (t, input) => {
    if (input.userId === 'u-r13-200' && ++settlementAttempts === 1) {
      throw new Error('transient Firestore settlement failure');
    }
    return origSuccess(t, input);
  };
  resume200.resolve();
  assert.equal((await p200).status, 204);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r13-200-1', batchNumber: 1 }),
  })).status, 204);
  assert.equal(settlementAttempts, 2);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r13-200', clock)).lastNotifiedJstDate, '2026-03-07');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r13-200-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r13-200']);

  // Part B: superseded in-flight 400 with outage on BOTH recordRefillPushPermanentFailure and releaseFlexDailyNotificationClaim ->
  // marks permanentFailed via pushAttemptLeaseId fence -> returns 503 -> redelivery reconciles & releases claim -> 204!
  const p400 = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r13-400-1', batchNumber: 1 }),
  });
  await gate400.promise;
  await supersedeWhileInFlight('slot-r13-400-1', 'app-r13-400');
  const origPerm = store.recordRefillPushPermanentFailure.bind(store);
  const origRel = store.releaseFlexDailyNotificationClaim.bind(store);
  let outage = true;
  store.recordRefillPushPermanentFailure = async (t, input) => {
    if (outage && input.userId === 'u-r13-400') throw new Error('transient Firestore outage');
    return origPerm(t, input);
  };
  store.releaseFlexDailyNotificationClaim = async (t, input) => {
    if (outage && input.userId === 'u-r13-400') throw new Error('transient Firestore outage');
    return origRel(t, input);
  };
  resume400.resolve();
  assert.equal((await p400).status, 503);
  outage = false;
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r13-400-1', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r13-400', '2026-03-07'), false);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r13-400-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r13-200', 'u-r13-400']);

  // Part C: expired Worker 1 fallback remains strictly fenced even after Worker 2 takes over AND dispatch is superseded!
  let failPermFenceOnce = true;
  store.recordRefillPushPermanentFailure = async (t, input) => {
    if (failPermFenceOnce && input.userId === 'u-r13-fence') {
      failPermFenceOnce = false;
      throw new Error('transient failure on Worker 1');
    }
    return origPerm(t, input);
  };
  const fallbackReached = Promise.withResolvers();
  const allowFallback = Promise.withResolvers();
  let staleFallbackResult;
  store.releaseFlexDailyNotificationClaim = async (t, input) => {
    if (input.userId === 'u-r13-fence') {
      fallbackReached.resolve();
      await allowFallback.promise;
      staleFallbackResult = await origRel(t, input);
      return staleFallbackResult;
    }
    return origRel(t, input);
  };
  const w1 = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r13-fence-1', batchNumber: 1 }),
  });
  await fallbackReached.promise;
  clock = new Date(clock.getTime() + 30_000);
  const w2 = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r13-fence-1', batchNumber: 1 }),
  });
  await worker2MidPush.promise;
  assert.equal(await store.supersedeInProgressRefillDispatches(tenantId, 'slot-r13-fence-1', { beforeBatchNumber: 2 }), 1);
  allowFallback.resolve();
  assert.equal((await w1).status, 204);
  assert.equal(staleFallbackResult, false);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r13-fence', '2026-03-07'), true);
  allowWorker2Finish.resolve();
  assert.equal((await w2).status, 204);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r13-fence', clock)).lastNotifiedJstDate, '2026-03-07');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r13-fence-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r13-200', 'u-r13-400', 'u-r13-fence']);
});

test('fault injection (Round 14 #1): superseded 200 and accepted 409 settle after 1 record failure + 1 getRefillDispatch failure, and return 503 if still unsettled', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r14-1';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  for (const [id, iso] of [
    ['slot-r14-200-1', '2026-03-07T02:00:00Z'], ['slot-r14-200-2', '2026-03-07T02:15:00Z'],
    ['slot-r14-409-1', '2026-03-07T02:00:00Z'], ['slot-r14-409-2', '2026-03-07T02:15:00Z'],
    ['slot-r14-503-1', '2026-03-07T02:00:00Z'],
  ]) {
    await store.createSlot(tenantId, id, { startAt: new Date(iso), durationMinutes: 60, status: 'open', createdAt: clock });
  }
  const setupUser = async (uid, band) => {
    await store.upsertWaitlistProfile(tenantId, uid, { customerName: uid, visitType: 'new', menuId: 'cut' });
    await store.saveFlexWaitlist(tenantId, uid, [band], clock);
  };
  await setupUser('u-r14-200', 'holiday_morning');

  const gate200 = Promise.withResolvers();
  const resume200 = Promise.withResolvers();
  const gate409 = Promise.withResolvers();
  const resume409 = Promise.withResolvers();
  const gate503 = Promise.withResolvers();
  const resume503 = Promise.withResolvers();
  const delivered = [];
  let attempt409 = 0;

  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    logError: () => {},
    push: async (_t, user) => {
      if (user === 'u-r14-200') {
        gate200.resolve();
        await resume200.promise;
        delivered.push(user);
        return; // HTTP 200
      }
      if (user === 'u-r14-409') {
        attempt409++;
        if (attempt409 === 1) {
          throw new LineMessagingError('http', 500);
        }
        gate409.resolve();
        await resume409.promise;
        delivered.push('u-r14-409:409');
        return; // HTTP 409 with X-Line-Accepted-Request-Id resolves normally
      }
      if (user === 'u-r14-503') {
        gate503.resolve();
        await resume503.promise;
        delivered.push(user);
        return; // HTTP 200
      }
      delivered.push(user);
    },
  });
  const app = createRefillNotifyHandler(queue, notify);
  const triggerNext = createNextRefillBatchTrigger({ getStore: () => store, now, enqueue: async () => {} });
  const supersedeWhileInFlight = async (sId, appId) => {
    await store.submitApplication(tenantId, {
      applicationId: appId, slotId: sId, userId: `u-other-${appId}`, customerName: '他応募', visitType: 'new', menuId: 'cut',
    });
    const rej = await store.rejectApplication(tenantId, { slotId: sId, applicationId: appId });
    assert.equal(rej.status, 'rejected');
    await triggerNext({ tenantId, slotId: sId, triggerApplicationId: appId, targetBatchNumber: rej.nextBatchTargetNumber });
  };

  // Part A: superseded in-flight 200 -> 1 recordRefillPushSucceeded failure + 1 getRefillDispatch failure ->
  // end-of-loop read sees superseded and settles notifiedUserIds + owned_sent + lastNotifiedJstDate (never escapes 204 unsettled).
  const disp200Id = refillTaskId({ tenantId, slotId: 'slot-r14-200-1', batchNumber: 1 });
  const p200 = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-200-1', batchNumber: 1 }),
  });
  await gate200.promise;
  await supersedeWhileInFlight('slot-r14-200-1', 'app-r14-200');
  const origSuccess = store.recordRefillPushSucceeded.bind(store);
  const origGetDispatch = store.getRefillDispatch.bind(store);
  let failSuccess200Once = true;
  let failGet200Once = true;
  store.recordRefillPushSucceeded = async (t, input) => {
    if (failSuccess200Once && input.userId === 'u-r14-200') {
      failSuccess200Once = false;
      throw new Error('transient recordRefillPushSucceeded failure');
    }
    return origSuccess(t, input);
  };
  store.getRefillDispatch = async (t, dId) => {
    if (failGet200Once && dId === disp200Id) {
      failGet200Once = false;
      throw new Error('transient getRefillDispatch failure');
    }
    return origGetDispatch(t, dId);
  };
  resume200.resolve();
  assert.equal((await p200).status, 204);
  const d200 = await origGetDispatch(tenantId, disp200Id);
  assert.deepEqual(d200.notifiedUserIds, ['u-r14-200']);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r14-200', jstDate: '2026-03-07', dispatchId: disp200Id, slotId: 'slot-r14-200-1', retryKey: d200.recipients[0].retryKey,
    }),
    'owned_sent',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r14-200', clock)).lastNotifiedJstDate, '2026-03-07');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-200-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r14-200']);

  // Part B: superseded in-flight accepted 409 -> 1 recordRefillPushSucceeded failure + 1 getRefillDispatch failure -> settles completely!
  await store.deleteFlexWaitlist(tenantId, 'u-r14-200');
  await setupUser('u-r14-409', 'holiday_morning');
  const disp409Id = refillTaskId({ tenantId, slotId: 'slot-r14-409-1', batchNumber: 1 });
  store.recordRefillPushSucceeded = origSuccess;
  store.getRefillDispatch = origGetDispatch;
  // Attempt 1 gets LINE 500 -> HTTP 503 (pushAttempted=true)
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-409-1', batchNumber: 1 }),
  })).status, 503);
  // Attempt 2 gets superseded while waiting on LINE 409
  const p409 = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-409-1', batchNumber: 1 }),
  });
  await gate409.promise;
  await supersedeWhileInFlight('slot-r14-409-1', 'app-r14-409');
  let failSuccess409Once = true;
  let failGet409Once = true;
  store.recordRefillPushSucceeded = async (t, input) => {
    if (failSuccess409Once && input.userId === 'u-r14-409') {
      failSuccess409Once = false;
      throw new Error('transient recordRefillPushSucceeded failure on 409');
    }
    return origSuccess(t, input);
  };
  store.getRefillDispatch = async (t, dId) => {
    if (failGet409Once && dId === disp409Id) {
      failGet409Once = false;
      throw new Error('transient getRefillDispatch failure on 409');
    }
    return origGetDispatch(t, dId);
  };
  resume409.resolve();
  assert.equal((await p409).status, 204);
  const d409 = await origGetDispatch(tenantId, disp409Id);
  assert.deepEqual(d409.notifiedUserIds, ['u-r14-409']);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r14-409', jstDate: '2026-03-07', dispatchId: disp409Id, slotId: 'slot-r14-409-1', retryKey: d409.recipients[0].retryKey,
    }),
    'owned_sent',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r14-409', clock)).lastNotifiedJstDate, '2026-03-07');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-409-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r14-200', 'u-r14-409:409']);

  // Part C: persistent failure on ALL settlement writes after superseded 200 -> MUST return 503 (never 204 while unsettled)!
  await store.deleteFlexWaitlist(tenantId, 'u-r14-409');
  await setupUser('u-r14-503', 'holiday_morning');
  const origUpdateDispatch = store.updateRefillDispatch.bind(store);
  const origConfirmDaily = store.confirmFlexDailyNotificationSent.bind(store);
  store.recordRefillPushSucceeded = origSuccess;
  store.getRefillDispatch = origGetDispatch;
  const p503 = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-503-1', batchNumber: 1 }),
  });
  await gate503.promise;
  await supersedeWhileInFlight('slot-r14-503-1', 'app-r14-503');
  store.recordRefillPushSucceeded = async () => { throw new Error('persistent outage'); };
  store.updateRefillDispatch = async (t, dId, lu, u) => {
    if ('userId' in u && u.userId === 'u-r14-503') throw new Error('persistent outage');
    return origUpdateDispatch(t, dId, lu, u);
  };
  store.confirmFlexDailyNotificationSent = async () => { throw new Error('persistent outage'); };
  resume503.resolve();
  assert.equal((await p503).status, 503);
  store.recordRefillPushSucceeded = origSuccess;
  store.updateRefillDispatch = origUpdateDispatch;
  store.confirmFlexDailyNotificationSent = origConfirmDaily;
});

test('fault injection (Round 14 #2): initial LINE 400 permanentFailed followed by supersede releases daily claim, while ambiguous retry 4xx preserves it', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const rawStore = store.store;
  const tenantId = 'salon-r14-2';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  for (const [id, iso] of [
    ['slot-r14-p400-1', '2026-03-07T02:00:00Z'], ['slot-r14-p400-2', '2026-03-07T02:15:00Z'],
    ['slot-r14-redel-1', '2026-03-07T02:00:00Z'], ['slot-r14-redel-2', '2026-03-07T02:15:00Z'],
    ['slot-r14-ambig-1', '2026-03-07T02:00:00Z'], ['slot-r14-ambig-2', '2026-03-07T02:15:00Z'],
  ]) {
    await store.createSlot(tenantId, id, { startAt: new Date(iso), durationMinutes: 60, status: 'open', createdAt: clock });
  }
  const setupUser = async (uid) => {
    await store.upsertWaitlistProfile(tenantId, uid, { customerName: uid, visitType: 'new', menuId: 'cut' });
    await store.saveFlexWaitlist(tenantId, uid, ['holiday_morning'], clock);
  };
  await setupUser('u-r14-p400');

  const delivered = [];
  let p400First = true;
  let ambigCalls = 0;

  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    logError: () => {},
    push: async (_t, user) => {
      if (user === 'u-r14-p400' && p400First) {
        p400First = false;
        throw new LineMessagingError('http', 400);
      }
      if (user === 'u-r14-ambig') {
        ambigCalls++;
        throw new LineMessagingError('http', ambigCalls === 1 ? 500 : 400);
      }
      delivered.push(user);
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Part A: LINE 400 -> recordRefillPushPermanentFailure & releaseFlexDailyNotificationClaim fail ->
  // markPermanentFailedUserId commits permanentFailed=true -> supersede runs immediately ->
  // claim is released and another slot on the same JST day notifies u-r14-p400!
  const origPerm = store.recordRefillPushPermanentFailure.bind(store);
  const origRel = store.releaseFlexDailyNotificationClaim.bind(store);
  const origUpdate = store.updateRefillDispatch.bind(store);
  let outageA = true;
  store.recordRefillPushPermanentFailure = async (t, input) => {
    if (outageA && input.userId === 'u-r14-p400') throw new Error('transient perm fail error');
    return origPerm(t, input);
  };
  store.releaseFlexDailyNotificationClaim = async (t, input) => {
    if (outageA && input.userId === 'u-r14-p400') throw new Error('transient release error');
    return origRel(t, input);
  };
  store.updateRefillDispatch = async (t, dId, lu, update) => {
    const res = await origUpdate(t, dId, lu, update);
    if ('markPermanentFailedUserId' in update && update.markPermanentFailedUserId === 'u-r14-p400') {
      // Immediately supersede right after permanentFailed=true is recorded!
      await store.supersedeInProgressRefillDispatches(tenantId, 'slot-r14-p400-1', { beforeBatchNumber: 2 });
    }
    return res;
  };
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-p400-1', batchNumber: 1 }),
  })).status, 503);
  outageA = false;
  store.recordRefillPushPermanentFailure = origPerm;
  store.releaseFlexDailyNotificationClaim = origRel;
  store.updateRefillDispatch = origUpdate;

  // Redelivery returns 204 and daily claim is gone -> same-day slot-r14-p400-2 notifies u-r14-p400!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-p400-1', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r14-p400', '2026-03-07'), false);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-p400-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r14-p400']);

  // Part B: Even if a superseded dispatch already has userId in failedUserIds AND an owned_pending daily doc still exists,
  // redelivery does NOT skip failedUserIds: returns 503 on reconcile error, then releases on retry and frees same-day slot!
  await store.deleteFlexWaitlist(tenantId, 'u-r14-p400');
  await setupUser('u-r14-redel');
  const redelDispatchId = refillTaskId({ tenantId, slotId: 'slot-r14-redel-1', batchNumber: 1 });
  const redelRetryKey = '22222222-2222-4222-8222-222222222222';
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r14-redel',
      jstDate: '2026-03-07',
      dispatchId: redelDispatchId,
      slotId: 'slot-r14-redel-1',
      retryKey: redelRetryKey,
    }),
    'claimed',
  );
  await rawStore.create(`tenants/${tenantId}/refillDispatches/${redelDispatchId}`, {
    slotId: 'slot-r14-redel-1',
    batchNumber: 1,
    source: 'flex',
    band: 'holiday_morning',
    recipients: [{
      userId: 'u-r14-redel',
      menuId: 'cut',
      menuName: 'カット',
      source: 'flex',
      band: 'holiday_morning',
      claimedJstDate: '2026-03-07',
      retryKey: redelRetryKey,
      pushAttempted: true,
      permanentFailed: true,
    }],
    notifiedUserIds: [],
    failedUserIds: ['u-r14-redel'],
    leaseUntil: clock,
    dispatchedAt: clock,
    superseded: true,
  });
  const origReconcile = store.reconcileSupersededPermanentFailure.bind(store);
  let failReconcileOnce = true;
  store.reconcileSupersededPermanentFailure = async (t, input) => {
    if (failReconcileOnce && input.userId === 'u-r14-redel') {
      failReconcileOnce = false;
      throw new Error('transient reconcile error');
    }
    return origReconcile(t, input);
  };
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-redel-1', batchNumber: 1 }),
  })).status, 503);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r14-redel', '2026-03-07'), true);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-redel-1', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r14-redel', '2026-03-07'), false);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-redel-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r14-p400', 'u-r14-redel']);
  store.reconcileSupersededPermanentFailure = origReconcile;

  // Part C: Negative safety — ambiguous LINE 500 -> retry LINE 400 sets preserveClaimOnPermanentFailure=true ->
  // supersede + redelivery MUST NOT release the daily claim, blocking another same-day slot from double-notifying!
  await store.deleteFlexWaitlist(tenantId, 'u-r14-redel');
  await setupUser('u-r14-ambig');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-ambig-1', batchNumber: 1 }),
  })).status, 503);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-ambig-1', batchNumber: 1 }),
  })).status, 204);
  // Even if the dispatch is marked superseded and redelivered, preserveClaimOnPermanentFailure protects the daily claim!
  const ambigDispatchId = refillTaskId({ tenantId, slotId: 'slot-r14-ambig-1', batchNumber: 1 });
  const ambigBefore = await store.getRefillDispatch(tenantId, ambigDispatchId);
  assert.equal(ambigBefore.recipients[0].preserveClaimOnPermanentFailure, true);
  await rawStore.runTransaction(async (tx) => {
    tx.update(`tenants/${tenantId}/refillDispatches/${ambigDispatchId}`, { superseded: true });
  });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-ambig-1', batchNumber: 1 }),
  })).status, 204);
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r14-ambig', '2026-03-07'), true);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r14-ambig-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r14-p400', 'u-r14-redel']);
});

test('fault injection (Round 15): Test A (superseded 200 + 1 record failure + 2 getRefillDispatch failures) and Test B (total post-push DB outage -> 503 -> redelivery 409 already_accepted recovery with disjoint Batch 2)', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r15';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r15-a1', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 60, status: 'open', createdAt: clock });
  await store.createSlot(tenantId, 'slot-r15-a2', { startAt: new Date('2026-03-07T02:15:00Z'), durationMinutes: 60, status: 'open', createdAt: clock });
  await store.createSlot(tenantId, 'slot-r15-b1', { startAt: new Date('2026-03-07T04:00:00Z'), durationMinutes: 60, status: 'open', createdAt: clock });
  await store.createSlot(tenantId, 'slot-r15-b2', { startAt: new Date('2026-03-07T04:15:00Z'), durationMinutes: 60, status: 'open', createdAt: clock });

  const setupUser = async (uid, band, offsetMs) => {
    await store.upsertWaitlistProfile(tenantId, uid, { customerName: uid, visitType: 'new', menuId: 'cut' });
    await store.saveFlexWaitlist(tenantId, uid, [band], new Date(clock.getTime() + offsetMs));
  };
  await setupUser('u-r15-a', 'holiday_morning', 1);
  await setupUser('u-r15-b1', 'holiday_afternoon', 2);
  await setupUser('u-r15-b2', 'holiday_afternoon', 3);

  const gateA = Promise.withResolvers();
  const resumeA = Promise.withResolvers();
  const gateB1 = Promise.withResolvers();
  const resumeB1 = Promise.withResolvers();
  const enqueuedBatches = [];
  const enqueuedEscalations = [];
  const seenKeys = new Map();
  const httpCalls = [];

  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R15: 'token-fixture' },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body));
      const retryKey = init.headers['X-Line-Retry-Key'];
      httpCalls.push({ to: body.to, retryKey });
      if (body.to === 'u-r15-a' && !seenKeys.has(retryKey)) {
        gateA.resolve();
        await resumeA.promise;
      }
      if (body.to === 'u-r15-b1' && !seenKeys.has(retryKey)) {
        gateB1.resolve();
        await resumeB1.promise;
      }
      if (seenKeys.has(retryKey)) {
        return new Response(JSON.stringify({ message: 'Conflict' }), {
          status: 409,
          headers: { 'X-Line-Accepted-Request-Id': seenKeys.get(retryKey) },
        });
      }
      seenKeys.set(retryKey, `req-${seenKeys.size + 1}`);
      return new Response('{}', { status: 200 });
    },
  });

  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 1,
    logError: () => {},
    enqueueEscalation: async (task) => { enqueuedEscalations.push(task); },
    push: lineClient.pushMessage,
  });
  const app = createRefillNotifyHandler(queue, notify);
  const triggerNext = createNextRefillBatchTrigger({
    getStore: () => store,
    now,
    enqueue: async (task) => { enqueuedBatches.push(task); },
  });

  const supersedeWhileInFlight = async (sId, appId) => {
    await store.submitApplication(tenantId, {
      applicationId: appId, slotId: sId, userId: `u-other-${appId}`, customerName: '他応募', visitType: 'new', menuId: 'cut',
    });
    const rej = await store.rejectApplication(tenantId, { slotId: sId, applicationId: appId });
    assert.equal(rej.status, 'rejected');
    return triggerNext({ tenantId, slotId: sId, triggerApplicationId: appId, targetBatchNumber: rej.nextBatchTargetNumber });
  };

  // Test A (Codex Round 15 exact repro):
  // supersede mid-push -> LINE 200 -> 1 recordRefillPushSucceeded failure + 2 getRefillDispatch failures ->
  // settles notifiedUserIds, owned_sent, lastNotifiedJstDate without duplicate push or duplicate escalation!
  const dispAId = refillTaskId({ tenantId, slotId: 'slot-r15-a1', batchNumber: 1 });
  const pA = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r15-a1', batchNumber: 1 }),
  });
  await gateA.promise;
  await supersedeWhileInFlight('slot-r15-a1', 'app-r15-a');
  const origSuccess = store.recordRefillPushSucceeded.bind(store);
  const origGetDispatch = store.getRefillDispatch.bind(store);
  let failSuccessA = 1;
  let failGetA = 2;
  store.recordRefillPushSucceeded = async (t, input) => {
    if (failSuccessA > 0 && input.userId === 'u-r15-a') {
      failSuccessA--;
      throw new Error('transient recordRefillPushSucceeded failure (Test A)');
    }
    return origSuccess(t, input);
  };
  store.getRefillDispatch = async (t, dId) => {
    if (failGetA > 0 && dId === dispAId) {
      failGetA--;
      throw new Error('transient getRefillDispatch failure (Test A)');
    }
    return origGetDispatch(t, dId);
  };
  resumeA.resolve();
  const resA = await pA;
  assert.ok(resA.status === 204 || resA.status === 503);
  if (resA.status === 503) {
    assert.equal((await app.request('/internal/refill-notify', {
      method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r15-a1', batchNumber: 1 }),
    })).status, 204);
  }
  store.recordRefillPushSucceeded = origSuccess;
  store.getRefillDispatch = origGetDispatch;

  const dA = await origGetDispatch(tenantId, dispAId);
  assert.equal(dA.superseded, true);
  assert.ok(dA.dispatchedAt instanceof Date, 'superseded Batch 1 must be closed once settled');
  assert.deepEqual(dA.notifiedUserIds, ['u-r15-a']);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r15-a', jstDate: '2026-03-07', dispatchId: dispAId, slotId: 'slot-r15-a1', retryKey: dA.recipients[0].retryKey,
    }),
    'owned_sent',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r15-a', clock)).lastNotifiedJstDate, '2026-03-07');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r15-a2', batchNumber: 1 }),
  })).status, 204);
  const callsA = httpCalls.filter((c) => c.to === 'u-r15-a');
  assert.equal(new Set(callsA.map((c) => c.retryKey)).size, 1, 'must never push u-r15-a with a second retry key');
  assert.equal(enqueuedEscalations.filter((e) => e.slotId === 'slot-r15-a1' && e.batchNumber === 1).length, 0);

  // Test B (Total post-push DB outage on superseded Batch 1 -> 503 -> Cloud Tasks redelivery via 409 already_accepted):
  const dispB1Id = refillTaskId({ tenantId, slotId: 'slot-r15-b1', batchNumber: 1 });
  const pB1 = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r15-b1', batchNumber: 1 }),
  });
  await gateB1.promise;
  const triggerResB = await supersedeWhileInFlight('slot-r15-b1', 'app-r15-b');
  assert.deepEqual(triggerResB, { status: 'enqueued', batchNumber: 2 });

  // While u-r15-b1 is still in-flight, Batch 1 is marked superseded=true but kept OPEN (dispatchedAt=undefined)!
  const b1Mid = await origGetDispatch(tenantId, dispB1Id);
  assert.equal(b1Mid.superseded, true);
  assert.equal(b1Mid.dispatchedAt, undefined, 'superseded Batch 1 must stay open while pushAttempted recipient is unsettled');

  // Batch 2 runs concurrently and notifies disjoint recipient u-r15-b2 (never touching u-r15-b1) and schedules Batch 2 escalation!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r15-b1', batchNumber: 2 }),
  })).status, 204);
  assert.equal(httpCalls.filter((c) => c.to === 'u-r15-b2').length, 1);
  assert.equal(enqueuedEscalations.filter((e) => e.slotId === 'slot-r15-b1' && e.batchNumber === 2).length, 1);

  // Now fail ALL post-push settlement writes for Batch 1 so Request 1 MUST exit with HTTP 503!
  const origUpdateDispatch = store.updateRefillDispatch.bind(store);
  const origConfirmDaily = store.confirmFlexDailyNotificationSent.bind(store);
  let totalOutageB1 = true;
  store.recordRefillPushSucceeded = async (t, input) => {
    if (totalOutageB1 && input.userId === 'u-r15-b1') throw new Error('total DB outage (recordRefillPushSucceeded)');
    return origSuccess(t, input);
  };
  store.updateRefillDispatch = async (t, dId, lu, update) => {
    if (totalOutageB1 && dId === dispB1Id && 'userId' in update && update.userId === 'u-r15-b1') {
      throw new Error('total DB outage (updateRefillDispatch)');
    }
    return origUpdateDispatch(t, dId, lu, update);
  };
  store.confirmFlexDailyNotificationSent = async (t, input) => {
    if (totalOutageB1 && input.userId === 'u-r15-b1') throw new Error('total DB outage (confirmFlexDailyNotificationSent)');
    return origConfirmDaily(t, input);
  };
  resumeB1.resolve();
  assert.equal((await pB1).status, 503);

  // DB recovers -> Cloud Tasks redelivers Batch 1 -> reuses EXACT SAME X-Line-Retry-Key -> gets LINE 409 already_accepted ->
  // commits notifiedUserIds + owned_sent + lastNotifiedJstDate, closes Batch 1 without duplicate escalation!
  totalOutageB1 = false;
  store.recordRefillPushSucceeded = origSuccess;
  store.updateRefillDispatch = origUpdateDispatch;
  store.confirmFlexDailyNotificationSent = origConfirmDaily;

  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r15-b1', batchNumber: 1 }),
  })).status, 204);

  const dB1 = await origGetDispatch(tenantId, dispB1Id);
  assert.equal(dB1.superseded, true);
  assert.ok(dB1.dispatchedAt instanceof Date, 'superseded Batch 1 must close cleanly after redelivery settles');
  assert.deepEqual(dB1.notifiedUserIds, ['u-r15-b1']);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r15-b1', jstDate: '2026-03-07', dispatchId: dispB1Id, slotId: 'slot-r15-b1', retryKey: dB1.recipients[0].retryKey,
    }),
    'owned_sent',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r15-b1', clock)).lastNotifiedJstDate, '2026-03-07');

  // Verify exact same retryKey was reused (LINE returned 409 already_accepted -> zero duplicate message to user!)
  const callsB1 = httpCalls.filter((c) => c.to === 'u-r15-b1');
  assert.equal(callsB1.length, 2);
  assert.equal(callsB1[0].retryKey, callsB1[1].retryKey, 'redelivery must reuse exact same X-Line-Retry-Key for 409 dedupe');

  // Verify Batch 1 did NOT schedule duplicate escalation and another same-day slot cannot double-notify u-r15-b1 or u-r15-b2!
  assert.equal(enqueuedEscalations.filter((e) => e.slotId === 'slot-r15-b1' && e.batchNumber === 1).length, 0);
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r15-b2', batchNumber: 1 }),
  })).status, 204);
  assert.equal(httpCalls.filter((c) => c.to === 'u-r15-b1').length, 2);
  assert.equal(httpCalls.filter((c) => c.to === 'u-r15-b2').length, 1);
});

test('fault injection (Round 16 #1): paused rollover on superseded open Batch 1 cannot claim Day D+1 for trimmed recipient, letting Batch 2 notify them', async () => {
  let clock = new Date('2026-03-07T14:59:00Z'); // Sat 23:59 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r16-1';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r16-roll', {
    startAt: new Date('2026-03-08T02:00:00Z'), // Sun 11:00 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r16-1a', { customerName: '障害客A', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r16-1a', ['holiday_morning'], new Date(clock.getTime() + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-r16-1b', { customerName: '繰越客B', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r16-1b', ['holiday_morning'], new Date(clock.getTime() + 2));

  const delivered = [];
  let fail1a = true;
  let fail1b429 = true;
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    logError: () => {},
    push: async (_t, user) => {
      if (user === 'u-r16-1a' && fail1a) {
        fail1a = false;
        throw new LineMessagingError('http', 500);
      }
      if (user === 'u-r16-1b' && fail1b429) {
        fail1b429 = false;
        throw new LineMessagingError('http', 429);
      }
      delivered.push(user);
    },
  });
  const app = createRefillNotifyHandler(queue, notify);
  const enqueued = [];
  const triggerNext = createNextRefillBatchTrigger({
    getStore: () => store,
    now,
    enqueue: async (task) => { enqueued.push(task); },
  });

  // Day D (23:59 JST): Batch 1 attempts u-r16-1a (500 -> pushAttempted=true) and u-r16-1b (429 -> unattempted Day D claim) -> 503
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r16-roll', batchNumber: 1 }),
  })).status, 503);

  // Advance across JST midnight to Day D+1 (2026-03-08 00:01 JST)
  clock = new Date('2026-03-07T15:01:00Z');

  // Pause Batch 1 right as it enters rolloverFlexDailyNotificationClaim for u-r16-1b!
  const rolloverReached = Promise.withResolvers();
  const resumeRollover = Promise.withResolvers();
  let rolloverResult;
  const origRollover = store.rolloverFlexDailyNotificationClaim.bind(store);
  store.rolloverFlexDailyNotificationClaim = async (t, input) => {
    if (input.userId === 'u-r16-1b') {
      rolloverReached.resolve();
      await resumeRollover.promise;
      rolloverResult = await origRollover(t, input);
      return rolloverResult;
    }
    return origRollover(t, input);
  };

  const pBatch1 = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r16-roll', batchNumber: 1 }),
  });
  await rolloverReached.promise;

  // While Batch 1 is paused before rollover, another applicant is rejected -> triggerNext supersedes Batch 1
  // (keeping Batch 1 OPEN due to unsettled u-r16-1a, trimming u-r16-1b, and releasing u-r16-1b's Day D claim) and enqueues Batch 2!
  await store.submitApplication(tenantId, {
    applicationId: 'app-r16-1', slotId: 'slot-r16-roll', userId: 'u-other-r16-1', customerName: '他応募', visitType: 'new', menuId: 'cut',
  });
  const rej = await store.rejectApplication(tenantId, { slotId: 'slot-r16-roll', applicationId: 'app-r16-1' });
  assert.equal(rej.status, 'rejected');
  assert.deepEqual(
    await triggerNext({ tenantId, slotId: 'slot-r16-roll', triggerApplicationId: 'app-r16-1', targetBatchNumber: rej.nextBatchTargetNumber }),
    { status: 'enqueued', batchNumber: 2 },
  );

  // Resume old Batch 1 rollover -> must atomically detect superseded/trimmed and NEVER claim Day D+1 for u-r16-1b!
  resumeRollover.resolve();
  assert.equal((await pBatch1).status, 204);
  assert.equal(rolloverResult, 'superseded');
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r16-1b', '2026-03-08'), false);

  // Batch 2 now runs and notifies u-r16-1b cleanly on Day D+1!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueued[0]),
  })).status, 204);
  assert.deepEqual(delivered, ['u-r16-1b']);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r16-1b', clock)).lastNotifiedJstDate, '2026-03-08');
});

test('fault injection (Round 16 #2): supersede during hasAnyActiveFlexWaitlist prevents stale Batch 1 escalation enqueue and returns 204 cleanly', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r16-2';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r16-esc', {
    startAt: new Date('2026-03-07T02:00:00Z'),
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r16-date', {
    targetDate: '2026-03-07', userId: 'u-r16-date', menuId: 'cut', createdAt: new Date(clock.getTime() + 1),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r16-flex', { customerName: 'ゆる客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r16-flex', ['holiday_morning'], new Date(clock.getTime() + 2));

  const enqueuedEscalations = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 1,
    logError: () => {},
    enqueueEscalation: async (task) => { enqueuedEscalations.push(task); },
    push: async () => {},
  });
  const app = createRefillNotifyHandler(queue, notify);
  const triggerNext = createNextRefillBatchTrigger({ getStore: () => store, now, enqueue: async () => {} });

  // Pause Batch 1 right after latestBeforeComplete read and before completeRefillDispatch!
  const checkReached = Promise.withResolvers();
  const resumeCheck = Promise.withResolvers();
  const origGetDispatch = store.getRefillDispatch.bind(store);
  let getDispatchCalls = 0;
  store.getRefillDispatch = async (t, dId) => {
    const res = await origGetDispatch(t, dId);
    if (dId === refillTaskId({ tenantId, slotId: 'slot-r16-esc', batchNumber: 1 }) && ++getDispatchCalls === 2) {
      checkReached.resolve();
      await resumeCheck.promise;
    }
    return res;
  };

  const pBatch1 = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r16-esc', batchNumber: 1 }),
  });
  await checkReached.promise;

  // While Batch 1 is paused in hasAnyActiveFlexWaitlist, rejection supersedes & closes Batch 1!
  await store.submitApplication(tenantId, {
    applicationId: 'app-r16-esc', slotId: 'slot-r16-esc', userId: 'u-r16-date', customerName: '日付客', visitType: 'new', menuId: 'cut',
  });
  const rej = await store.rejectApplication(tenantId, { slotId: 'slot-r16-esc', applicationId: 'app-r16-esc' });
  assert.equal(rej.status, 'rejected');
  await triggerNext({ tenantId, slotId: 'slot-r16-esc', triggerApplicationId: 'app-r16-esc', targetBatchNumber: rej.nextBatchTargetNumber });

  // Resume Batch 1 -> must NOT enqueue stale Batch 1 escalation and must return 204 (never 503)!
  resumeCheck.resolve();
  assert.equal((await pBatch1).status, 204);
  assert.deepEqual(enqueuedEscalations, []);
  const disp1 = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r16-esc', batchNumber: 1 }));
  assert.equal(disp1.superseded, true);
  assert.ok(disp1.dispatchedAt instanceof Date);
  assert.equal(disp1.escalationPending, undefined);
});

test('fault injection (Round 16 #3): superseded Batch 1 with unsettled pushAttempted stays open (503) during reviewing app, settles via 409 after rejection, and closes (204) after approval', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r16-3';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r16-3-rej', { startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 60, status: 'open', createdAt: clock });
  await store.createSlot(tenantId, 'slot-r16-3-app', { startAt: new Date('2026-03-07T04:00:00Z'), durationMinutes: 60, status: 'open', createdAt: clock });

  const setupUser = async (uid, band, offsetMs) => {
    await store.upsertWaitlistProfile(tenantId, uid, { customerName: uid, visitType: 'new', menuId: 'cut' });
    await store.saveFlexWaitlist(tenantId, uid, [band], new Date(clock.getTime() + offsetMs));
  };
  await setupUser('u-r16-3-a1', 'holiday_morning', 1);
  await setupUser('u-r16-3-a2', 'holiday_morning', 2);
  await setupUser('u-r16-3-b1', 'holiday_afternoon', 3);
  await setupUser('u-r16-3-b2', 'holiday_afternoon', 4);

  const gateA = Promise.withResolvers();
  const resumeA = Promise.withResolvers();
  const gateB = Promise.withResolvers();
  const resumeB = Promise.withResolvers();
  const seenKeys = new Map();
  const httpCalls = [];

  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R16_3: 'token-fixture' },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body));
      const retryKey = init.headers['X-Line-Retry-Key'];
      httpCalls.push({ to: body.to, retryKey });
      if (body.to === 'u-r16-3-a1' && !seenKeys.has(retryKey)) {
        gateA.resolve();
        await resumeA.promise;
      }
      if (body.to === 'u-r16-3-b1' && !seenKeys.has(retryKey)) {
        gateB.resolve();
        await resumeB.promise;
      }
      if (seenKeys.has(retryKey)) {
        return new Response(JSON.stringify({ message: 'Conflict' }), {
          status: 409,
          headers: { 'X-Line-Accepted-Request-Id': seenKeys.get(retryKey) },
        });
      }
      seenKeys.set(retryKey, `req-${seenKeys.size + 1}`);
      return new Response('{}', { status: 200 });
    },
  });

  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 1,
    logError: () => {},
    push: lineClient.pushMessage,
  });
  const app = createRefillNotifyHandler(queue, notify);
  const triggerNext = createNextRefillBatchTrigger({ getStore: () => store, now, enqueue: async () => {} });
  const supersedeWhileInFlight = async (sId, appId) => {
    await store.submitApplication(tenantId, {
      applicationId: appId, slotId: sId, userId: `u-other-${appId}`, customerName: '他応募', visitType: 'new', menuId: 'cut',
    });
    const rej = await store.rejectApplication(tenantId, { slotId: sId, applicationId: appId });
    assert.equal(rej.status, 'rejected');
    return triggerNext({ tenantId, slotId: sId, triggerApplicationId: appId, targetBatchNumber: rej.nextBatchTargetNumber });
  };

  const origSuccess = store.recordRefillPushSucceeded.bind(store);
  const origUpdate = store.updateRefillDispatch.bind(store);
  const origConfirm = store.confirmFlexDailyNotificationSent.bind(store);

  // Part A: reviewing during Batch 1 redelivery -> 503 (keeps Batch 1 open!) -> Batch 2 app rejected -> redelivery settles via 409!
  const dispAId = refillTaskId({ tenantId, slotId: 'slot-r16-3-rej', batchNumber: 1 });
  const pA = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r16-3-rej', batchNumber: 1 }),
  });
  await gateA.promise;
  assert.deepEqual(await supersedeWhileInFlight('slot-r16-3-rej', 'app-r16-3-sup-a'), { status: 'enqueued', batchNumber: 2 });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r16-3-rej', batchNumber: 2 }),
  })).status, 204);

  let outageA = true;
  store.recordRefillPushSucceeded = async (t, input) => {
    if (outageA && input.userId === 'u-r16-3-a1') throw new Error('total outage A');
    return origSuccess(t, input);
  };
  store.updateRefillDispatch = async (t, dId, lu, u) => {
    if (outageA && dId === dispAId && 'userId' in u && u.userId === 'u-r16-3-a1') throw new Error('total outage A');
    return origUpdate(t, dId, lu, u);
  };
  store.confirmFlexDailyNotificationSent = async (t, input) => {
    if (outageA && input.userId === 'u-r16-3-a1') throw new Error('total outage A');
    return origConfirm(t, input);
  };
  resumeA.resolve();
  assert.equal((await pA).status, 503);
  outageA = false;
  store.recordRefillPushSucceeded = origSuccess;
  store.updateRefillDispatch = origUpdate;
  store.confirmFlexDailyNotificationSent = origConfirm;

  // Batch 2 applicant submits -> reviewing while Batch 1 redelivery #1 arrives!
  await store.submitApplication(tenantId, {
    applicationId: 'app-r16-3-b2-rev', slotId: 'slot-r16-3-rej', userId: 'u-r16-3-a2', customerName: 'Batch2応募', visitType: 'new', menuId: 'cut',
  });
  clock = new Date(clock.getTime() + 30_000); // lease expired
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r16-3-rej', batchNumber: 1 }),
  })).status, 204, 'superseded Batch 1 with unsettled pushAttempted pauses with 204 without burning retries during reviewing');
  const pausedA = await store.getRefillDispatch(tenantId, dispAId);
  assert.equal(pausedA.dispatchedAt, undefined);
  assert.equal(pausedA.pausedForReview, true);
  assert.equal(pausedA.leaseId, undefined);

  // Staff rejects Batch 2's reviewing app -> Batch 1 redelivery #2 settles cleanly via 409 already_accepted!
  assert.equal((await store.rejectApplication(tenantId, { slotId: 'slot-r16-3-rej', applicationId: 'app-r16-3-b2-rev' })).status, 'rejected');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r16-3-rej', batchNumber: 1 }),
  })).status, 204);
  const dA = await store.getRefillDispatch(tenantId, dispAId);
  assert.ok(dA.dispatchedAt instanceof Date);
  assert.deepEqual(dA.notifiedUserIds, ['u-r16-3-a1']);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r16-3-a1', jstDate: '2026-03-07', dispatchId: dispAId, slotId: 'slot-r16-3-rej', retryKey: dA.recipients[0].retryKey,
    }),
    'owned_sent',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r16-3-a1', clock)).lastNotifiedJstDate, '2026-03-07');
  const callsA1 = httpCalls.filter((c) => c.to === 'u-r16-3-a1');
  assert.equal(callsA1.length, 2);
  assert.equal(callsA1[0].retryKey, callsA1[1].retryKey);

  // Part B: reviewing -> APPROVED (slot becomes reserved/terminal) -> Batch 1 redelivery safely closes with 204!
  const dispBId = refillTaskId({ tenantId, slotId: 'slot-r16-3-app', batchNumber: 1 });
  const pB = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r16-3-app', batchNumber: 1 }),
  });
  await gateB.promise;
  assert.deepEqual(await supersedeWhileInFlight('slot-r16-3-app', 'app-r16-3-sup-b'), { status: 'enqueued', batchNumber: 2 });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r16-3-app', batchNumber: 2 }),
  })).status, 204);

  let outageB = true;
  store.recordRefillPushSucceeded = async (t, input) => {
    if (outageB && input.userId === 'u-r16-3-b1') throw new Error('total outage B');
    return origSuccess(t, input);
  };
  store.updateRefillDispatch = async (t, dId, lu, u) => {
    if (outageB && dId === dispBId && 'userId' in u && u.userId === 'u-r16-3-b1') throw new Error('total outage B');
    return origUpdate(t, dId, lu, u);
  };
  store.confirmFlexDailyNotificationSent = async (t, input) => {
    if (outageB && input.userId === 'u-r16-3-b1') throw new Error('total outage B');
    return origConfirm(t, input);
  };
  resumeB.resolve();
  assert.equal((await pB).status, 503);
  outageB = false;
  store.recordRefillPushSucceeded = origSuccess;
  store.updateRefillDispatch = origUpdate;
  store.confirmFlexDailyNotificationSent = origConfirm;

  await store.submitApplication(tenantId, {
    applicationId: 'app-r16-3-b2-app', slotId: 'slot-r16-3-app', userId: 'u-r16-3-b2', customerName: 'Batch2確定応募', visitType: 'new', menuId: 'cut',
  });
  clock = new Date(clock.getTime() + 30_000);
  // While reviewing -> 204 (paused & open, zero retries burned)
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r16-3-app', batchNumber: 1 }),
  })).status, 204);
  assert.equal((await store.getRefillDispatch(tenantId, dispBId)).dispatchedAt, undefined);
  // Staff approves -> slot is now reserved -> Batch 1 redelivery closes cleanly with 204 without falsely promoting owned_pending!
  assert.equal((await store.approveApplication(tenantId, { slotId: 'slot-r16-3-app', applicationId: 'app-r16-3-b2-app' })).status, 'approved');
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r16-3-app', batchNumber: 1 }),
  })).status, 204);
  const dB = await store.getRefillDispatch(tenantId, dispBId);
  assert.ok(dB.dispatchedAt instanceof Date);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r16-3-b1', jstDate: '2026-03-07', dispatchId: dispBId, slotId: 'slot-r16-3-app', retryKey: dB.recipients[0].retryKey,
    }),
    'owned_pending',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r16-3-b1', clock)).lastNotifiedJstDate, undefined);
});

test('fault injection (Round 17 #1): pending escalation recovery on superseded, advanced, or closed batch clears escalationPending without enqueuing and returns 204', async () => {
  const clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const rawStore = store.store;
  const tenantId = 'salon-r17-1';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  for (const sId of ['slot-r17-1-sup', 'slot-r17-1-adv', 'slot-r17-1-closed']) {
    await store.createSlot(tenantId, sId, {
      startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 60, status: 'open', createdAt: clock,
    });
  }
  await store.closeSlot(tenantId, { slotId: 'slot-r17-1-closed', reason: 'staff_cancelled' });

  const enqueuedEscalations = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 1,
    logError: () => {},
    enqueueEscalation: async (task) => { enqueuedEscalations.push(task); },
    push: async () => {},
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Case A: Batch 1 has escalationPending=true AND superseded=true -> must NOT enqueue escalation and must return 204!
  const supDispId = refillTaskId({ tenantId, slotId: 'slot-r17-1-sup', batchNumber: 1 });
  await rawStore.create(`tenants/${tenantId}/refillDispatches/${supDispId}`, {
    slotId: 'slot-r17-1-sup',
    batchNumber: 1,
    source: 'date',
    recipients: [{ userId: 'u-1', menuId: 'cut', menuName: 'カット', source: 'date' }],
    notifiedUserIds: ['u-1'],
    failedUserIds: [],
    leaseUntil: clock,
    dispatchedAt: clock,
    superseded: true,
    escalationPending: true,
    escalationScheduleAt: new Date(clock.getTime() + 30 * 60_000),
    escalationTaskId: refillEscalationTaskId({ tenantId, slotId: 'slot-r17-1-sup', batchNumber: 1 }),
  });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r17-1-sup', batchNumber: 1 }),
  })).status, 204);
  assert.equal((await store.getRefillDispatch(tenantId, supDispId)).escalationPending, false);

  // Case B: Batch 1 has escalationPending=true while Batch 2 already started (refillBatchSequence=2) -> must NOT enqueue and returns 204!
  const advDisp1Id = refillTaskId({ tenantId, slotId: 'slot-r17-1-adv', batchNumber: 1 });
  const advDisp2Id = refillTaskId({ tenantId, slotId: 'slot-r17-1-adv', batchNumber: 2 });
  await rawStore.create(`tenants/${tenantId}/refillDispatches/${advDisp1Id}`, {
    slotId: 'slot-r17-1-adv',
    batchNumber: 1,
    source: 'date',
    recipients: [{ userId: 'u-2', menuId: 'cut', menuName: 'カット', source: 'date' }],
    notifiedUserIds: ['u-2'],
    failedUserIds: [],
    leaseUntil: clock,
    dispatchedAt: clock,
    escalationPending: true,
    escalationScheduleAt: new Date(clock.getTime() + 30 * 60_000),
    escalationTaskId: refillEscalationTaskId({ tenantId, slotId: 'slot-r17-1-adv', batchNumber: 1 }),
  });
  await rawStore.create(`tenants/${tenantId}/refillDispatches/${advDisp2Id}`, {
    slotId: 'slot-r17-1-adv',
    batchNumber: 2,
    source: 'flex',
    recipients: [],
    notifiedUserIds: [],
    failedUserIds: [],
    leaseUntil: clock,
  });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r17-1-adv', batchNumber: 1 }),
  })).status, 204);
  assert.equal((await store.getRefillDispatch(tenantId, advDisp1Id)).escalationPending, false);

  // Case C: Batch 1 has escalationPending=true while slot is closed -> must NOT enqueue and returns 204!
  const closedDispId = refillTaskId({ tenantId, slotId: 'slot-r17-1-closed', batchNumber: 1 });
  await rawStore.create(`tenants/${tenantId}/refillDispatches/${closedDispId}`, {
    slotId: 'slot-r17-1-closed',
    batchNumber: 1,
    source: 'date',
    recipients: [{ userId: 'u-3', menuId: 'cut', menuName: 'カット', source: 'date' }],
    notifiedUserIds: ['u-3'],
    failedUserIds: [],
    leaseUntil: clock,
    dispatchedAt: clock,
    escalationPending: true,
    escalationScheduleAt: new Date(clock.getTime() + 30 * 60_000),
    escalationTaskId: refillEscalationTaskId({ tenantId, slotId: 'slot-r17-1-closed', batchNumber: 1 }),
  });
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r17-1-closed', batchNumber: 1 }),
  })).status, 204);
  assert.equal((await store.getRefillDispatch(tenantId, closedDispId)).escalationPending, false);
  assert.deepEqual(enqueuedEscalations, []);
});

test('fault injection (Round 17 #2): superseded Batch 1 pauses with 204 during reviewing (zero retry burn), resumes via fresh deterministic task on reject/timeout even after transient enqueue error, and settles via 409', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r17-2';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r17-2', {
    startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 60, status: 'open', createdAt: clock,
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r17-2-b1', { customerName: 'B1客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r17-2-b1', ['holiday_morning'], new Date(clock.getTime() + 1));
  await store.upsertWaitlistProfile(tenantId, 'u-r17-2-b2', { customerName: 'B2客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r17-2-b2', ['holiday_morning'], new Date(clock.getTime() + 2));

  const gateB1 = Promise.withResolvers();
  const resumeB1 = Promise.withResolvers();
  const seenKeys = new Map();
  const httpCalls = [];
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R17_2: 'token-fixture' },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body));
      const retryKey = init.headers['X-Line-Retry-Key'];
      httpCalls.push({ to: body.to, retryKey });
      if (body.to === 'u-r17-2-b1' && !seenKeys.has(retryKey)) {
        gateB1.resolve();
        await resumeB1.promise;
      }
      if (seenKeys.has(retryKey)) {
        return new Response(JSON.stringify({ message: 'Conflict' }), {
          status: 409,
          headers: { 'X-Line-Accepted-Request-Id': seenKeys.get(retryKey) },
        });
      }
      seenKeys.set(retryKey, `req-${seenKeys.size + 1}`);
      return new Response('{}', { status: 200 });
    },
  });

  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 1,
    logError: () => {},
    push: lineClient.pushMessage,
  });
  const app = createRefillNotifyHandler(queue, notify);

  const enqueuedTasks = [];
  let failResumeEnqueueOnce = false;
  const triggerNext = createNextRefillBatchTrigger({
    getStore: () => store,
    now,
    enqueue: async (task) => {
      if (failResumeEnqueueOnce && task.resumeTriggerId !== undefined) {
        failResumeEnqueueOnce = false;
        throw new Error('transient Cloud Tasks enqueue failure on resume');
      }
      enqueuedTasks.push(task);
    },
  });

  // Start Batch 1 -> pause mid-push -> supersede & enqueue Batch 2 -> run Batch 2
  const disp1Id = refillTaskId({ tenantId, slotId: 'slot-r17-2', batchNumber: 1 });
  const pB1 = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r17-2', batchNumber: 1 }),
  });
  await gateB1.promise;
  await store.submitApplication(tenantId, {
    applicationId: 'app-r17-sup', slotId: 'slot-r17-2', userId: 'u-other-r17', customerName: '他応募', visitType: 'new', menuId: 'cut',
  });
  const rejSup = await store.rejectApplication(tenantId, { slotId: 'slot-r17-2', applicationId: 'app-r17-sup' });
  assert.deepEqual(
    await triggerNext({ tenantId, slotId: 'slot-r17-2', triggerApplicationId: 'app-r17-sup', targetBatchNumber: rejSup.nextBatchTargetNumber }),
    { status: 'enqueued', batchNumber: 2 },
  );
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedTasks[0]),
  })).status, 204);

  // Total post-push DB outage on Batch 1 -> HTTP 503
  const origSuccess = store.recordRefillPushSucceeded.bind(store);
  const origUpdate = store.updateRefillDispatch.bind(store);
  const origConfirm = store.confirmFlexDailyNotificationSent.bind(store);
  let outage = true;
  store.recordRefillPushSucceeded = async (t, input) => {
    if (outage && input.userId === 'u-r17-2-b1') throw new Error('total outage');
    return origSuccess(t, input);
  };
  store.updateRefillDispatch = async (t, dId, lu, u) => {
    if (outage && dId === disp1Id && 'userId' in u && u.userId === 'u-r17-2-b1') throw new Error('total outage');
    return origUpdate(t, dId, lu, u);
  };
  store.confirmFlexDailyNotificationSent = async (t, input) => {
    if (outage && input.userId === 'u-r17-2-b1') throw new Error('total outage');
    return origConfirm(t, input);
  };
  resumeB1.resolve();
  assert.equal((await pB1).status, 503);
  outage = false;
  store.recordRefillPushSucceeded = origSuccess;
  store.updateRefillDispatch = origUpdate;
  store.confirmFlexDailyNotificationSent = origConfirm;

  // Batch 2 applicant submits -> reviewing!
  await store.submitApplication(tenantId, {
    applicationId: 'app-r17-b2-rev', slotId: 'slot-r17-2', userId: 'u-r17-2-b2', customerName: 'B2応募', visitType: 'new', menuId: 'cut',
  });
  clock = new Date(clock.getTime() + 30_000);

  // Batch 1 redelivery during reviewing returns 204 (zero retries burned), keeps dispatchedAt undefined, sets pausedForReview=true, clears lease!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r17-2', batchNumber: 1 }),
  })).status, 204);
  const paused1 = await store.getRefillDispatch(tenantId, disp1Id);
  assert.equal(paused1.dispatchedAt, undefined);
  assert.equal(paused1.pausedForReview, true);
  assert.equal(paused1.leaseId, undefined);
  // Duplicate delivery during reviewing also returns 204 (never busy 503!)
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r17-2', batchNumber: 1 }),
  })).status, 204);

  // Batch 2 applicant is REJECTED -> triggerNext resumes paused Batch 1 with fresh deterministic resumeTriggerId (even after 1 transient enqueue error)!
  const rejB2 = await store.rejectApplication(tenantId, { slotId: 'slot-r17-2', applicationId: 'app-r17-b2-rev' });
  assert.equal(rejB2.status, 'rejected');
  enqueuedTasks.length = 0;
  failResumeEnqueueOnce = true;
  await assert.rejects(
    triggerNext({ tenantId, slotId: 'slot-r17-2', triggerApplicationId: 'app-r17-b2-rev', targetBatchNumber: rejB2.nextBatchTargetNumber }),
    /transient Cloud Tasks enqueue failure/,
  );
  // Pending marker must remain persisted on slot so retry succeeds!
  assert.equal((await store.getSlot(tenantId, 'slot-r17-2')).nextBatchPendingTriggerId, 'app-r17-b2-rev');

  // Retry triggerNext -> enqueues Batch 1 resume task with distinct deterministic Cloud Task ID!
  assert.deepEqual(
    await triggerNext({ tenantId, slotId: 'slot-r17-2', triggerApplicationId: 'app-r17-b2-rev', targetBatchNumber: rejB2.nextBatchTargetNumber }),
    { status: 'no_more_recipients' },
  );
  assert.equal((await store.getSlot(tenantId, 'slot-r17-2')).nextBatchPendingTriggerId, undefined);
  assert.equal(enqueuedTasks.length, 1);
  assert.deepEqual(enqueuedTasks[0], {
    tenantId,
    slotId: 'slot-r17-2',
    batchNumber: 1,
    resumeTriggerId: 'app-r17-b2-rev',
  });
  assert.notEqual(refillCloudTaskId(enqueuedTasks[0]), disp1Id, 'resume Cloud Task ID must differ from original task ID');

  // Deliver the resumed task via HTTP handler -> reuses exact same X-Line-Retry-Key -> 409 already_accepted -> settles & closes Batch 1!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedTasks[0]),
  })).status, 204);
  const done1 = await store.getRefillDispatch(tenantId, disp1Id);
  assert.ok(done1.dispatchedAt instanceof Date);
  assert.equal(done1.pausedForReview, undefined);
  assert.deepEqual(done1.notifiedUserIds, ['u-r17-2-b1']);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r17-2-b1', jstDate: '2026-03-07', dispatchId: disp1Id, slotId: 'slot-r17-2', retryKey: done1.recipients[0].retryKey,
    }),
    'owned_sent',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r17-2-b1', clock)).lastNotifiedJstDate, '2026-03-07');
  const callsB1 = httpCalls.filter((c) => c.to === 'u-r17-2-b1');
  assert.equal(callsB1.length, 2);
  assert.equal(callsB1[0].retryKey, callsB1[1].retryKey);
});

test('fault injection (Round 17 #3): superseded batch with unsettled pushAttempted closes cleanly (dispatchedAt set) after JST midnight skip so immediate duplicate delivery returns 204', async () => {
  let clock = new Date('2026-03-07T14:59:00Z'); // Sat 23:59 JST (Day D = 2026-03-07)
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r17-3';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r17-mid', {
    startAt: new Date('2026-03-08T02:00:00Z'), durationMinutes: 60, status: 'open', createdAt: clock,
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r17-mid', { customerName: '日跨ぎ置換客', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r17-mid', ['holiday_morning'], new Date(clock.getTime() + 1));

  const gate = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const pushCalls = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 1,
    logError: () => {},
    push: async (_t, user, _msgs, key) => {
      pushCalls.push({ user, key, jstDate: jstDateString(clock) });
      if (pushCalls.length === 1) {
        gate.resolve();
        await resume.promise;
        throw new LineMessagingError('http', 500);
      }
    },
  });
  const app = createRefillNotifyHandler(queue, notify);

  // Day D (23:59 JST): pushAttempted=true -> supersede mid-push -> LINE 500 -> HTTP 503 (keeps Batch 1 open!)
  const dispId = refillTaskId({ tenantId, slotId: 'slot-r17-mid', batchNumber: 1 });
  const p1 = app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r17-mid', batchNumber: 1 }),
  });
  await gate.promise;
  assert.equal(await store.supersedeInProgressRefillDispatches(tenantId, 'slot-r17-mid', { beforeBatchNumber: 2 }), 1);
  resume.resolve();
  assert.equal((await p1).status, 503);
  assert.equal((await store.getRefillDispatch(tenantId, dispId)).dispatchedAt, undefined);

  // Cross JST midnight to Day D+1 (2026-03-08 00:01 JST)
  clock = new Date('2026-03-07T15:01:00Z');

  // Redelivery #1 on Day D+1: skips without calling LINE, keeps Day D owned_pending (NOT sent), does NOT touch Day D+1,
  // AND atomically closes Batch 1 (dispatchedAt set) returning HTTP 204!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r17-mid', batchNumber: 1 }),
  })).status, 204);
  assert.equal(pushCalls.length, 1, 'must NOT call LINE after crossing JST midnight');
  const closedDisp = await store.getRefillDispatch(tenantId, dispId);
  assert.ok(closedDisp.dispatchedAt instanceof Date, 'superseded batch must be closed after JST midnight skip');
  assert.equal(closedDisp.leaseId, undefined);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r17-mid', jstDate: '2026-03-07', dispatchId: dispId, slotId: 'slot-r17-mid', retryKey: pushCalls[0].key,
    }),
    'owned_pending',
    'Day D claim must stay owned_pending (never falsely marked sent)',
  );
  assert.equal(await store.hasFlexDailyNotification(tenantId, 'u-r17-mid', '2026-03-08'), false, 'Day D+1 must remain untouched');
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r17-mid', clock)).lastNotifiedJstDate, undefined);

  // Immediate duplicate delivery (same millisecond, before 25s lease would have expired) MUST return 204, NEVER 503!
  assert.equal((await app.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r17-mid', batchNumber: 1 }),
  })).status, 204);
});

test('fault injection (Round 18): no-more-recipients escalation resumes paused Batch 1 before clearing nextBatchPendingTriggerId, and application-flow timeout retry failsafe resumes even if marker was already cleared', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r18';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r18-a', {
    startAt: new Date('2026-03-07T02:00:00Z'), durationMinutes: 60, status: 'open', createdAt: clock,
  });
  await store.createSlot(tenantId, 'slot-r18-b', {
    startAt: new Date('2026-03-07T04:00:00Z'), durationMinutes: 60, status: 'open', createdAt: clock,
  });

  const setupUser = async (uid, band, offsetMs) => {
    await store.upsertWaitlistProfile(tenantId, uid, { customerName: uid, visitType: 'new', menuId: 'cut' });
    await store.saveFlexWaitlist(tenantId, uid, [band], new Date(clock.getTime() + offsetMs));
  };
  await setupUser('u-r18-a1', 'holiday_morning', 1);
  await setupUser('u-r18-a2', 'holiday_morning', 2);
  await setupUser('u-r18-b1', 'holiday_afternoon', 3);
  await setupUser('u-r18-b2', 'holiday_afternoon', 4);

  const gateA = Promise.withResolvers();
  const resumeA = Promise.withResolvers();
  const gateB = Promise.withResolvers();
  const resumeB = Promise.withResolvers();
  const seenKeys = new Map();
  const httpCalls = [];
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R18: 'token-fixture' },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body));
      const retryKey = init.headers['X-Line-Retry-Key'];
      httpCalls.push({ to: body.to, retryKey });
      if (body.to === 'u-r18-a1' && !seenKeys.has(retryKey)) {
        gateA.resolve();
        await resumeA.promise;
      }
      if (body.to === 'u-r18-b1' && !seenKeys.has(retryKey)) {
        gateB.resolve();
        await resumeB.promise;
      }
      if (seenKeys.has(retryKey)) {
        return new Response(JSON.stringify({ message: 'Conflict' }), {
          status: 409,
          headers: { 'X-Line-Accepted-Request-Id': seenKeys.get(retryKey) },
        });
      }
      seenKeys.set(retryKey, `req-${seenKeys.size + 1}`);
      return new Response('{}', { status: 200 });
    },
  });

  const enqueuedNotify = [];
  let failEnqueueResume = false;
  const enqueueNotify = async (task) => {
    if (failEnqueueResume && task.resumeTriggerId !== undefined) {
      throw new Error('transient Cloud Tasks enqueue failure');
    }
    enqueuedNotify.push(task);
  };

  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 1,
    logError: () => {},
    enqueueEscalation: async () => {},
    push: lineClient.pushMessage,
  });
  const triggerNext = createNextRefillBatchTrigger({ getStore: () => store, now, enqueue: enqueueNotify });
  const escalate = createRefillEscalationProcessor({ getStore: () => store, now, enqueue: enqueueNotify });
  const flow = createApplicationFlow({
    getStore: () => store,
    now,
    logError: () => {},
    pushMessage: async () => {},
    enqueueNextRefillBatch: async (input) => {
      await triggerNext(input);
    },
  });

  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);
  const timeoutApp = createApplicationTimeoutHandler(queue, flow.handleApplicationTimeout);

  const origSuccess = store.recordRefillPushSucceeded.bind(store);
  const origUpdate = store.updateRefillDispatch.bind(store);
  const origConfirm = store.confirmFlexDailyNotificationSent.bind(store);

  const setupPausedBatch1AndBatch2Reviewing = async (sId, u1, u2, gate, resume, supAppId, b2AppId) => {
    const d1Id = refillTaskId({ tenantId, slotId: sId, batchNumber: 1 });
    const p1 = notifyApp.request('/internal/refill-notify', {
      method: 'POST', headers: notifyHeaders({ tenantId, slotId: sId, batchNumber: 1 }),
    });
    await gate.promise;
    await store.submitApplication(tenantId, {
      applicationId: supAppId, slotId: sId, userId: `u-other-${supAppId}`, customerName: '他応募', visitType: 'new', menuId: 'cut',
    });
    const rejSup = await store.rejectApplication(tenantId, { slotId: sId, applicationId: supAppId });
    enqueuedNotify.length = 0;
    assert.deepEqual(
      await triggerNext({ tenantId, slotId: sId, triggerApplicationId: supAppId, targetBatchNumber: rejSup.nextBatchTargetNumber }),
      { status: 'enqueued', batchNumber: 2 },
    );
    assert.equal((await notifyApp.request('/internal/refill-notify', {
      method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
    })).status, 204);

    let outage = true;
    store.recordRefillPushSucceeded = async (t, input) => {
      if (outage && input.userId === u1) throw new Error('total outage');
      return origSuccess(t, input);
    };
    store.updateRefillDispatch = async (t, dId, lu, u) => {
      if (outage && dId === d1Id && 'userId' in u && u.userId === u1) throw new Error('total outage');
      return origUpdate(t, dId, lu, u);
    };
    store.confirmFlexDailyNotificationSent = async (t, input) => {
      if (outage && input.userId === u1) throw new Error('total outage');
      return origConfirm(t, input);
    };
    resume.resolve();
    assert.equal((await p1).status, 503);
    outage = false;
    store.recordRefillPushSucceeded = origSuccess;
    store.updateRefillDispatch = origUpdate;
    store.confirmFlexDailyNotificationSent = origConfirm;

    // Batch 2 applicant submits -> reviewing, then Batch 1 redelivers and parks as pausedForReview=true (204)
    await store.submitApplication(tenantId, {
      applicationId: b2AppId, slotId: sId, userId: u2, customerName: 'B2応募', visitType: 'new', menuId: 'cut',
    });
    clock = new Date(clock.getTime() + 30_000);
    assert.equal((await notifyApp.request('/internal/refill-notify', {
      method: 'POST', headers: notifyHeaders({ tenantId, slotId: sId, batchNumber: 1 }),
    })).status, 204);
    const paused = await store.getRefillDispatch(tenantId, d1Id);
    assert.equal(paused.pausedForReview, true);
    assert.equal(paused.dispatchedAt, undefined);
    return d1Id;
  };

  // Part A (Exact Codex Round 18 repro):
  // 1. Batch 1 pausedForReview=true (204)
  // 2. Batch 2 application timeout fails once to enqueue resume -> 503 (nextBatchPendingTriggerId stays set)
  // 3. Before timeout retries, no-more-recipients Batch 2 escalation fires:
  //    - When resume enqueue fails -> returns 503 and MUST NOT clear nextBatchPendingTriggerId!
  //    - When resume enqueue succeeds -> enqueues Batch 1 resume BEFORE clearing nextBatchPendingTriggerId -> 204!
  // 4. Timeout retry also returns 204 cleanly, and delivering the resumed Batch 1 settles via 409 already_accepted!
  const d1A = await setupPausedBatch1AndBatch2Reviewing('slot-r18-a', 'u-r18-a1', 'u-r18-a2', gateA, resumeA, 'app-r18-sup-a', 'app-r18-b2-a');
  clock = new Date(clock.getTime() + 31 * 60_000); // past both 30m review timeout and 30m escalation delay

  enqueuedNotify.length = 0;
  failEnqueueResume = true;
  assert.equal((await timeoutApp.request('/internal/application-timeout', {
    method: 'POST', headers: timeoutHeaders({ tenantId, slotId: 'slot-r18-a', applicationId: 'app-r18-b2-a' }),
  })).status, 503);
  assert.equal((await store.getSlot(tenantId, 'slot-r18-a')).nextBatchPendingTriggerId, 'app-r18-b2-a');

  // No-more-recipients Batch 2 escalation while resume enqueue is still failing -> 503 & marker NOT cleared!
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r18-a', batchNumber: 2 }),
  })).status, 503);
  assert.equal((await store.getSlot(tenantId, 'slot-r18-a')).nextBatchPendingTriggerId, 'app-r18-b2-a');

  // Resume enqueue recovers -> Batch 2 escalation resumes paused Batch 1 BEFORE clearing marker -> 204!
  failEnqueueResume = false;
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r18-a', batchNumber: 2 }),
  })).status, 204);
  assert.equal((await store.getSlot(tenantId, 'slot-r18-a')).nextBatchPendingTriggerId, undefined);
  assert.equal(enqueuedNotify.length, 1);
  assert.deepEqual(enqueuedNotify[0], {
    tenantId,
    slotId: 'slot-r18-a',
    batchNumber: 1,
    resumeTriggerId: 'app-r18-b2-a',
  });

  // Deliver resumed Batch 1 -> settles via 409 already_accepted -> notifiedUserIds, owned_sent, lastNotifiedJstDate, closed!
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  const settledA = await store.getRefillDispatch(tenantId, d1A);
  assert.ok(settledA.dispatchedAt instanceof Date);
  assert.equal(settledA.pausedForReview, undefined);
  assert.deepEqual(settledA.notifiedUserIds, ['u-r18-a1']);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r18-a1', jstDate: '2026-03-07', dispatchId: d1A, slotId: 'slot-r18-a', retryKey: settledA.recipients[0].retryKey,
    }),
    'owned_sent',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r18-a1', clock)).lastNotifiedJstDate, '2026-03-07');
  assert.equal((await timeoutApp.request('/internal/application-timeout', {
    method: 'POST', headers: timeoutHeaders({ tenantId, slotId: 'slot-r18-a', applicationId: 'app-r18-b2-a' }),
  })).status, 204);

  // Part B (application-flow.ts:1312 failsafe):
  // Even if nextBatchPendingTriggerId was ALREADY cleared while pausedForReview=true Batch 1 remains open,
  // timeout retry via HTTP handler MUST resume Batch 1 (returning 503 if resume enqueue fails, 204 once enqueued)!
  const d1B = await setupPausedBatch1AndBatch2Reviewing('slot-r18-b', 'u-r18-b1', 'u-r18-b2', gateB, resumeB, 'app-r18-sup-b', 'app-r18-b2-b');
  clock = new Date(clock.getTime() + 31 * 60_000);
  enqueuedNotify.length = 0;
  failEnqueueResume = true;
  assert.equal((await timeoutApp.request('/internal/application-timeout', {
    method: 'POST', headers: timeoutHeaders({ tenantId, slotId: 'slot-r18-b', applicationId: 'app-r18-b2-b' }),
  })).status, 503);
  // Simulate nextBatchPendingTriggerId already cleared before timeout retry arrives!
  await store.clearSlotNextBatchPending(tenantId, 'slot-r18-b', 'app-r18-b2-b');
  assert.equal((await store.getSlot(tenantId, 'slot-r18-b')).nextBatchPendingTriggerId, undefined);

  // Timeout retry #1 while resume enqueue still fails -> MUST return 503 (never silently 204 while pausedForReview remains!)
  assert.equal((await timeoutApp.request('/internal/application-timeout', {
    method: 'POST', headers: timeoutHeaders({ tenantId, slotId: 'slot-r18-b', applicationId: 'app-r18-b2-b' }),
  })).status, 503);
  // Timeout retry #2 after enqueue recovers -> enqueues Batch 1 resume & returns 204!
  failEnqueueResume = false;
  assert.equal((await timeoutApp.request('/internal/application-timeout', {
    method: 'POST', headers: timeoutHeaders({ tenantId, slotId: 'slot-r18-b', applicationId: 'app-r18-b2-b' }),
  })).status, 204);
  assert.equal(enqueuedNotify.length, 1);
  assert.deepEqual(enqueuedNotify[0], {
    tenantId,
    slotId: 'slot-r18-b',
    batchNumber: 1,
    resumeTriggerId: 'app-r18-b2-b',
  });
  // Deliver resumed Batch 1 -> settles via 409 already_accepted -> notifiedUserIds, owned_sent, lastNotifiedJstDate, closed!
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  const settledB = await store.getRefillDispatch(tenantId, d1B);
  assert.ok(settledB.dispatchedAt instanceof Date);
  assert.equal(settledB.pausedForReview, undefined);
  assert.deepEqual(settledB.notifiedUserIds, ['u-r18-b1']);
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r18-b1', jstDate: '2026-03-07', dispatchId: d1B, slotId: 'slot-r18-b', retryKey: settledB.recipients[0].retryKey,
    }),
    'owned_sent',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r18-b1', clock)).lastNotifiedJstDate, '2026-03-07');
  const callsB1 = httpCalls.filter((c) => c.to === 'u-r18-b1');
  assert.equal(callsB1.length, 2);
  assert.equal(callsB1[0].retryKey, callsB1[1].retryKey);
});

test('Round 20: flex waitlist added at T=5m after date-only Batch 1 (0 flex at T=0) is notified at T=30m via escalation', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r20';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r20', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  // T=0: ONLY a date-specified waitlist exists (0 active flex waitlists!)
  await store.createWaitlist(tenantId, 'wl-r20-date', {
    targetDate: '2026-03-07', userId: 'u-r20-date', menuId: 'cut', createdAt: new Date(clock.getTime() + 1),
  });

  const pushed = [];
  const escalations = [];
  const enqueuedNotify = [];
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 1,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation: async (task) => { escalations.push(task); },
    push: async (_t, user) => { pushed.push(user); },
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedNotify.push(task); },
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  // T=0: Batch 1 notifies date-specified u-r20-date and schedules 30m escalation task even though flex=0 at T=0!
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r20', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(pushed, ['u-r20-date']);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].batchNumber, 1);

  // T=5m: Eligible flex waitlist customer registers!
  clock = new Date(clock.getTime() + 5 * 60_000);
  await store.upsertWaitlistProfile(tenantId, 'u-r20-flex', { customerName: '後からゆる登録', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r20-flex', ['holiday_morning'], clock);

  // T=30m: No applications arrived -> scheduled escalation fires -> enqueues Batch 2 -> notifies u-r20-flex!
  clock = new Date(clock.getTime() + 25 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r20', batchNumber: 1 }),
  })).status, 204);
  assert.equal(enqueuedNotify.length, 1);
  assert.deepEqual(enqueuedNotify[0], { tenantId, slotId: 'slot-r20', batchNumber: 2 });

  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.deepEqual(pushed, ['u-r20-date', 'u-r20-flex']);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r20-flex', clock)).lastNotifiedJstDate, '2026-03-07');
});

test('Round 21: APPLICATION_REVIEW_TIMEOUT_MINUTES parsing in refill-task matches application-flow (including 030, whitespace, defaults, and invalid boundaries)', () => {
  const validCases = [
    [undefined, 30],
    ['', 30],
    ['   ', 30],
    ['030', 30],
    [' 030 ', 30],
    ['001', 1],
    ['30', 30],
    ['45', 45],
  ];
  for (const [raw, expected] of validCases) {
    const env = raw === undefined ? {} : { [APPLICATION_REVIEW_TIMEOUT_ENV_KEY]: raw };
    const flowValue = resolveFlowApplicationTimeoutMinutes({ env });
    const refillValue = resolveRefillEscalationDelayMinutes(undefined, env);
    assert.equal(flowValue, expected, `application-flow mismatch for ${JSON.stringify(raw)}`);
    assert.equal(refillValue, expected, `refill-task mismatch for ${JSON.stringify(raw)}`);
    assert.equal(refillValue, flowValue, `parity mismatch for ${JSON.stringify(raw)}`);
  }

  // Fallback APPLICATION_TIMEOUT_MINUTES also shares the exact same parser (zero-padded and whitespace-trimmed).
  assert.equal(resolveApplicationTimeoutMinutes(undefined, { APPLICATION_TIMEOUT_MINUTES: '020' }), 20);
  assert.equal(resolveApplicationTimeoutMinutes(undefined, { APPLICATION_TIMEOUT_MINUTES: ' 015 ' }), 15);
  assert.equal(
    resolveRefillEscalationDelayMinutes(undefined, {
      [APPLICATION_REVIEW_TIMEOUT_ENV_KEY]: '   ',
      APPLICATION_TIMEOUT_MINUTES: '020',
    }),
    20,
  );

  const invalidCases = ['0', '000', '-10', '30.5', 'abc', '+30', '1e2', '1_0', '9'.repeat(400)];
  for (const invalid of invalidCases) {
    const env = { [APPLICATION_REVIEW_TIMEOUT_ENV_KEY]: invalid };
    let flowErr;
    let refillErr;
    try {
      resolveFlowApplicationTimeoutMinutes({ env });
    } catch (error) {
      flowErr = error;
    }
    try {
      resolveRefillEscalationDelayMinutes(undefined, env);
    } catch (error) {
      refillErr = error;
    }
    assert.ok(flowErr instanceof RangeError, `expected RangeError from application-flow for ${JSON.stringify(invalid)}`);
    assert.ok(refillErr instanceof RangeError, `expected RangeError from refill-task for ${JSON.stringify(invalid)}`);
    assert.equal(refillErr.message, flowErr.message, `error message mismatch for ${JSON.stringify(invalid)}`);
  }
});

test('Round 22: partial-success Batch 1 (A=200, B=500 across all 3 attempts) pre-schedules 30m escalation once and escalates at T=30m to eligible flex waitlist C without duplicates', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r22-main';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r22', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  // Date-specified A & B + eligible flex waitlist C
  await store.createWaitlist(tenantId, 'wl-r22-a', {
    targetDate: '2026-03-07', userId: 'u-r22-a', menuId: 'cut', createdAt: new Date(clock.getTime() + 1),
  });
  await store.createWaitlist(tenantId, 'wl-r22-b', {
    targetDate: '2026-03-07', userId: 'u-r22-b', menuId: 'cut', createdAt: new Date(clock.getTime() + 2),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r22-c', { customerName: 'ゆる客C', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r22-c', ['holiday_morning'], new Date(clock.getTime() + 3));

  const pushCalls = [];
  const escalations = [];
  const enqueuedNotify = [];
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R22_MAIN: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const retryKey = init.headers['X-Line-Retry-Key'];
      pushCalls.push({ to: body.to, retryKey });
      if (body.to === 'u-r22-b') {
        return new Response('{"message":"internal error"}', { status: 500 });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation: async (task) => { escalations.push(task); },
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedNotify.push(task); },
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  const batch1Id = refillTaskId({ tenantId, slotId: 'slot-r22', batchNumber: 1 });
  const t0 = clock.getTime();

  // Attempt 1 (T=0): A succeeds (200), B fails (500) -> returns 503 AND pre-schedules 30m escalation once!
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r22', batchNumber: 1 }),
  })).status, 503);
  assert.equal(escalations.length, 1, 'Attempt 1 must pre-schedule exactly 1 escalation task');
  assert.equal(escalations[0].batchNumber, 1);
  assert.equal(escalations[0].scheduleTime.getTime(), t0 + 30 * 60_000);

  // Attempt 2 (T=10s) & Attempt 3 (T=30s): B keeps failing 500, exhausting Cloud Tasks max_attempts=3
  clock = new Date(t0 + 10_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r22', batchNumber: 1 }),
  })).status, 503);
  clock = new Date(t0 + 30_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r22', batchNumber: 1 }),
  })).status, 503);

  // Verify post-3-attempts state: A sent once, B retried 3x with same retryKey, 1 escalation scheduled, dispatchedAt unset
  assert.equal(pushCalls.filter((c) => c.to === 'u-r22-a').length, 1);
  const bCalls = pushCalls.filter((c) => c.to === 'u-r22-b');
  assert.equal(bCalls.length, 3);
  assert.equal(new Set(bCalls.map((c) => c.retryKey)).size, 1);
  assert.equal(escalations.length, 1, 'Retries must NOT enqueue duplicate escalation tasks');

  const d1AfterAttempts = await store.getRefillDispatch(tenantId, batch1Id);
  assert.deepEqual(d1AfterAttempts.notifiedUserIds, ['u-r22-a']);
  assert.equal(d1AfterAttempts.dispatchedAt, undefined);
  assert.equal(d1AfterAttempts.escalationEnqueued, true);
  assert.equal(d1AfterAttempts.escalationPending, false);
  assert.equal(d1AfterAttempts.recipients.find((r) => r.userId === 'u-r22-b')?.pushAttempted, true);

  // 1ms before T=30m -> 503 not_due
  clock = new Date(t0 + 30 * 60_000 - 1);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r22', batchNumber: 1 }),
  })).status, 503);
  assert.equal(enqueuedNotify.length, 0);

  // At T=30m (Batch 1 lease expired, slot open, 0 apps): escalation supersedes Batch 1 and enqueues Batch 2!
  clock = new Date(t0 + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r22', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(enqueuedNotify, [{ tenantId, slotId: 'slot-r22', batchNumber: 2 }]);

  const d1Superseded = await store.getRefillDispatch(tenantId, batch1Id);
  assert.equal(d1Superseded.superseded, true);

  // Execute Batch 2 -> notifies eligible flex waitlist C without re-sending A or B!
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r22-c').length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r22-a').length, 1, 'A must never be double-notified');
  assert.equal(pushCalls.filter((c) => c.to === 'u-r22-b').length, 3, 'B (pushAttempted=true) must never be re-notified in Batch 2');
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r22-c', clock)).lastNotifiedJstDate, '2026-03-07');
});

test('Round 22 edge cases: active lease returns 503 busy, flex B owned_pending preserved, retry recovery avoids duplicate escalation, and superseded race blocks stale pre-schedule', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r22-edge';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });

  // --- Sub-case A & B: Flex partial batch (A=200, B=500 x3) + active lease 503 busy + owned_pending claim protection ---
  await store.createSlot(tenantId, 'slot-r22-flex', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  for (const [uid, name, offset] of [
    ['u-r22-fa', 'ゆるA', 1],
    ['u-r22-fb', 'ゆるB', 2],
    ['u-r22-fc', 'ゆるC', 3],
  ]) {
    await store.upsertWaitlistProfile(tenantId, uid, { customerName: name, visitType: 'new', menuId: 'cut' });
    await store.saveFlexWaitlist(tenantId, uid, ['holiday_morning'], new Date(clock.getTime() + offset));
  }

  const pushCalls = [];
  const escalations = [];
  const enqueuedNotify = [];
  let failUserId = 'u-r22-fb';
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R22_EDGE: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      pushCalls.push({ to: body.to, retryKey: init.headers['X-Line-Retry-Key'] });
      if (body.to === failUserId) {
        return new Response('{"message":"internal error"}', { status: 500 });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation: async (task) => { escalations.push(task); },
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedNotify.push(task); },
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  const t0 = clock.getTime();
  for (let attempt = 0; attempt < 3; attempt++) {
    clock = new Date(t0 + attempt * 10_000);
    assert.equal((await notifyApp.request('/internal/refill-notify', {
      method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r22-flex', batchNumber: 1 }),
    })).status, 503);
  }
  assert.equal(escalations.filter((e) => e.slotId === 'slot-r22-flex').length, 1);

  const flexBatch1Id = refillTaskId({ tenantId, slotId: 'slot-r22-flex', batchNumber: 1 });
  const flexD1 = await store.getRefillDispatch(tenantId, flexBatch1Id);
  const flexBRecipient = flexD1.recipients.find((r) => r.userId === 'u-r22-fb');
  assert.ok(flexBRecipient?.retryKey);

  // Simulate active lease right at T=30m -> /internal/refill-escalate MUST return 503 (busy), NOT supersede!
  clock = new Date(t0 + 30 * 60_000);
  const activeLease = await store.acquireRefillDispatch(tenantId, flexBatch1Id, {
    slotId: 'slot-r22-flex',
    recipients: flexD1.recipients,
    batchNumber: 1,
  });
  assert.equal(typeof activeLease, 'object');
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r22-flex', batchNumber: 1 }),
  })).status, 503);
  assert.equal(enqueuedNotify.length, 0);
  assert.equal((await store.getRefillDispatch(tenantId, flexBatch1Id)).superseded, undefined);

  // After lease expires -> escalation returns 204, supersedes Batch 1, preserves B's owned_pending claim, and notifies C!
  clock = new Date(activeLease.leaseUntil.getTime() + 1);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r22-flex', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(enqueuedNotify, [{ tenantId, slotId: 'slot-r22-flex', batchNumber: 2 }]);

  // Verify B's owned_pending claim was NEITHER released NOR falsely confirmed as owned_sent!
  assert.equal(
    await store.claimFlexDailyNotification(tenantId, {
      userId: 'u-r22-fb',
      jstDate: '2026-03-07',
      dispatchId: flexBatch1Id,
      slotId: 'slot-r22-flex',
      retryKey: flexBRecipient.retryKey,
    }),
    'owned_pending',
  );
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r22-fb', clock)).lastNotifiedJstDate, undefined);

  // Batch 2 notifies C only (never A or B)
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r22-fc').length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r22-fa').length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r22-fb').length, 3);

  // --- Sub-case C: Attempt 1 partial 500 -> Attempt 2 recovers with 200 -> 1 escalation anchored at T=0, due at T=30m ---
  clock = new Date('2026-03-07T01:00:00Z');
  const tRec = clock.getTime();
  await store.createSlot(tenantId, 'slot-r22-rec', {
    startAt: new Date('2026-03-07T04:00:00Z'), // 13:00 JST (holiday_afternoon)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r22-ra', {
    targetDate: '2026-03-07', userId: 'u-r22-ra', menuId: 'cut', createdAt: new Date(tRec + 1),
  });
  await store.createWaitlist(tenantId, 'wl-r22-rb', {
    targetDate: '2026-03-07', userId: 'u-r22-rb', menuId: 'cut', createdAt: new Date(tRec + 2),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r22-rc', { customerName: 'ゆるRC', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r22-rc', ['holiday_afternoon'], new Date(tRec + 3));

  failUserId = 'u-r22-rb';
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r22-rec', batchNumber: 1 }),
  })).status, 503);
  assert.equal(escalations.filter((e) => e.slotId === 'slot-r22-rec').length, 1);

  // Attempt 2 at T+2m: B recovers with 200 -> completes cleanly WITHOUT duplicate escalation!
  clock = new Date(tRec + 2 * 60_000);
  failUserId = '__none__';
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r22-rec', batchNumber: 1 }),
  })).status, 204);
  assert.equal(escalations.filter((e) => e.slotId === 'slot-r22-rec').length, 1);

  // At T+30m (anchored to Attempt 1, NOT T+32m): escalation is immediately due and launches Batch 2!
  clock = new Date(tRec + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r22-rec', batchNumber: 1 }),
  })).status, 204);
  assert.equal(enqueuedNotify.filter((t) => t.slotId === 'slot-r22-rec' && t.batchNumber === 2).length, 1);

  // --- Sub-case D: Superseded race right before reserveRefillDispatchEscalation blocks stale pre-schedule ---
  clock = new Date('2026-03-08T02:00:00Z');
  const tSup = clock.getTime();
  await store.createSlot(tenantId, 'slot-r22-sup', {
    startAt: new Date('2026-03-08T05:00:00Z'), // 14:00 JST (holiday_afternoon)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r22-sa', {
    targetDate: '2026-03-08', userId: 'u-r22-sa', menuId: 'cut', createdAt: new Date(tSup + 1),
  });
  await store.createWaitlist(tenantId, 'wl-r22-sb', {
    targetDate: '2026-03-08', userId: 'u-r22-sb', menuId: 'cut', createdAt: new Date(tSup + 2),
  });

  const pauseBeforeReserve = Promise.withResolvers();
  const resumeReserve = Promise.withResolvers();
  const origReserve = store.reserveRefillDispatchEscalation.bind(store);
  store.reserveRefillDispatchEscalation = async (t, input) => {
    if (input.slotId === 'slot-r22-sup') {
      pauseBeforeReserve.resolve();
      await resumeReserve.promise;
    }
    return origReserve(t, input);
  };

  failUserId = 'u-r22-sb';
  const supPromise = notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r22-sup', batchNumber: 1 }),
  });
  await pauseBeforeReserve.promise;

  // Concurrent application -> reject -> supersede Batch 1 while Attempt 1 is paused before reserve!
  const triggerNext = createNextRefillBatchTrigger({ getStore: () => store, now, enqueue: async () => {} });
  await store.submitApplication(tenantId, {
    applicationId: 'app-r22-sup', slotId: 'slot-r22-sup', userId: 'u-r22-sa', customerName: '日付A', visitType: 'new', menuId: 'cut',
  });
  const rej = await store.rejectApplication(tenantId, { slotId: 'slot-r22-sup', applicationId: 'app-r22-sup' });
  assert.equal(rej.status, 'rejected');
  await triggerNext({
    tenantId, slotId: 'slot-r22-sup', triggerApplicationId: 'app-r22-sup', targetBatchNumber: rej.nextBatchTargetNumber,
  });

  resumeReserve.resolve();
  assert.equal((await supPromise).status, 204);
  store.reserveRefillDispatchEscalation = origReserve;
  assert.equal(
    escalations.filter((e) => e.slotId === 'slot-r22-sup').length,
    0,
    'Superseded Batch 1 must NEVER pre-schedule a stale escalation',
  );
  assert.equal(
    pushCalls.filter((c) => c.to === 'u-r22-sb').length,
    0,
    'Unattempted recipient B must not be pushed after Batch 1 was superseded mid-loop',
  );
});

test('Round 23: sequential slow batch exceeding 25s lease (limit=4: A=200, B/C/D=9s 500 x3) pre-schedules 30m escalation immediately and escalates to flex E at T=30m', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r23-slow';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r23-slow', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  for (const [idx, uid] of ['u-r23-a', 'u-r23-b', 'u-r23-c', 'u-r23-d'].entries()) {
    await store.createWaitlist(tenantId, `wl-r23-${idx}`, {
      targetDate: '2026-03-07', userId: uid, menuId: 'cut', createdAt: new Date(clock.getTime() + idx + 1),
    });
  }
  await store.upsertWaitlistProfile(tenantId, 'u-r23-e', { customerName: 'ゆる客E', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r23-e', ['holiday_morning'], new Date(clock.getTime() + 10));

  const pushCalls = [];
  const escalations = [];
  const enqueuedNotify = [];
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R23_SLOW: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      pushCalls.push({ to: body.to, retryKey: init.headers['X-Line-Retry-Key'] });
      if (body.to === 'u-r23-b' || body.to === 'u-r23-c' || body.to === 'u-r23-d') {
        // Each slow failing LINE push takes 9s -> 27s total > 25s lease!
        clock = new Date(clock.getTime() + 9_000);
        return new Response('{"message":"internal error"}', { status: 500 });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 4,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation: async (task) => { escalations.push(task); },
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedNotify.push(task); },
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  const t0 = clock.getTime();
  const batch1Id = refillTaskId({ tenantId, slotId: 'slot-r23-slow', batchNumber: 1 });

  // Attempt 1 (takes 27s > 25s lease): A gets immediate 200 (pre-schedules escalation at T=0!), B/C/D fail after 9s each -> 503
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r23-slow', batchNumber: 1 }),
  })).status, 503);
  assert.ok(clock.getTime() >= t0 + 27_000, 'Attempt 1 must exceed the 25s lease');
  assert.equal(escalations.length, 1, '30m escalation must be pre-scheduled immediately after A succeeds');
  assert.equal(escalations[0].scheduleTime.getTime(), t0 + 30 * 60_000);

  // Attempt 2 & Attempt 3 (each takes 27s > 25s lease): all 3 Cloud Tasks retries exhausted with 503
  clock = new Date(clock.getTime() + 5_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r23-slow', batchNumber: 1 }),
  })).status, 503);
  clock = new Date(clock.getTime() + 5_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r23-slow', batchNumber: 1 }),
  })).status, 503);

  assert.equal(escalations.length, 1, 'Retries must NOT enqueue duplicate escalation tasks');
  const d1 = await store.getRefillDispatch(tenantId, batch1Id);
  assert.deepEqual(d1.notifiedUserIds, ['u-r23-a']);
  assert.equal(d1.dispatchedAt, undefined);
  assert.equal(d1.escalationEnqueued, true);
  assert.equal(d1.escalationPending, false);
  assert.equal(d1.escalationScheduleAt?.getTime(), t0 + 30 * 60_000);
  for (const uid of ['u-r23-b', 'u-r23-c', 'u-r23-d']) {
    assert.equal(d1.recipients.find((r) => r.userId === uid)?.pushAttempted, true);
  }

  // At T=30m (slot still open, 0 apps): scheduled escalation fires -> supersedes Batch 1 -> launches Batch 2 for E!
  clock = new Date(t0 + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r23-slow', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(enqueuedNotify, [{ tenantId, slotId: 'slot-r23-slow', batchNumber: 2 }]);

  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r23-e').length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r23-a').length, 1, 'A must never be double-notified');
  assert.equal(pushCalls.filter((c) => c.to === 'u-r23-b').length, 3, 'B must never be re-notified in Batch 2');
  assert.equal(pushCalls.filter((c) => c.to === 'u-r23-c').length, 3, 'C must never be re-notified in Batch 2');
  assert.equal(pushCalls.filter((c) => c.to === 'u-r23-d').length, 3, 'D must never be re-notified in Batch 2');
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r23-e', clock)).lastNotifiedJstDate, '2026-03-07');
});

test('Round 23 leaseId fence: single slow 26s push (200 or 500) reserves escalation when leaseId unchanged, and rejects stale worker after leaseId takeover', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r23-fence';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.upsertWaitlistProfile(tenantId, 'u-r23-fe', { customerName: 'ゆる客FE', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r23-fe', ['holiday_morning', 'holiday_afternoon'], clock);

  const escalations = [];
  const enqueuedNotify = [];
  const pushModeByUser = new Map();
  const seenKeys = new Set();
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R23_FENCE: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const rk = init.headers['X-Line-Retry-Key'];
      const mode = pushModeByUser.get(body.to);
      if (mode === 'slow_200') {
        if (seenKeys.has(rk)) {
          return new Response(null, { status: 409, headers: { 'X-Line-Accepted-Request-Id': 'req-slow-200' } });
        }
        seenKeys.add(rk);
        clock = new Date(clock.getTime() + 26_000); // > 25s lease!
        return new Response('{}', { status: 200 });
      }
      if (mode === 'slow_500') {
        clock = new Date(clock.getTime() + 26_000); // > 25s lease!
        return new Response('{"message":"internal error"}', { status: 500 });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 1,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation: async (task) => { escalations.push(task); },
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedNotify.push(task); },
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  // --- Sub-case 1: Single recipient A takes 26s and returns 200 (no takeover) -> escalation reserved once ---
  await store.createSlot(tenantId, 'slot-r23-200', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r23-s200', {
    targetDate: '2026-03-07', userId: 'u-r23-s200', menuId: 'cut', createdAt: new Date(clock.getTime() + 1),
  });
  pushModeByUser.set('u-r23-s200', 'slow_200');

  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r23-200', batchNumber: 1 }),
  })).status, 204);
  const esc200 = escalations.filter((e) => e.slotId === 'slot-r23-200');
  assert.equal(esc200.length, 1, '26s slow 200 with unchanged leaseId must settle and reserve escalation');
  const d200 = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r23-200', batchNumber: 1 }));
  assert.deepEqual(d200.notifiedUserIds, ['u-r23-s200']);
  assert.ok(d200.dispatchedAt instanceof Date);
  assert.equal(d200.escalationEnqueued, true);
  assert.equal(d200.escalationPending, false);
  assert.ok(d200.escalationScheduleAt instanceof Date);

  // Duplicate delivery returns idempotent 204 without re-pushing or duplicating escalation
  clock = new Date(clock.getTime() + 5_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r23-200', batchNumber: 1 }),
  })).status, 204);
  assert.equal(escalations.filter((e) => e.slotId === 'slot-r23-200').length, 1);

  // --- Sub-case 2: Single recipient A takes 26s and returns 500 (no takeover) -> escalation reserved once & escalates at T=30m ---
  clock = new Date('2026-03-08T00:00:00Z'); // Sun 09:00 JST (fresh date)
  const t500 = clock.getTime();
  await store.createSlot(tenantId, 'slot-r23-500', {
    startAt: new Date('2026-03-08T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r23-s500', {
    targetDate: '2026-03-08', userId: 'u-r23-s500', menuId: 'cut', createdAt: new Date(t500 + 1),
  });
  pushModeByUser.set('u-r23-s500', 'slow_500');

  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r23-500', batchNumber: 1 }),
  })).status, 503);
  const esc500 = escalations.filter((e) => e.slotId === 'slot-r23-500');
  assert.equal(esc500.length, 1, '26s slow 500 with unchanged leaseId must still reserve escalation');
  const d500 = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r23-500', batchNumber: 1 }));
  assert.equal(d500.escalationEnqueued, true);
  assert.equal(d500.dispatchedAt, undefined);

  // At escalationScheduleAt -> escalates cleanly to flex waitlist u-r23-fe
  clock = new Date(esc500[0].scheduleTime.getTime());
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r23-500', batchNumber: 1 }),
  })).status, 204);
  assert.equal(enqueuedNotify.filter((t) => t.slotId === 'slot-r23-500' && t.batchNumber === 2).length, 1);

  // --- Sub-case 3: Expired Worker 1 whose leaseId was taken over by Worker 2 is strictly rejected (stale_lease) ---
  clock = new Date('2026-03-09T00:00:00Z');
  await store.createSlot(tenantId, 'slot-r23-takeover', {
    startAt: new Date('2026-03-09T03:00:00Z'),
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  const takeoverDispId = refillTaskId({ tenantId, slotId: 'slot-r23-takeover', batchNumber: 1 });
  const worker1Lease = await store.acquireRefillDispatch(tenantId, takeoverDispId, {
    slotId: 'slot-r23-takeover',
    batchNumber: 1,
    source: 'date',
    recipients: [{ userId: 'u-r23-tk', menuId: 'cut', menuName: 'カット', source: 'date' }],
  }, { requireOpenWithoutActiveApplications: true });
  assert.equal(typeof worker1Lease, 'object');
  const gateRes = await store.beginRefillPushAttempt(tenantId, {
    dispatchId: takeoverDispId,
    leaseUntil: worker1Lease.leaseUntil,
    leaseId: worker1Lease.leaseId,
    slotId: 'slot-r23-takeover',
    userId: 'u-r23-tk',
    now,
  });
  assert.equal(gateRes.status, 'ready');

  // 26s pass -> Worker 2 acquires the expired lease and rotates leaseId!
  clock = new Date(clock.getTime() + 26_000);
  const worker2Lease = await store.acquireRefillDispatch(tenantId, takeoverDispId, {
    slotId: 'slot-r23-takeover',
    batchNumber: 1,
    source: 'date',
    recipients: [{ userId: 'u-r23-tk', menuId: 'cut', menuName: 'カット', source: 'date' }],
  }, { requireOpenWithoutActiveApplications: true });
  assert.equal(typeof worker2Lease, 'object');
  assert.notEqual(worker2Lease.leaseId, worker1Lease.leaseId);

  // Stale Worker 1 attempts reserveRefillDispatchEscalation with old leaseId -> MUST be rejected with stale_lease!
  const staleReserve = await store.reserveRefillDispatchEscalation(tenantId, {
    dispatchId: takeoverDispId,
    slotId: 'slot-r23-takeover',
    batchNumber: 1,
    leaseUntil: worker1Lease.leaseUntil,
    leaseId: worker1Lease.leaseId,
    escalation: {
      scheduleAt: new Date(clock.getTime() + 30 * 60_000),
      taskId: refillEscalationTaskId({ tenantId, slotId: 'slot-r23-takeover', batchNumber: 1 }),
    },
  });
  assert.deepEqual(staleReserve, { reserved: false, reason: 'stale_lease' });
  const afterStale = await store.getRefillDispatch(tenantId, takeoverDispId);
  assert.equal(afterStale.escalationScheduleAt, undefined);
  assert.equal(afterStale.escalationPending, undefined);
});

test('Round 24: transient UNAVAILABLE on early in-loop escalation retries before 503 (flex A/B/C limit=2, attempts 1-2 429, attempt 3 A=200+UNAVAILABLE & B=9s 500 -> escalates to C at T=30m)', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r24';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r24', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  for (const [uid, name, offset] of [
    ['u-r24-a', 'ゆるA', 1],
    ['u-r24-b', 'ゆるB', 2],
    ['u-r24-c', 'ゆるC', 3],
  ]) {
    await store.upsertWaitlistProfile(tenantId, uid, { customerName: name, visitType: 'new', menuId: 'cut' });
    await store.saveFlexWaitlist(tenantId, uid, ['holiday_morning'], new Date(clock.getTime() + offset));
  }

  let attemptNo = 0;
  let failEscalationOnce = true;
  const escalationAttempts = [];
  const escalations = [];
  const enqueuedNotify = [];
  const pushCalls = [];
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R24: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      pushCalls.push({ to: body.to, retryKey: init.headers['X-Line-Retry-Key'], attemptNo });
      if (attemptNo <= 2 && (body.to === 'u-r24-a' || body.to === 'u-r24-b')) {
        return new Response('{"message":"rate limit"}', { status: 429 });
      }
      if (attemptNo === 3 && body.to === 'u-r24-b') {
        clock = new Date(clock.getTime() + 9_000);
        return new Response('{"message":"internal error"}', { status: 500 });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation: async (task) => {
      escalationAttempts.push({ task, attemptNo });
      if (attemptNo <= 2 || failEscalationOnce) {
        if (attemptNo === 3) failEscalationOnce = false;
        const err = new Error('14 UNAVAILABLE: Cloud Tasks transient outage');
        err.code = 14;
        throw err;
      }
      escalations.push(task);
    },
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedNotify.push(task); },
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  // Attempt 1 & 2: A and B both hit 429 and Cloud Tasks is UNAVAILABLE -> 503, 0 registered escalations
  const tAttempt1 = clock.getTime();
  attemptNo = 1;
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r24', batchNumber: 1 }),
  })).status, 503);
  clock = new Date(clock.getTime() + 5_000);
  attemptNo = 2;
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r24', batchNumber: 1 }),
  })).status, 503);
  assert.equal(escalations.length, 0);

  // Attempt 3 (final Cloud Tasks attempt): A=200 (early Cloud Tasks create fails UNAVAILABLE once), B=9s 500 ->
  // retry inside same attempt succeeds, clearing escalationPending and recording escalationEnqueued=true anchored at A's delivery!
  clock = new Date(clock.getTime() + 5_000);
  const tAttempt3 = clock.getTime();
  attemptNo = 3;
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r24', batchNumber: 1 }),
  })).status, 503);

  assert.equal(
    escalationAttempts.filter((e) => e.attemptNo === 3).length,
    2,
    'Must retry escalation inside Attempt 3 after initial UNAVAILABLE failure',
  );
  assert.equal(escalations.length, 1, 'Exactly 1 escalation task must be registered after recovery');
  assert.equal(escalations[0].scheduleTime.getTime(), tAttempt3 + 30 * 60_000);

  const batch1Id = refillTaskId({ tenantId, slotId: 'slot-r24', batchNumber: 1 });
  const d1 = await store.getRefillDispatch(tenantId, batch1Id);
  assert.deepEqual(d1.notifiedUserIds, ['u-r24-a']);
  assert.equal(d1.dispatchedAt, undefined);
  assert.equal(d1.escalationPending, false);
  assert.equal(d1.escalationEnqueued, true);
  assert.equal(d1.escalationScheduleAt?.getTime(), tAttempt3 + 30 * 60_000);

  // At T+30m from A's actual delivery (open slot, 0 apps): scheduled escalation supersedes Batch 1 and launches Batch 2 for C!
  clock = new Date(tAttempt3 + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r24', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(enqueuedNotify, [{ tenantId, slotId: 'slot-r24', batchNumber: 2 }]);

  // Execute Batch 2 -> notifies C without duplicating A or B, while preserving B's owned_pending claim!
  attemptNo = 4;
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r24-c').length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r24-a' && c.attemptNo >= 3).length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r24-b' && c.attemptNo >= 3).length, 1);
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r24-c', clock)).lastNotifiedJstDate, '2026-03-07');
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r24-b', clock)).lastNotifiedJstDate, undefined);

  // Also verify batch-tail retry specifically when B hits 429 (cleared, no in-loop escalation retry on B) after A=200 + UNAVAILABLE!
  clock = new Date('2026-03-08T00:00:00Z');
  const tTail = clock.getTime();
  await store.createSlot(tenantId, 'slot-r24-tail', {
    startAt: new Date('2026-03-08T05:00:00Z'), // 14:00 JST (holiday_afternoon)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  for (const [uid, name, offset] of [
    ['u-r24-ta', 'ゆるTA', 1],
    ['u-r24-tb', 'ゆるTB', 2],
  ]) {
    await store.upsertWaitlistProfile(tenantId, uid, { customerName: name, visitType: 'new', menuId: 'cut' });
    await store.saveFlexWaitlist(tenantId, uid, ['holiday_afternoon'], new Date(tTail + offset));
  }
  const tailEscalations = [];
  let tailFailOnce = true;
  const tailClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R24: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.to === 'u-r24-tb') {
        return new Response('{"message":"rate limit"}', { status: 429 });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const tailNotifyApp = createRefillNotifyHandler(queue, createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation: async (task) => {
      if (tailFailOnce) {
        tailFailOnce = false;
        throw new Error('14 UNAVAILABLE');
      }
      tailEscalations.push(task);
    },
    push: tailClient.pushMessage,
  }));
  assert.equal((await tailNotifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r24-tail', batchNumber: 1 }),
  })).status, 503);
  assert.equal(tailEscalations.length, 1, 'Batch tail before 503 must retry escalation after early UNAVAILABLE');
  const dTail = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r24-tail', batchNumber: 1 }));
  assert.equal(dTail.escalationPending, false);
  assert.equal(dTail.escalationEnqueued, true);
});

test('Round 25: initial explicit LINE 429 on date-specified recipient clears pushAttempted so T=30m prioritizes B over flex C, while 500->429 keeps B excluded', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r25';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });

  // --- Case 1 (Codex Round 25 exact repro): limit=2, date A & B + flex C; Batch 1: A=200, B=429 x3 -> T=30m notifies B over C ---
  await store.createSlot(tenantId, 'slot-r25-429', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r25-a', {
    targetDate: '2026-03-07', userId: 'u-r25-a', menuId: 'cut', createdAt: new Date(clock.getTime() + 1),
  });
  await store.createWaitlist(tenantId, 'wl-r25-b', {
    targetDate: '2026-03-07', userId: 'u-r25-b', menuId: 'cut', createdAt: new Date(clock.getTime() + 2),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r25-c', { customerName: 'ゆるC', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r25-c', ['holiday_morning'], new Date(clock.getTime() + 3));

  const pushCalls = [];
  const escalations = [];
  const enqueuedNotify = [];
  const statusByUser = new Map([['u-r25-b', [429, 429, 429, 200]]]);
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R25: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const queueStatuses = statusByUser.get(body.to);
      const status = queueStatuses && queueStatuses.length > 0 ? queueStatuses.shift() : 200;
      pushCalls.push({ to: body.to, status, retryKey: init.headers['X-Line-Retry-Key'] });
      return new Response(status === 200 ? '{}' : '{"message":"err"}', { status });
    },
  });
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation: async (task) => { escalations.push(task); },
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedNotify.push(task); },
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  const t0 = clock.getTime();
  for (let i = 0; i < 3; i++) {
    clock = new Date(t0 + i * 10_000);
    assert.equal((await notifyApp.request('/internal/refill-notify', {
      method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r25-429', batchNumber: 1 }),
    })).status, 503);
  }
  const d1 = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r25-429', batchNumber: 1 }));
  assert.deepEqual(d1.notifiedUserIds, ['u-r25-a']);
  assert.equal(d1.recipients.find((r) => r.userId === 'u-r25-b')?.pushAttempted, undefined, 'Initial explicit 429 must clear pushAttempted on date recipient B');
  assert.equal(escalations.filter((e) => e.slotId === 'slot-r25-429').length, 1);

  // At T=30m (B is now deliverable): escalation prioritizes date-specified B ahead of flex C!
  clock = new Date(t0 + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r25-429', batchNumber: 1 }),
  })).status, 204);
  const batch2Task = enqueuedNotify.find((t) => t.slotId === 'slot-r25-429' && t.batchNumber === 2);
  assert.ok(batch2Task);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(batch2Task),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r25-a').length, 1, 'A must NOT be double-sent');
  assert.equal(pushCalls.filter((c) => c.to === 'u-r25-b' && c.status === 200).length, 1, 'B must be prioritized and notified in Batch 2');
  assert.equal(pushCalls.filter((c) => c.to === 'u-r25-c').length, 0, 'Flex C must NOT skip unnotified date recipient B');

  // --- Case 2: Ambiguous 500 -> 429 -> 429 on date recipient B2 MUST preserve pushAttempted=true and escalate to flex C2 ---
  clock = new Date('2026-03-08T00:00:00Z'); // Sun 09:00 JST (fresh date)
  const t2 = clock.getTime();
  await store.createSlot(tenantId, 'slot-r25-500-429', {
    startAt: new Date('2026-03-08T05:00:00Z'), // 14:00 JST (holiday_afternoon)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r25-a2', {
    targetDate: '2026-03-08', userId: 'u-r25-a2', menuId: 'cut', createdAt: new Date(t2 + 1),
  });
  await store.createWaitlist(tenantId, 'wl-r25-b2', {
    targetDate: '2026-03-08', userId: 'u-r25-b2', menuId: 'cut', createdAt: new Date(t2 + 2),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r25-c2', { customerName: 'ゆるC2', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r25-c2', ['holiday_afternoon'], new Date(t2 + 3));
  statusByUser.set('u-r25-b2', [500, 429, 429, 200]);

  for (let i = 0; i < 3; i++) {
    clock = new Date(t2 + i * 10_000);
    assert.equal((await notifyApp.request('/internal/refill-notify', {
      method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r25-500-429', batchNumber: 1 }),
    })).status, 503);
  }
  const d2 = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r25-500-429', batchNumber: 1 }));
  assert.equal(d2.recipients.find((r) => r.userId === 'u-r25-b2')?.pushAttempted, true, '429 after prior ambiguous 500 must preserve pushAttempted=true');

  clock = new Date(t2 + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r25-500-429', batchNumber: 1 }),
  })).status, 204);
  const batch2Task2 = enqueuedNotify.find((t) => t.slotId === 'slot-r25-500-429' && t.batchNumber === 2);
  assert.ok(batch2Task2);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(batch2Task2),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r25-b2' && c.status === 200).length, 0, 'Ambiguous 500->429 B2 must remain excluded to avoid duplicate send');
  assert.equal(pushCalls.filter((c) => c.to === 'u-r25-c2' && c.status === 200).length, 1, 'Flex C2 must be notified when B2 has ambiguous 500 history');

  // --- Case 3: Date-only B3 (without A=200) getting 429 x3 keeps pushAttempted cleared so next batch prioritizes B3 over flex C3 ---
  clock = new Date('2026-03-09T00:00:00Z'); // Mon 09:00 JST (weekday_morning)
  const t3 = clock.getTime();
  await store.createSlot(tenantId, 'slot-r25-b-only', {
    startAt: new Date('2026-03-09T02:30:00Z'), // 11:30 JST (weekday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r25-b3', {
    targetDate: '2026-03-09', userId: 'u-r25-b3', menuId: 'cut', createdAt: new Date(t3 + 1),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r25-c3', { customerName: 'ゆるC3', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r25-c3', ['weekday_morning'], new Date(t3 + 2));
  statusByUser.set('u-r25-b3', [429, 429, 429, 200]);

  for (let i = 0; i < 3; i++) {
    clock = new Date(t3 + i * 10_000);
    assert.equal((await notifyApp.request('/internal/refill-notify', {
      method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r25-b-only', batchNumber: 1 }),
    })).status, 503);
  }
  const d3 = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r25-b-only', batchNumber: 1 }));
  assert.equal(d3.recipients.find((r) => r.userId === 'u-r25-b3')?.pushAttempted, undefined);
  assert.equal(d3.escalationEnqueued, true);
  assert.equal(escalations.filter((e) => e.slotId === 'slot-r25-b-only').length, 1);

  clock = new Date(t3 + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r25-b-only', batchNumber: 1 }),
  })).status, 204);
  const batch2Task3 = enqueuedNotify.find((t) => t.slotId === 'slot-r25-b-only' && t.batchNumber === 2);
  assert.ok(batch2Task3);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(batch2Task3),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r25-b3' && c.status === 200).length, 1, 'B3 (without A) must be prioritized over flex C3 via /internal/refill-escalate');
  assert.equal(pushCalls.filter((c) => c.to === 'u-r25-c3').length, 0);
});

test('Round 26 #1: date-only B=429x3 schedules 30m escalation once and /internal/refill-escalate at T=30m notifies B ahead of flex C', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r26-1';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r26-1', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r26-b', {
    targetDate: '2026-03-07', userId: 'u-r26-b', menuId: 'cut', createdAt: new Date(clock.getTime() + 1),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r26-c', { customerName: 'ゆるC', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r26-c', ['holiday_morning'], new Date(clock.getTime() + 2));

  const pushCalls = [];
  const escalations = [];
  const enqueuedNotify = [];
  const bStatuses = [429, 429, 429, 200];
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R26_1: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const status = body.to === 'u-r26-b' ? (bStatuses.shift() ?? 200) : 200;
      pushCalls.push({ to: body.to, status });
      return new Response(status === 200 ? '{}' : '{"message":"rate limit"}', { status });
    },
  });
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation: async (task) => { escalations.push(task); },
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedNotify.push(task); },
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  const t0 = clock.getTime();
  for (let attempt = 0; attempt < 3; attempt++) {
    clock = new Date(t0 + attempt * 10_000);
    assert.equal((await notifyApp.request('/internal/refill-notify', {
      method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r26-1', batchNumber: 1 }),
    })).status, 503);
  }
  assert.equal(escalations.length, 1, 'B=429x3 must register exactly 1 30m escalation task');
  assert.equal(escalations[0].scheduleTime.getTime(), t0 + 30 * 60_000);

  const d1 = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r26-1', batchNumber: 1 }));
  assert.deepEqual(d1.notifiedUserIds, []);
  assert.equal(d1.recipients.find((r) => r.userId === 'u-r26-b')?.pushAttempted, undefined);
  assert.equal(d1.dispatchedAt, undefined);
  assert.equal(d1.escalationEnqueued, true);

  // At T=30m: actual /internal/refill-escalate must NOT return dispatch_not_found; it supersedes Batch 1 and launches Batch 2 for B!
  clock = new Date(t0 + 30 * 60_000);
  const escResult = await escalate({ tenantId, slotId: 'slot-r26-1', batchNumber: 1 });
  assert.deepEqual(escResult, { status: 'enqueued', batchNumber: 2 });
  assert.deepEqual(enqueuedNotify, [{ tenantId, slotId: 'slot-r26-1', batchNumber: 2 }]);

  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r26-b' && c.status === 200).length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r26-c').length, 0);
});

test('Round 26 #2: slow 27s batch (limit=3, A=200/D=200/B=429 each 9s) clears B pushAttempted at T=27s via leaseId fence so T=30m notifies B over C, while rotated leaseId rejects stale worker', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r26-2';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r26-2', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  for (const [idx, uid] of ['u-r26-a', 'u-r26-d', 'u-r26-b'].entries()) {
    await store.createWaitlist(tenantId, `wl-r26-2-${idx}`, {
      targetDate: '2026-03-07', userId: uid, menuId: 'cut', createdAt: new Date(clock.getTime() + idx + 1),
    });
  }
  await store.upsertWaitlistProfile(tenantId, 'u-r26-c2', { customerName: 'ゆるC2', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r26-c2', ['holiday_morning'], new Date(clock.getTime() + 10));

  const pushCalls = [];
  const escalations = [];
  const enqueuedNotify = [];
  let attemptNo = 0;
  const bStatuses = [429, 429, 429, 200];
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R26_2: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (attemptNo === 1) {
        // Attempt 1: each of A, D, B takes 9s -> B finishes at T=27s > 25s lease!
        clock = new Date(clock.getTime() + 9_000);
      }
      const status = body.to === 'u-r26-b' ? (bStatuses.shift() ?? 200) : 200;
      pushCalls.push({ to: body.to, status, attemptNo });
      return new Response(status === 200 ? '{}' : '{"message":"rate limit"}', { status });
    },
  });
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 3,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation: async (task) => { escalations.push(task); },
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    now,
    escalationDelayMinutes: 30,
    enqueue: async (task) => { enqueuedNotify.push(task); },
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  const t0 = clock.getTime();
  // Attempt 1: A=200 (9s), D=200 (18s), B=429 (27s > 25s lease!) -> clearRefillPushAttemptOnRateLimit MUST succeed via leaseId!
  attemptNo = 1;
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r26-2', batchNumber: 1 }),
  })).status, 503);
  assert.ok(clock.getTime() >= t0 + 27_000);
  const disp1Id = refillTaskId({ tenantId, slotId: 'slot-r26-2', batchNumber: 1 });
  const dAfter1 = await store.getRefillDispatch(tenantId, disp1Id);
  assert.deepEqual(dAfter1.notifiedUserIds, ['u-r26-a', 'u-r26-d']);
  assert.equal(dAfter1.recipients.find((r) => r.userId === 'u-r26-b')?.pushAttempted, undefined, 'B pushAttempted must be cleared at T=27s when leaseId still matches');

  // Attempts 2 & 3: B gets 429 twice more -> pushAttempted remains cleared
  clock = new Date(clock.getTime() + 5_000);
  attemptNo = 2;
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r26-2', batchNumber: 1 }),
  })).status, 503);
  clock = new Date(clock.getTime() + 5_000);
  attemptNo = 3;
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r26-2', batchNumber: 1 }),
  })).status, 503);
  const dAfter3 = await store.getRefillDispatch(tenantId, disp1Id);
  assert.equal(dAfter3.recipients.find((r) => r.userId === 'u-r26-b')?.pushAttempted, undefined);
  assert.equal(escalations.length, 1);

  // At T=30m (anchored to A=200 at T=9s -> T0+9s+30m): escalation prioritizes B over flex C2!
  clock = new Date(escalations[0].scheduleTime.getTime());
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r26-2', batchNumber: 1 }),
  })).status, 204);
  assert.deepEqual(enqueuedNotify, [{ tenantId, slotId: 'slot-r26-2', batchNumber: 2 }]);
  attemptNo = 4;
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r26-b' && c.status === 200).length, 1, 'B must be notified ahead of flex C2');
  assert.equal(pushCalls.filter((c) => c.to === 'u-r26-c2').length, 0);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r26-a').length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r26-d').length, 1);

  // Verify stale worker after leaseId takeover is strictly rejected by clearRefillPushAttemptOnRateLimit & recordRefillPushSucceeded!
  clock = new Date('2026-03-08T00:00:00Z');
  await store.createSlot(tenantId, 'slot-r26-stale', {
    startAt: new Date('2026-03-08T03:00:00Z'),
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  const staleDispId = refillTaskId({ tenantId, slotId: 'slot-r26-stale', batchNumber: 1 });
  const w1 = await store.acquireRefillDispatch(tenantId, staleDispId, {
    slotId: 'slot-r26-stale',
    batchNumber: 1,
    source: 'date',
    recipients: [{ userId: 'u-r26-st', menuId: 'cut', menuName: 'カット', source: 'date' }],
  }, { requireOpenWithoutActiveApplications: true });
  await store.beginRefillPushAttempt(tenantId, {
    dispatchId: staleDispId, leaseUntil: w1.leaseUntil, leaseId: w1.leaseId, slotId: 'slot-r26-stale', userId: 'u-r26-st', now,
  });
  // Worker 2 takes over after 26s -> leaseId rotates!
  clock = new Date(clock.getTime() + 26_000);
  const w2 = await store.acquireRefillDispatch(tenantId, staleDispId, {
    slotId: 'slot-r26-stale',
    batchNumber: 1,
    source: 'date',
    recipients: [{ userId: 'u-r26-st', menuId: 'cut', menuName: 'カット', source: 'date' }],
  }, { requireOpenWithoutActiveApplications: true });
  assert.notEqual(w2.leaseId, w1.leaseId);
  await assert.rejects(
    store.clearRefillPushAttemptOnRateLimit(tenantId, {
      dispatchId: staleDispId, leaseUntil: w1.leaseUntil, leaseId: w1.leaseId, userId: 'u-r26-st', now: clock,
    }),
    /Refill dispatch lease expired/,
  );
  await assert.rejects(
    store.recordRefillPushSucceeded(tenantId, {
      dispatchId: staleDispId, leaseUntil: w1.leaseUntil, leaseId: w1.leaseId, userId: 'u-r26-st', now: clock,
    }),
    /Refill dispatch lease expired/,
  );
  assert.equal(
    (await store.getRefillDispatch(tenantId, staleDispId)).recipients.find((r) => r.userId === 'u-r26-st')?.pushAttempted,
    true,
  );
});

test('Round 27: 429->429->200 recovery at T+30s reschedules escalation to T+30m30s, suppresses T+30m00s with 204, and escalates to flex C at T+30m30s', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r27';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r27', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r27-b', {
    targetDate: '2026-03-07', userId: 'u-r27-b', menuId: 'cut', createdAt: new Date(clock.getTime() + 1),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r27-c', { customerName: 'ゆるC', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r27-c', ['holiday_morning'], new Date(clock.getTime() + 2));

  const pushCalls = [];
  const escalations = [];
  const enqueuedNotify = [];
  const bStatuses = [429, 429, 200];
  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R27: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const status = body.to === 'u-r27-b' ? (bStatuses.shift() ?? 200) : 200;
      pushCalls.push({ to: body.to, status });
      return new Response(status === 200 ? '{}' : '{"message":"rate limit"}', { status });
    },
  });
  const enqueueEscalation = async (task) => { escalations.push(task); };
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation,
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    enqueue: async (task) => { enqueuedNotify.push(task); },
    enqueueEscalation,
    escalationDelayMinutes: 30,
    now,
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  const t0 = clock.getTime();
  // T+0s: B gets 429 -> fallback 30m escalation enqueued for T+30m00s
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r27', batchNumber: 1 }),
  })).status, 503);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].scheduleTime.getTime(), t0 + 30 * 60_000);
  assert.equal(escalations[0].scheduleAtMs, undefined);

  // T+10s: B gets 429 again -> no duplicate fallback escalation
  clock = new Date(t0 + 10_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r27', batchNumber: 1 }),
  })).status, 503);
  assert.equal(escalations.length, 1);

  // T+30s: B recovers with 200! Must reschedule escalation to T+30m30s with deterministic scheduleAtMs task ID!
  clock = new Date(t0 + 30_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r27', batchNumber: 1 }),
  })).status, 204);
  assert.equal(escalations.length, 2, 'Recovery at T+30s must enqueue rescheduled escalation task for T+30m30s');
  const rescheduledTask = escalations[1];
  assert.equal(rescheduledTask.scheduleTime.getTime(), t0 + 30 * 60_000 + 30_000);
  assert.equal(rescheduledTask.scheduleAtMs, t0 + 30 * 60_000 + 30_000);
  assert.notEqual(
    refillEscalationTaskId(escalations[0]),
    refillEscalationTaskId(rescheduledTask),
    'Rescheduled task must use distinct deterministic task ID including scheduleAtMs',
  );

  const d1 = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r27', batchNumber: 1 }));
  assert.equal(d1.firstNotifiedAt?.getTime(), t0 + 30_000);
  assert.equal(d1.escalationScheduleAt?.getTime(), t0 + 30 * 60_000 + 30_000);
  assert.equal(d1.escalationScheduleAtMs, t0 + 30 * 60_000 + 30_000);
  assert.equal(d1.escalationEnqueued, true);
  assert.equal(d1.escalationPending, false);

  // T+30m00s (only 29m30s after B was actually notified): old escalation task MUST NOT advance to C and returns 204!
  clock = new Date(t0 + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r27', batchNumber: 1 }),
  })).status, 204);
  assert.equal(enqueuedNotify.length, 0, 'Must NOT escalate to C at T+30m00s (29m30s after B delivery)');

  // T+30m29.999s: rescheduled task arriving 1ms early still returns 503 not_due
  clock = new Date(t0 + 30 * 60_000 + 30_000 - 1);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders(rescheduledTask),
  })).status, 503);
  assert.equal(enqueuedNotify.length, 0);

  // T+30m30s (full 30m after B was notified): rescheduled task escalates cleanly to Batch 2 -> notifies flex C (no duplicate B)!
  clock = new Date(t0 + 30 * 60_000 + 30_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders(rescheduledTask),
  })).status, 204);
  assert.deepEqual(enqueuedNotify, [{ tenantId, slotId: 'slot-r27', batchNumber: 2 }]);

  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r27-c' && c.status === 200).length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r27-b' && c.status === 200).length, 1, 'B must NOT be double-notified');
  assert.equal((await store.getFlexWaitlist(tenantId, 'u-r27-c', clock)).lastNotifiedJstDate, '2026-03-07');

  // Verify X-Refill-Escalation-At rejects malformed header with 400
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST',
    headers: {
      ...escalateHeaders(rescheduledTask),
      'X-Refill-Escalation-At': '-1',
    },
  })).status, 400);
});

test('Round 28 #1: B=429(T+0s)->429(T+10s)->200+recordRefillPushSucceeded UNAVAILABLE(T+30s) anchors escalation on pushAttemptedAtMs=T+30s, reschedules T+30m30s with 204 at T+30m00s, and notifies C at T+30m30s', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r28-1';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r28-1', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r28-b', {
    targetDate: '2026-03-07', userId: 'u-r28-b', menuId: 'cut', createdAt: new Date(clock.getTime() + 1),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r28-c', { customerName: 'ゆるC', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r28-c', ['holiday_morning'], new Date(clock.getTime() + 2));

  const pushCalls = [];
  const escalations = [];
  const enqueuedNotify = [];
  const bStatuses = [429, 429, 200];
  let failRecordSuccess = false;
  let failAttempt3Reschedule = false;
  const origRecordSuccess = store.recordRefillPushSucceeded.bind(store);
  store.recordRefillPushSucceeded = async (t, input) => {
    if (failRecordSuccess && input.userId === 'u-r28-b') {
      const err = new Error('14 UNAVAILABLE: Firestore transient failure');
      err.code = 14;
      throw err;
    }
    return origRecordSuccess(t, input);
  };
  const origUpdateDispatch = store.updateRefillDispatch.bind(store);
  store.updateRefillDispatch = async (t, dId, lu, update) => {
    if (failRecordSuccess && 'userId' in update && update.userId === 'u-r28-b') {
      const err = new Error('14 UNAVAILABLE: Firestore transient failure');
      err.code = 14;
      throw err;
    }
    return origUpdateDispatch(t, dId, lu, update);
  };

  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R28_1: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const status = body.to === 'u-r28-b' ? (bStatuses.shift() ?? 200) : 200;
      pushCalls.push({ to: body.to, status });
      return new Response(status === 200 ? '{}' : '{"message":"rate limit"}', { status });
    },
  });
  const enqueueEscalation = async (task) => {
    if (failAttempt3Reschedule && task.scheduleAtMs !== undefined) {
      throw new Error('14 UNAVAILABLE: transient reschedule error on Attempt 3');
    }
    escalations.push(task);
  };
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation,
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    enqueue: async (task) => { enqueuedNotify.push(task); },
    enqueueEscalation,
    escalationDelayMinutes: 30,
    now,
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  const t0 = clock.getTime();
  // T+0s & T+10s: B gets 429 -> fallback escalation scheduled for T+30m00s, pushAttemptedAtMs cleared
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r28-1', batchNumber: 1 }),
  })).status, 503);
  clock = new Date(t0 + 10_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r28-1', batchNumber: 1 }),
  })).status, 503);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].scheduleTime.getTime(), t0 + 30 * 60_000);

  // T+30s (final Attempt 3): beginRefillPushAttempt records pushAttemptedAtMs=T+30s -> LINE returns 200 ->
  // recordRefillPushSucceeded fails with UNAVAILABLE (and even Attempt 3's reschedule fails transiently) -> 503!
  clock = new Date(t0 + 30_000);
  failRecordSuccess = true;
  failAttempt3Reschedule = true;
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r28-1', batchNumber: 1 }),
  })).status, 503);
  failRecordSuccess = false;
  failAttempt3Reschedule = false;

  const dispId = refillTaskId({ tenantId, slotId: 'slot-r28-1', batchNumber: 1 });
  const d1 = await store.getRefillDispatch(tenantId, dispId);
  assert.deepEqual(d1.notifiedUserIds, []);
  assert.equal(d1.firstNotifiedAt, undefined);
  assert.equal(d1.recipients.find((r) => r.userId === 'u-r28-b')?.pushAttempted, true);
  assert.equal(d1.recipients.find((r) => r.userId === 'u-r28-b')?.pushAttemptedAtMs, t0 + 30_000);

  // T+30m00s: old escalation task fires -> MUST NOT notify C (only 29m30s after B's T+30s pushAttemptedAtMs!),
  // reschedules T+30m30s task, and returns 204!
  clock = new Date(t0 + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r28-1', batchNumber: 1 }),
  })).status, 204);
  assert.equal(enqueuedNotify.length, 0, 'Must NOT advance to C at T+30m00s when B pushAttemptedAtMs is T+30s');
  assert.equal(escalations.length, 2, 'Old task at T+30m00s must enqueue rescheduled T+30m30s task');
  const rescheduled = escalations[1];
  assert.equal(rescheduled.scheduleTime.getTime(), t0 + 30 * 60_000 + 30_000);
  assert.equal(rescheduled.scheduleAtMs, t0 + 30 * 60_000 + 30_000);

  // T+30m30s: rescheduled task fires -> launches Batch 2 -> notifies flex C without double-sending B!
  clock = new Date(t0 + 30 * 60_000 + 30_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders(rescheduled),
  })).status, 204);
  assert.deepEqual(enqueuedNotify, [{ tenantId, slotId: 'slot-r28-1', batchNumber: 2 }]);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r28-c' && c.status === 200).length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r28-b' && c.status === 200).length, 1);
});

test('Round 28 #2: sole rescheduled task (T+30m30s) with uncommitted Firestore escalationEnqueued arriving 1ms early returns 503 not_due (never self-ALREADY_EXISTS 204) and succeeds 1ms later', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r28-2';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r28-2', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r28-2b', {
    targetDate: '2026-03-07', userId: 'u-r28-2b', menuId: 'cut', createdAt: new Date(clock.getTime() + 1),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r28-2c', { customerName: 'ゆるC', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r28-2c', ['holiday_morning'], new Date(clock.getTime() + 2));

  const pushCalls = [];
  const createdTaskIds = new Set();
  const enqueueEscalationCalls = [];
  const enqueuedNotify = [];
  const bStatuses = [429, 200];
  let failOldTaskCreate = true;
  let failMarkEnqueuedAfterCreate = false;

  const origUpdateDispatch = store.updateRefillDispatch.bind(store);
  store.updateRefillDispatch = async (t, dId, lu, update) => {
    if (failMarkEnqueuedAfterCreate && 'escalationEnqueued' in update) {
      failMarkEnqueuedAfterCreate = false;
      throw new Error('14 UNAVAILABLE: Firestore write failed after Cloud Tasks create');
    }
    return origUpdateDispatch(t, dId, lu, update);
  };

  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R28_2: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const status = body.to === 'u-r28-2b' ? (bStatuses.shift() ?? 200) : 200;
      pushCalls.push({ to: body.to, status });
      return new Response(status === 200 ? '{}' : '{"message":"rate limit"}', { status });
    },
  });
  // Emulate real Cloud Tasks idempotent ALREADY_EXISTS on identical taskId!
  const enqueueEscalation = async (task) => {
    enqueueEscalationCalls.push(task);
    if (failOldTaskCreate && task.scheduleAtMs === undefined) {
      throw new Error('14 UNAVAILABLE: old fallback task create failed');
    }
    const id = refillEscalationTaskId(task);
    if (createdTaskIds.has(id)) {
      return; // Cloud Tasks ALREADY_EXISTS treated as success
    }
    createdTaskIds.add(id);
  };
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation,
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    enqueue: async (task) => { enqueuedNotify.push(task); },
    enqueueEscalation,
    escalationDelayMinutes: 30,
    now,
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  const t0 = clock.getTime();
  // T+0s: B=429 and old fallback task creation fails -> 0 tasks created in Cloud Tasks!
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r28-2', batchNumber: 1 }),
  })).status, 503);
  assert.equal(createdTaskIds.size, 0);

  // T+30s: B=200 -> sole rescheduled task (T+30m30s) is created in Cloud Tasks, then Firestore escalationEnqueued write fails!
  clock = new Date(t0 + 30_000);
  failOldTaskCreate = false;
  failMarkEnqueuedAfterCreate = true;
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r28-2', batchNumber: 1 }),
  })).status, 503);
  assert.equal(createdTaskIds.size, 1, 'Exactly 1 sole rescheduled task exists in Cloud Tasks');

  const soleTask = enqueueEscalationCalls.find((t) => t.scheduleAtMs !== undefined);
  assert.ok(soleTask);
  assert.equal(soleTask.scheduleAtMs, t0 + 30 * 60_000 + 30_000);
  const dispBefore = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r28-2', batchNumber: 1 }));
  assert.equal(dispBefore.escalationPending, true);
  assert.notEqual(dispBefore.escalationEnqueued, true);

  // T+30m30s - 1ms: the SOLE rescheduled task arrives 1ms early!
  // MUST return 503 (not_due), MUST NOT call enqueueEscalation on itself (which would swallow ALREADY_EXISTS and return 204)!
  const callsBeforeEarly = enqueueEscalationCalls.length;
  clock = new Date(t0 + 30 * 60_000 + 30_000 - 1);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders(soleTask),
  })).status, 503, 'Sole rescheduled task arriving 1ms early MUST return 503 not_due so Cloud Tasks keeps retrying it');
  assert.equal(enqueueEscalationCalls.length, callsBeforeEarly, 'Must NOT self-reschedule into ALREADY_EXISTS');
  assert.equal(enqueuedNotify.length, 0);

  // 1ms later (T+30m30s): Cloud Tasks retries that surviving task -> returns 204 and launches Batch 2 for C!
  clock = new Date(t0 + 30 * 60_000 + 30_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders(soleTask),
  })).status, 204);
  assert.deepEqual(enqueuedNotify, [{ tenantId, slotId: 'slot-r28-2', batchNumber: 2 }]);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r28-2c' && c.status === 200).length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r28-2b' && c.status === 200).length, 1);
});

test('Round 29: B=500(T+0s)->429(T+10s)->200+recordRefillPushSucceeded UNAVAILABLE(T+30s) updates pushAttemptedAtMs to T+30s, reschedules T+30m30s with 204 at T+30m00s, and notifies C at T+30m30s', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r29';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId, 'slot-r29', {
    startAt: new Date('2026-03-07T02:30:00Z'), // 11:30 JST (holiday_morning)
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r29-b', {
    targetDate: '2026-03-07', userId: 'u-r29-b', menuId: 'cut', createdAt: new Date(clock.getTime() + 1),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r29-c', { customerName: 'ゆるC', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r29-c', ['holiday_morning'], new Date(clock.getTime() + 2));

  const pushCalls = [];
  const escalations = [];
  const enqueuedNotify = [];
  const bStatuses = [500, 429, 200];
  let failRecordSuccess = false;
  let failAttempt3Reschedule = false;

  const origRecordSuccess = store.recordRefillPushSucceeded.bind(store);
  store.recordRefillPushSucceeded = async (t, input) => {
    if (failRecordSuccess && input.userId === 'u-r29-b') {
      const err = new Error('14 UNAVAILABLE: Firestore transient failure');
      err.code = 14;
      throw err;
    }
    return origRecordSuccess(t, input);
  };
  const origUpdateDispatch = store.updateRefillDispatch.bind(store);
  store.updateRefillDispatch = async (t, dId, lu, update) => {
    if (failRecordSuccess && 'userId' in update && update.userId === 'u-r29-b') {
      const err = new Error('14 UNAVAILABLE: Firestore transient failure');
      err.code = 14;
      throw err;
    }
    return origUpdateDispatch(t, dId, lu, update);
  };

  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R29: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const status = body.to === 'u-r29-b' ? (bStatuses.shift() ?? 200) : 200;
      pushCalls.push({ to: body.to, status });
      return new Response(status === 200 ? '{}' : '{"message":"err"}', { status });
    },
  });
  const enqueueEscalation = async (task) => {
    if (failAttempt3Reschedule && task.scheduleAtMs !== undefined) {
      throw new Error('14 UNAVAILABLE: transient reschedule failure on Attempt 3');
    }
    escalations.push(task);
  };
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation,
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    enqueue: async (task) => { enqueuedNotify.push(task); },
    enqueueEscalation,
    escalationDelayMinutes: 30,
    now,
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  const t0 = clock.getTime();
  // T+0s: B gets 500 -> pushAttempted=true, pushAttemptedAtMs=T+0s, initial escalation scheduled for T+30m00s
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r29', batchNumber: 1 }),
  })).status, 503);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].scheduleTime.getTime(), t0 + 30 * 60_000);

  // T+10s: B gets 429 (after prior 500 -> pushAttempted stays true, pushAttemptedAtMs advances to T+10s)
  clock = new Date(t0 + 10_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r29', batchNumber: 1 }),
  })).status, 503);

  // T+30s: B gets 200 (first accepted delivery) with recordRefillPushSucceeded failing UNAVAILABLE ->
  // pushAttemptedAtMs MUST be updated to T+30s (NOT left at T+0s)!
  clock = new Date(t0 + 30_000);
  failRecordSuccess = true;
  failAttempt3Reschedule = true;
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r29', batchNumber: 1 }),
  })).status, 503);
  failRecordSuccess = false;
  failAttempt3Reschedule = false;

  const d1 = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r29', batchNumber: 1 }));
  assert.deepEqual(d1.notifiedUserIds, []);
  assert.equal(d1.firstNotifiedAt, undefined);
  assert.equal(d1.recipients.find((r) => r.userId === 'u-r29-b')?.pushAttempted, true);
  assert.equal(d1.recipients.find((r) => r.userId === 'u-r29-b')?.pushAttemptedAtMs, t0 + 30_000);

  // T+30m00s: old escalation task MUST NOT advance to C -> reschedules T+30m30s and returns 204!
  clock = new Date(t0 + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId, slotId: 'slot-r29', batchNumber: 1 }),
  })).status, 204);
  assert.equal(enqueuedNotify.length, 0, 'Must NOT notify C at T+30m00s (only 29m30s after T+30s attempt)');
  const rescheduled = escalations.find((e) => e.scheduleAtMs === t0 + 30 * 60_000 + 30_000);
  assert.ok(rescheduled, 'Must reschedule escalation for T+30m30s');

  // T+30m30s: rescheduled task fires -> launches Batch 2 and notifies flex C without double-sending B!
  clock = new Date(t0 + 30 * 60_000 + 30_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders(rescheduled),
  })).status, 204);
  assert.deepEqual(enqueuedNotify, [{ tenantId, slotId: 'slot-r29', batchNumber: 2 }]);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r29-c' && c.status === 200).length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r29-b' && c.status === 200).length, 1);
});

test('Round 30: B=200(T+0s)->409(T+10s)->409(T+30s) with recordRefillPushSucceeded UNAVAILABLE preserves T+0s anchor so T+30m00s escalates before T+30m10s cutoff and notifies C', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const t0 = clock.getTime();
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r30';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  // Cutoff (startAt - 60m) is T+30m10s -> startAt = T+90m10s = 2026-03-07T01:30:10Z (10:30:10 JST, holiday_morning).
  await store.createSlot(tenantId, 'slot-r30', {
    startAt: new Date(t0 + 90 * 60_000 + 10_000),
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r30-b', {
    targetDate: '2026-03-07', userId: 'u-r30-b', menuId: 'cut', createdAt: new Date(t0 + 1),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r30-c', { customerName: 'ゆるC', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r30-c', ['holiday_morning'], new Date(t0 + 2));

  const pushCalls = [];
  const escalations = [];
  const enqueuedNotify = [];
  const bStatuses = [200, 409, 409];
  let failRecordSuccess = true;

  const origRecordSuccess = store.recordRefillPushSucceeded.bind(store);
  store.recordRefillPushSucceeded = async (t, input) => {
    if (failRecordSuccess && input.userId === 'u-r30-b') {
      const err = new Error('14 UNAVAILABLE: Firestore transient failure');
      err.code = 14;
      throw err;
    }
    return origRecordSuccess(t, input);
  };
  const origUpdateDispatch = store.updateRefillDispatch.bind(store);
  store.updateRefillDispatch = async (t, dId, lu, update) => {
    if (failRecordSuccess && 'userId' in update && update.userId === 'u-r30-b') {
      const err = new Error('14 UNAVAILABLE: Firestore transient failure');
      err.code = 14;
      throw err;
    }
    return origUpdateDispatch(t, dId, lu, update);
  };

  const lineClient = createLineMessagingClient({
    env: { LINE_TENANT_ACCESS_TOKEN_SALON_R30: 'test-token' },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const status = body.to === 'u-r30-b' ? (bStatuses.shift() ?? 409) : 200;
      pushCalls.push({ to: body.to, status, atMs: clock.getTime() });
      if (status === 409) {
        return new Response('{"message":"conflict"}', {
          status: 409,
          headers: { 'X-Line-Accepted-Request-Id': 'req-r30-accepted-t0' },
        });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const enqueueEscalation = async (task) => {
    escalations.push(task);
  };
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation,
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    enqueue: async (task) => { enqueuedNotify.push(task); },
    enqueueEscalation,
    escalationDelayMinutes: 30,
    now,
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  // Attempt 1 (T+0s): B gets fresh 200, recordRefillPushSucceeded throws UNAVAILABLE -> 503, escalation scheduled for T+30m00s.
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r30', batchNumber: 1 }),
  })).status, 503);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].scheduleTime.getTime(), t0 + 30 * 60_000);

  // Attempt 2 (T+10s): B gets 409 (already_accepted), recordRefillPushSucceeded throws UNAVAILABLE -> 503, anchor MUST stay T+0s.
  clock = new Date(t0 + 10_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r30', batchNumber: 1 }),
  })).status, 503);

  // Attempt 3 (T+30s): B gets 409 (already_accepted), recordRefillPushSucceeded throws UNAVAILABLE -> 503, anchor MUST stay T+0s.
  clock = new Date(t0 + 30_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r30', batchNumber: 1 }),
  })).status, 503);
  failRecordSuccess = false;

  const d1 = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r30', batchNumber: 1 }));
  assert.deepEqual(d1.notifiedUserIds, []);
  assert.equal(d1.firstNotifiedAt, undefined);
  assert.equal(d1.recipients.find((r) => r.userId === 'u-r30-b')?.pushAttempted, true);
  assert.equal(
    d1.recipients.find((r) => r.userId === 'u-r30-b')?.pushAttemptedAtMs,
    t0,
    '409 duplicate acceptance retries must NEVER shift anchor from T+0s to T+30s',
  );
  assert.equal(escalations.length, 1, '409 duplicate acceptance retries must NOT reschedule escalation past T+30m00s');
  assert.equal(d1.escalationScheduleAt?.getTime(), t0 + 30 * 60_000);

  // T+30m00s (10s before cutoff T+30m10s): escalation MUST NOT be suppressed -> launches Batch 2 and notifies flex C!
  clock = new Date(t0 + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders(escalations[0]),
  })).status, 204);
  assert.deepEqual(enqueuedNotify, [{ tenantId, slotId: 'slot-r30', batchNumber: 2 }]);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r30-c' && c.status === 200).length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r30-b' && c.status === 200).length, 1);
});

test('Round 31: multi-recipient B=200+UNAVAILABLE(T+0s), D=200(T+20s), B=409(T+30s) keeps T+0s anchor/schedule (never shifts to T+30m20s) and escalates at T+30m00s before T+30m10s cutoff', async () => {
  let clock = new Date('2026-03-07T00:00:00Z'); // Sat 09:00 JST
  const t0 = clock.getTime();
  const now = () => clock;
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-r31';

  await store.createMenu(tenantId, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  // Cutoff (startAt - 60m) = T+30m10s -> startAt = T+90m10s = 2026-03-07T01:30:10Z (10:30:10 JST, holiday_morning).
  await store.createSlot(tenantId, 'slot-r31', {
    startAt: new Date(t0 + 90 * 60_000 + 10_000),
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId, 'wl-r31-b', {
    targetDate: '2026-03-07', userId: 'u-r31-b', menuId: 'cut', createdAt: new Date(t0 + 1),
  });
  await store.createWaitlist(tenantId, 'wl-r31-d', {
    targetDate: '2026-03-07', userId: 'u-r31-d', menuId: 'cut', createdAt: new Date(t0 + 2),
  });
  await store.upsertWaitlistProfile(tenantId, 'u-r31-c', { customerName: 'ゆるC', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId, 'u-r31-c', ['holiday_morning'], new Date(t0 + 3));

  const pushCalls = [];
  const escalations = [];
  const enqueuedNotify = [];
  let failBRecordOnce = true;
  const bStatuses = [200, 409];

  const origRecordSuccess = store.recordRefillPushSucceeded.bind(store);
  store.recordRefillPushSucceeded = async (t, input) => {
    if (failBRecordOnce && input.userId === 'u-r31-b') {
      failBRecordOnce = false;
      const err = new Error('14 UNAVAILABLE: Firestore transient failure');
      err.code = 14;
      throw err;
    }
    return origRecordSuccess(t, input);
  };
  const origUpdateDispatch = store.updateRefillDispatch.bind(store);
  store.updateRefillDispatch = async (t, dId, lu, update) => {
    if (failBRecordOnce && 'userId' in update && update.userId === 'u-r31-b') {
      const err = new Error('14 UNAVAILABLE: Firestore transient failure');
      err.code = 14;
      throw err;
    }
    return origUpdateDispatch(t, dId, lu, update);
  };

  const lineClient = createLineMessagingClient({
    env: {
      LINE_TENANT_ACCESS_TOKEN_SALON_R31: 'test-token',
      LINE_TENANT_ACCESS_TOKEN_SALON_R31_STALE: 'test-token',
    },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.to === 'u-r31-d') {
        // D completes at T+20s
        clock = new Date(t0 + 20_000);
      }
      const status = body.to === 'u-r31-b' ? (bStatuses.shift() ?? 409) : 200;
      pushCalls.push({ to: body.to, status, atMs: clock.getTime() });
      if (status === 409) {
        return new Response('{"message":"conflict"}', {
          status: 409,
          headers: { 'X-Line-Accepted-Request-Id': 'req-r31-accepted-t0' },
        });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const enqueueEscalation = async (task) => {
    escalations.push(task);
  };
  const notify = createWaitlistRefill({
    getStore: () => store,
    resolveApplyUri: (t, s) => `https://liff.line.me/123456-abcdef/apply?tenantId=${t}&slotId=${s}`,
    now,
    limit: 2,
    escalationDelayMinutes: 30,
    logError: () => {},
    enqueueEscalation,
    push: lineClient.pushMessage,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    enqueue: async (task) => { enqueuedNotify.push(task); },
    enqueueEscalation,
    escalationDelayMinutes: 30,
    now,
  });
  const notifyApp = createRefillNotifyHandler(queue, notify);
  const escalateApp = createRefillEscalationHandler(queue, escalate);

  // Attempt 1: B=200+UNAVAILABLE at T+0s, D=200 at T+20s (record succeeds) -> 503.
  // Because B has unsettled pushAttemptedAtMs=T+0s, escalation MUST stay at T+30m00s (never pushed to T+30m20s)!
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r31', batchNumber: 1 }),
  })).status, 503);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].scheduleTime.getTime(), t0 + 30 * 60_000);

  const d1AfterAttempt1 = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r31', batchNumber: 1 }));
  assert.deepEqual(d1AfterAttempt1.notifiedUserIds, ['u-r31-d']);
  assert.equal(d1AfterAttempt1.firstNotifiedAt?.getTime(), t0 + 20_000);
  assert.equal(d1AfterAttempt1.escalationScheduleAt?.getTime(), t0 + 30 * 60_000);

  // Attempt 2 (T+30s): B gets 409 -> firstNotifiedAt restored to T+0s, Batch 1 completes (204), schedule stays T+30m00s!
  clock = new Date(t0 + 30_000);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId, slotId: 'slot-r31', batchNumber: 1 }),
  })).status, 204);
  const d1AfterAttempt2 = await store.getRefillDispatch(tenantId, refillTaskId({ tenantId, slotId: 'slot-r31', batchNumber: 1 }));
  assert.deepEqual(d1AfterAttempt2.notifiedUserIds, ['u-r31-d', 'u-r31-b']);
  assert.equal(d1AfterAttempt2.firstNotifiedAt?.getTime(), t0);
  assert.equal(d1AfterAttempt2.escalationScheduleAt?.getTime(), t0 + 30 * 60_000);
  assert.equal(escalations.length, 1);

  // T+30m00s (10s before cutoff T+30m10s): escalation advances immediately to Batch 2 and notifies flex C!
  clock = new Date(t0 + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders(escalations[0]),
  })).status, 204);
  assert.deepEqual(enqueuedNotify, [{ tenantId, slotId: 'slot-r31', batchNumber: 2 }]);
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[0]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r31-c' && c.status === 200).length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r31-b' && c.status === 200).length, 1);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r31-d' && c.status === 200).length, 1);

  // Stale T+30m20s escalation task arriving later returns 204 with zero duplicate enqueue/send!
  clock = new Date(t0 + 30 * 60_000 + 20_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST',
    headers: escalateHeaders({ tenantId, slotId: 'slot-r31', batchNumber: 1, scheduleAtMs: t0 + 30 * 60_000 + 20_000 }),
  })).status, 204);
  assert.equal(enqueuedNotify.length, 1);

  // Defense-in-depth: even if a legacy/stale escalationScheduleAt=T+30m20s was stored while firstNotifiedAt=T+0s,
  // createRefillEscalationProcessor MUST use requiredEscalationAt=T+30m00s (never defer to stale T+30m20s)!
  const tenantId2 = 'salon-r31-stale';
  const slot2 = 'slot-r31-stale';
  clock = new Date(t0);
  await store.createMenu(tenantId2, 'cut', { name: 'カット', durationMinutes: 60, active: true });
  await store.createSlot(tenantId2, slot2, {
    startAt: new Date(t0 + 90 * 60_000 + 10_000),
    durationMinutes: 60,
    status: 'open',
    createdAt: clock,
  });
  await store.createWaitlist(tenantId2, 'wl-r31-b2', {
    targetDate: '2026-03-07', userId: 'u-r31-b2', menuId: 'cut', createdAt: new Date(t0 + 1),
  });
  await store.upsertWaitlistProfile(tenantId2, 'u-r31-c2', { customerName: 'ゆるC2', visitType: 'new', menuId: 'cut' });
  await store.saveFlexWaitlist(tenantId2, 'u-r31-c2', ['holiday_morning'], new Date(t0 + 2));

  const d2Id = refillTaskId({ tenantId: tenantId2, slotId: slot2, batchNumber: 1 });
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders({ tenantId: tenantId2, slotId: slot2, batchNumber: 1 }),
  })).status, 204);
  // Force a stale later escalationScheduleAt=T+30m20s via markRefillEscalationRescheduled
  await store.markRefillEscalationRescheduled(tenantId2, {
    dispatchId: d2Id,
    scheduleAt: new Date(t0 + 30 * 60_000 + 20_000),
    scheduleAtMs: t0 + 30 * 60_000 + 20_000,
    taskId: refillEscalationTaskId({ tenantId: tenantId2, slotId: slot2, batchNumber: 1, scheduleAtMs: t0 + 30 * 60_000 + 20_000 }),
  });
  const staleDoc = await store.getRefillDispatch(tenantId2, d2Id);
  assert.equal(staleDoc.firstNotifiedAt?.getTime(), t0);
  assert.equal(staleDoc.escalationScheduleAt?.getTime(), t0 + 30 * 60_000 + 20_000);

  // At T+30m00s, escalation MUST fire immediately (not defer to stale T+30m20s) and notify C2!
  const beforeEnq = enqueuedNotify.length;
  clock = new Date(t0 + 30 * 60_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST', headers: escalateHeaders({ tenantId: tenantId2, slotId: slot2, batchNumber: 1 }),
  })).status, 204);
  assert.equal(enqueuedNotify.length, beforeEnq + 1);
  assert.deepEqual(enqueuedNotify[beforeEnq], { tenantId: tenantId2, slotId: slot2, batchNumber: 2 });
  assert.equal((await notifyApp.request('/internal/refill-notify', {
    method: 'POST', headers: notifyHeaders(enqueuedNotify[beforeEnq]),
  })).status, 204);
  assert.equal(pushCalls.filter((c) => c.to === 'u-r31-c2' && c.status === 200).length, 1);

  // Stale T+30m20s task arriving later returns 204 with zero duplicate notify!
  clock = new Date(t0 + 30 * 60_000 + 20_000);
  assert.equal((await escalateApp.request('/internal/refill-escalate', {
    method: 'POST',
    headers: escalateHeaders({ tenantId: tenantId2, slotId: slot2, batchNumber: 1, scheduleAtMs: t0 + 30 * 60_000 + 20_000 }),
  })).status, 204);
  assert.equal(enqueuedNotify.length, beforeEnq + 1);
});

test('ignoreDurationFilter skips duration exclusion across initial/next-batch/30m-flex-escalation while preserving core guards', async () => {
  // 2026-03-07 is Saturday (holiday). 01:00Z = 10:00 JST (holiday_morning).
  const t0 = Date.parse('2026-03-07T01:00:00Z');
  let clock = new Date(t0);
  const now = () => new Date(clock.getTime());
  const store = createInMemoryFirestoreAdapter(now);
  const tenantId = 'salon-ignore-dur';

  await store.createMenu(tenantId, 'menu-60', { name: 'カット60', durationMinutes: 60, active: true });
  await store.createMenu(tenantId, 'menu-120', { name: 'フル120', durationMinutes: 120, active: true });
  await store.createMenu(tenantId, 'menu-paused', { name: '休止メニュー', durationMinutes: 30, active: false });

  const slotStartAt = new Date('2026-03-07T05:00:00Z'); // 14:00 JST -> holiday_afternoon
  const slotIgnore = 'slot-ignore-60';
  const slotStrict = 'slot-strict-60';
  const slotBlocked = 'slot-blocked-ignore-60';
  await store.createSlot(tenantId, slotIgnore, {
    startAt: slotStartAt,
    durationMinutes: 60,
    ignoreDurationFilter: true,
  });
  await store.createSlot(tenantId, slotStrict, {
    startAt: slotStartAt,
    durationMinutes: 60,
  });
  await store.createSlot(tenantId, slotBlocked, {
    startAt: slotStartAt,
    durationMinutes: 60,
    ignoreDurationFilter: true,
  });
  await store.setSlotBlocked(tenantId, slotBlocked, true);

  // Date waitlists:
  // - u-date-1: 120m (active)
  // - u-date-2: 120m (active) -> for next-batch test
  // - u-date-paused: 30m (inactive) -> MUST stay excluded even when ignoreDurationFilter=true
  // - u-date-deleted: nonexistent menu -> MUST stay excluded
  await store.createWaitlist(tenantId, 'w-d1', {
    targetDate: '2026-03-07', userId: 'u-date-1', menuId: 'menu-120', createdAt: new Date(t0 + 1),
  });
  await store.createWaitlist(tenantId, 'w-d2', {
    targetDate: '2026-03-07', userId: 'u-date-2', menuId: 'menu-120', createdAt: new Date(t0 + 2),
  });
  await store.createWaitlist(tenantId, 'w-dp', {
    targetDate: '2026-03-07', userId: 'u-date-paused', menuId: 'menu-paused', createdAt: new Date(t0 + 3),
  });
  await store.createWaitlist(tenantId, 'w-dx', {
    targetDate: '2026-03-07', userId: 'u-date-deleted', menuId: 'menu-deleted', createdAt: new Date(t0 + 4),
  });

  // Flex waitlists on holiday_afternoon:
  // - u-flex-120: 120m active -> eligible ONLY when ignoreDurationFilter=true
  // - u-flex-paused: inactive menu -> MUST stay excluded
  // - u-flex-daily: 120m active, already notified today -> MUST stay excluded
  // - u-flex-expired: 120m active, expired -> MUST stay excluded
  // - u-date-1: also has flex waitlist -> MUST NOT be double-counted or notified via flex
  await store.upsertWaitlistProfile(tenantId, 'u-flex-120', { customerName: 'ゆる120', visitType: 'new', menuId: 'menu-120' });
  await store.saveFlexWaitlist(tenantId, 'u-flex-120', ['holiday_afternoon'], new Date(t0 + 10));

  await store.upsertWaitlistProfile(tenantId, 'u-flex-paused', { customerName: 'ゆる休止', visitType: 'new', menuId: 'menu-paused' });
  await store.saveFlexWaitlist(tenantId, 'u-flex-paused', ['holiday_afternoon'], new Date(t0 + 11));

  await store.upsertWaitlistProfile(tenantId, 'u-flex-daily', { customerName: 'ゆる済', visitType: 'new', menuId: 'menu-120' });
  await store.saveFlexWaitlist(tenantId, 'u-flex-daily', ['holiday_afternoon'], new Date(t0 + 12));
  await store.markFlexWaitlistNotified(tenantId, 'u-flex-daily', '2026-03-07');

  await store.upsertWaitlistProfile(tenantId, 'u-flex-expired', { customerName: 'ゆる期限切', visitType: 'new', menuId: 'menu-120' });
  await store.saveFlexWaitlist(tenantId, 'u-flex-expired', ['holiday_afternoon'], new Date(t0 - 70 * 86_400_000));

  await store.upsertWaitlistProfile(tenantId, 'u-date-1', { customerName: '日付兼ゆる', visitType: 'returning', menuId: 'menu-60' });
  await store.saveFlexWaitlist(tenantId, 'u-date-1', ['holiday_afternoon'], new Date(t0 + 13));

  const pushed = [];
  const enqueuedNotify = [];
  const enqueuedEscalations = [];
  const push = async (t, to, messages) => {
    pushed.push({ tenantId: t, to, messages });
  };
  const refill = createWaitlistRefill({
    getStore: () => store,
    push,
    enqueueEscalation: async (task) => { enqueuedEscalations.push(task); },
    escalationDelayMinutes: 30,
    now,
    limit: 1,
    resolveApplyUri: (t, s) => `https://liff.line.me/1657000001-TestLiff?view=apply&slotId=${s}&t=${t}`,
  });
  const triggerNext = createNextRefillBatchTrigger({
    getStore: () => store,
    enqueue: async (task) => { enqueuedNotify.push(task); },
    now,
  });
  const escalate = createRefillEscalationProcessor({
    getStore: () => store,
    enqueue: async (task) => { enqueuedNotify.push(task); },
    enqueueEscalation: async (task) => { enqueuedEscalations.push(task); },
    escalationDelayMinutes: 30,
    now,
  });

  // 1) Strict slot (60m, ignoreDurationFilter omitted) -> 0 eligible recipients (all valid users want 120m)
  await refill({ tenantId, slotId: slotStrict, batchNumber: 1 });
  assert.equal(pushed.length, 0);

  // 2) Blocked slot (even with ignoreDurationFilter=true) -> 0 notifications
  await refill({ tenantId, slotId: slotBlocked, batchNumber: 1 });
  assert.equal(pushed.length, 0);

  // 3) ignoreDurationFilter=true Batch 1 -> notifies u-date-1 (120m)
  await refill({ tenantId, slotId: slotIgnore, batchNumber: 1 });
  assert.deepEqual(pushed.map((p) => p.to), ['u-date-1']);
  assert.equal(enqueuedEscalations.length, 1);

  // 4) u-date-1 applies and is rejected -> next batch trigger enqueues Batch 2 -> notifies u-date-2 (120m)
  await store.submitApplication(tenantId, {
    applicationId: 'app-ig-1',
    slotId: slotIgnore,
    userId: 'u-date-1',
    customerName: '日付1',
    visitType: 'returning',
    menuId: 'menu-120',
  });
  const rejected = await store.rejectApplication(tenantId, { slotId: slotIgnore, applicationId: 'app-ig-1' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.exhausted, true);

  const nextRes = await triggerNext({
    tenantId,
    slotId: slotIgnore,
    triggerApplicationId: 'app-ig-1',
    targetBatchNumber: rejected.nextBatchTargetNumber,
  });
  assert.deepEqual(nextRes, { status: 'enqueued', batchNumber: 2 });
  await refill(enqueuedNotify.shift());
  assert.deepEqual(pushed.map((p) => p.to), ['u-date-1', 'u-date-2']);

  // 5) 30 minutes pass with no application from u-date-2 -> escalation switches to flex and notifies u-flex-120!
  //    (u-date-paused, u-date-deleted, u-flex-paused, u-flex-daily, u-flex-expired, u-date-1 are ALL excluded)
  clock = new Date(t0 + 31 * 60_000);
  const escRes = await escalate({ tenantId, slotId: slotIgnore, batchNumber: 2 });
  assert.deepEqual(escRes, { status: 'enqueued', batchNumber: 3 });
  await refill(enqueuedNotify.shift());
  assert.deepEqual(pushed.map((p) => p.to), ['u-date-1', 'u-date-2', 'u-flex-120']);

  // 6) Further escalation finds no more recipients (guards kept all ineligible users out)
  clock = new Date(t0 + 62 * 60_000);
  const escDone = await escalate({ tenantId, slotId: slotIgnore, batchNumber: 3 });
  assert.deepEqual(escDone, { status: 'no_more_recipients' });

  // 7) Lead-time guard (< 60m before start) still blocks delivery even with ignoreDurationFilter=true
  const slotTooClose = 'slot-too-close-ignore';
  await store.createSlot(tenantId, slotTooClose, {
    startAt: new Date(clock.getTime() + 30 * 60_000),
    durationMinutes: 60,
    ignoreDurationFilter: true,
  });
  await refill({ tenantId, slotId: slotTooClose, batchNumber: 1 });
  assert.deepEqual(pushed.map((p) => p.to), ['u-date-1', 'u-date-2', 'u-flex-120']);
});

test('open-slot-finder skips duration filter ONLY for slots with ignoreDurationFilter=true while keeping other guards', async () => {
  const now = new Date('2026-03-07T01:00:00Z'); // 2026-03-07 10:00 JST (Saturday = holiday)
  const store = createInMemoryFirestoreAdapter(() => now);
  const tenantId = 'salon-osf-ignore';

  await store.createMenu(tenantId, 'menu-60', { name: 'カット', durationMinutes: 60, active: true });
  await store.createMenu(tenantId, 'menu-120', { name: 'カラーカット', durationMinutes: 120, active: true });

  await store.createSlot(tenantId, 'slot-strict-60', {
    startAt: new Date('2026-03-07T03:00:00Z'), // 12:00 JST (holiday_afternoon)
    durationMinutes: 60,
  });
  await store.createSlot(tenantId, 'slot-ignore-60', {
    startAt: new Date('2026-03-07T04:00:00Z'), // 13:00 JST (holiday_afternoon)
    durationMinutes: 60,
    ignoreDurationFilter: true,
  });
  await store.createSlot(tenantId, 'slot-ignore-blocked', {
    startAt: new Date('2026-03-07T05:00:00Z'), // 14:00 JST
    durationMinutes: 60,
    ignoreDurationFilter: true,
  });
  await store.setSlotBlocked(tenantId, 'slot-ignore-blocked', true);
  await store.createSlot(tenantId, 'slot-ignore-applied', {
    startAt: new Date('2026-03-07T06:00:00Z'), // 15:00 JST
    durationMinutes: 60,
    ignoreDurationFilter: true,
  });
  await store.submitApplication(tenantId, {
    applicationId: 'app-osf-1',
    slotId: 'slot-ignore-applied',
    userId: 'u-120',
    customerName: '申込済',
    visitType: 'new',
    menuId: 'menu-120',
  });
  await store.createSlot(tenantId, 'slot-ignore-too-close', {
    startAt: new Date('2026-03-07T01:30:00Z'), // 10:30 JST (30m ahead)
    durationMinutes: 60,
    ignoreDurationFilter: true,
  });

  // 120-min customer (date search) sees ONLY slot-ignore-60
  const dateSlotsFor120 = await findOpenSlotsForDate({
    store,
    tenantId,
    targetDate: '2026-03-07',
    userId: 'u-120',
    menuId: 'menu-120',
    now,
  });
  assert.deepEqual(dateSlotsFor120.map((s) => s.slotId), ['slot-ignore-60']);

  // 60-min customer (date search) sees both strict and ignore open slots
  const dateSlotsFor60 = await findOpenSlotsForDate({
    store,
    tenantId,
    targetDate: '2026-03-07',
    userId: 'u-60',
    menuId: 'menu-60',
    now,
  });
  assert.deepEqual(dateSlotsFor60.map((s) => s.slotId), ['slot-strict-60', 'slot-ignore-60', 'slot-ignore-applied']);

  // 120-min customer (flex search) sees ONLY slot-ignore-60
  const flexSlotsFor120 = await findOpenSlotsForFlexWaitlist({
    store,
    tenantId,
    userId: 'u-120',
    bands: ['holiday_afternoon'],
    menuId: 'menu-120',
    now,
  });
  assert.deepEqual(flexSlotsFor120.map((s) => s.slotId), ['slot-ignore-60']);
});

test('previewSlotRefillRecipients matches actual refill eligibility with deduplication, inactive-menu exclusion, and JST daily cap', async () => {
  const now = new Date('2026-03-07T01:00:00Z'); // 2026-03-07 10:00 JST (Saturday)
  const store = createInMemoryFirestoreAdapter(() => now);
  const tenantId = 'salon-preview-match';

  await store.createMenu(tenantId, 'm60', { name: 'カット60', durationMinutes: 60, active: true });
  await store.createMenu(tenantId, 'm120', { name: 'フル120', durationMinutes: 120, active: true });
  await store.createMenu(tenantId, 'm-off', { name: '休止', durationMinutes: 30, active: false });

  // Date waitlists on 2026-03-07:
  // u1: 60m date + holiday_afternoon flex -> counted ONCE (date), NOT in flex
  await store.createWaitlist(tenantId, 'w1', { targetDate: '2026-03-07', userId: 'u1', menuId: 'm60', createdAt: new Date(now.getTime() + 1) });
  await store.upsertWaitlistProfile(tenantId, 'u1', { customerName: 'U1', visitType: 'new', menuId: 'm60' });
  await store.saveFlexWaitlist(tenantId, 'u1', ['holiday_afternoon'], new Date(now.getTime() + 1));

  // u2: 120m date (earlier) + 60m date (later) -> eligible in BOTH filtered and unfiltered (counted ONCE)
  await store.createWaitlist(tenantId, 'w2a', { targetDate: '2026-03-07', userId: 'u2', menuId: 'm120', createdAt: new Date(now.getTime() + 2) });
  await store.createWaitlist(tenantId, 'w2b', { targetDate: '2026-03-07', userId: 'u2', menuId: 'm60', createdAt: new Date(now.getTime() + 3) });

  // u3: 120m date only + holiday_afternoon flex (with 60m profile) -> NOT eligible when filtered (date waitlist suppresses flex!), eligible ONLY when ignoreDurationFilter=true
  await store.createWaitlist(tenantId, 'w3', { targetDate: '2026-03-07', userId: 'u3', menuId: 'm120', createdAt: new Date(now.getTime() + 4) });
  await store.upsertWaitlistProfile(tenantId, 'u3', { customerName: 'U3', visitType: 'new', menuId: 'm60' });
  await store.saveFlexWaitlist(tenantId, 'u3', ['holiday_afternoon'], new Date(now.getTime() + 4));

  // u4: inactive menu date -> excluded always
  await store.createWaitlist(tenantId, 'w4', { targetDate: '2026-03-07', userId: 'u4', menuId: 'm-off', createdAt: new Date(now.getTime() + 5) });

  // Flex-only users on holiday_afternoon:
  // u5: 60m -> eligible always
  await store.upsertWaitlistProfile(tenantId, 'u5', { customerName: 'U5', visitType: 'new', menuId: 'm60' });
  await store.saveFlexWaitlist(tenantId, 'u5', ['holiday_afternoon'], new Date(now.getTime() + 6));

  // u6: 120m -> eligible ONLY when ignoreDurationFilter=true
  await store.upsertWaitlistProfile(tenantId, 'u6', { customerName: 'U6', visitType: 'new', menuId: 'm120' });
  await store.saveFlexWaitlist(tenantId, 'u6', ['holiday_afternoon'], new Date(now.getTime() + 7));

  // u7: 60m, already notified today (JST 1/day cap) -> excluded always
  await store.upsertWaitlistProfile(tenantId, 'u7', { customerName: 'U7', visitType: 'new', menuId: 'm60' });
  await store.saveFlexWaitlist(tenantId, 'u7', ['holiday_afternoon'], new Date(now.getTime() + 8));
  await store.markFlexWaitlistNotified(tenantId, 'u7', '2026-03-07');

  // u8: inactive menu flex -> excluded always
  await store.upsertWaitlistProfile(tenantId, 'u8', { customerName: 'U8', visitType: 'new', menuId: 'm-off' });
  await store.saveFlexWaitlist(tenantId, 'u8', ['holiday_afternoon'], new Date(now.getTime() + 9));

  // u9: expired flex -> excluded always
  await store.upsertWaitlistProfile(tenantId, 'u9', { customerName: 'U9', visitType: 'new', menuId: 'm60' });
  await store.saveFlexWaitlist(tenantId, 'u9', ['holiday_afternoon'], new Date(now.getTime() - 65 * 86_400_000));

  const startAt = new Date('2026-03-07T05:00:00Z'); // 14:00 JST (holiday_afternoon)

  // Filtered 60m preview: date = {u1, u2} (2), flex = {u5} (1), total = 3, all = {u1,u2,u3} + {u5,u6} = 5
  const filtered60 = await previewSlotRefillRecipients(store, {
    tenantId,
    startAt,
    slotDurationMinutes: 60,
    ignoreDurationFilter: false,
    now,
  });
  assert.deepEqual(filtered60, {
    dateWaitlistCount: 2,
    flexWaitlistCount: 1,
    totalEligibleCount: 3,
    totalAllWaitlistCount: 5,
    ignoreDurationFilter: false,
  });

  // Unfiltered 60m preview: date = {u1, u2, u3} (3), flex = {u5, u6} (2), total = 5, all = 5
  const unfiltered60 = await previewSlotRefillRecipients(store, {
    tenantId,
    startAt,
    slotDurationMinutes: 60,
    ignoreDurationFilter: true,
    now,
  });
  assert.deepEqual(unfiltered60, {
    dateWaitlistCount: 3,
    flexWaitlistCount: 2,
    totalEligibleCount: 5,
    totalAllWaitlistCount: 5,
    ignoreDurationFilter: true,
  });

  // 30m slot (filtered): 0 eligible, totalAllWaitlistCount = 5
  const filtered30 = await previewSlotRefillRecipients(store, {
    tenantId,
    startAt,
    slotDurationMinutes: 30,
    ignoreDurationFilter: false,
    now,
  });
  assert.deepEqual(filtered30, {
    dateWaitlistCount: 0,
    flexWaitlistCount: 0,
    totalEligibleCount: 0,
    totalAllWaitlistCount: 5,
    ignoreDurationFilter: false,
  });
});

test('previewSlotRefillRecipients enforces slot cutoff and escalation delay cutoff consistently with real delivery (Round 1 #1)', async () => {
  // 2026-03-07 is Saturday (holiday). Slot at 15:00 JST = 06:00Z (holiday_afternoon), cutoff at 14:00 JST = 05:00Z.
  const startAt = new Date('2026-03-07T06:00:00Z');
  const baseCreated = new Date('2026-03-07T01:00:00Z');
  const store = createInMemoryFirestoreAdapter(() => baseCreated);
  const tenantId = 'salon-preview-cutoff';

  await store.createMenu(tenantId, 'm60', { name: 'カット60', durationMinutes: 60, active: true });
  await store.createMenu(tenantId, 'm120', { name: 'フル120', durationMinutes: 120, active: true });

  // Scenario A: 1 date waitlist (60m) + 1 flex waitlist (60m)
  await store.createWaitlist(tenantId, 'w-d1', {
    targetDate: '2026-03-07', userId: 'u-date-1', menuId: 'm60', createdAt: baseCreated,
  });
  await store.upsertWaitlistProfile(tenantId, 'u-flex-1', { customerName: 'ゆる1', visitType: 'new', menuId: 'm60' });
  await store.saveFlexWaitlist(tenantId, 'u-flex-1', ['holiday_afternoon'], baseCreated);

  // 13:45 JST (04:45Z): 13:45 + 30m = 14:15 >= 14:00 cutoff -> flex unreachable via escalation!
  const at1345 = new Date('2026-03-07T04:45:00Z');
  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId, startAt, slotDurationMinutes: 60, ignoreDurationFilter: false, now: at1345, escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 1,
      flexWaitlistCount: 0,
      totalEligibleCount: 1,
      totalAllWaitlistCount: 1,
      ignoreDurationFilter: false,
    },
  );
  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId, startAt, slotDurationMinutes: 60, ignoreDurationFilter: true, now: at1345, escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 1,
      flexWaitlistCount: 0,
      totalEligibleCount: 1,
      totalAllWaitlistCount: 1,
      ignoreDurationFilter: true,
    },
  );

  // 13:30 JST (04:30Z): exact boundary 13:30 + 30m = 14:00 >= 14:00 cutoff -> flex unreachable!
  const at1330 = new Date('2026-03-07T04:30:00Z');
  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId, startAt, slotDurationMinutes: 60, ignoreDurationFilter: false, now: at1330, escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 1,
      flexWaitlistCount: 0,
      totalEligibleCount: 1,
      totalAllWaitlistCount: 1,
      ignoreDurationFilter: false,
    },
  );

  // 13:15 JST (04:15Z): 13:15 + 30m = 13:45 < 14:00 cutoff -> both date and flex reachable!
  const at1315 = new Date('2026-03-07T04:15:00Z');
  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId, startAt, slotDurationMinutes: 60, ignoreDurationFilter: false, now: at1315, escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 1,
      flexWaitlistCount: 1,
      totalEligibleCount: 2,
      totalAllWaitlistCount: 2,
      ignoreDurationFilter: false,
    },
  );

  // Custom configured env escalation delay (10m) at 13:45 JST: 13:55 < 14:00 -> flex reachable!
  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId,
      startAt,
      slotDurationMinutes: 60,
      ignoreDurationFilter: false,
      now: at1345,
      env: { APPLICATION_REVIEW_TIMEOUT_MINUTES: '10' },
    }),
    {
      dateWaitlistCount: 1,
      flexWaitlistCount: 1,
      totalEligibleCount: 2,
      totalAllWaitlistCount: 2,
      ignoreDurationFilter: false,
    },
  );

  // 14:00 JST (exact cutoff) and 14:05 JST (past cutoff) -> all zeros
  for (const cutoffNow of [new Date('2026-03-07T05:00:00Z'), new Date('2026-03-07T05:05:00Z')]) {
    assert.deepEqual(
      await previewSlotRefillRecipients(store, {
        tenantId, startAt, slotDurationMinutes: 60, ignoreDurationFilter: false, now: cutoffNow, escalationDelayMinutes: 30,
      }),
      {
        dateWaitlistCount: 0,
        flexWaitlistCount: 0,
        totalEligibleCount: 0,
        totalAllWaitlistCount: 0,
        ignoreDurationFilter: false,
      },
    );
  }

  // Scenario B: 0 date waitlists + 1 flex waitlist at 13:45 JST -> flex is sent immediately in Batch 1!
  const tenantFlexOnly = 'salon-preview-flex-only';
  await store.createMenu(tenantFlexOnly, 'm60', { name: 'カット60', durationMinutes: 60, active: true });
  await store.upsertWaitlistProfile(tenantFlexOnly, 'u-flex-only', { customerName: 'ゆる単体', visitType: 'new', menuId: 'm60' });
  await store.saveFlexWaitlist(tenantFlexOnly, 'u-flex-only', ['holiday_afternoon'], baseCreated);

  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId: tenantFlexOnly, startAt, slotDurationMinutes: 60, ignoreDurationFilter: false, now: at1345, escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 0,
      flexWaitlistCount: 1,
      totalEligibleCount: 1,
      totalAllWaitlistCount: 1,
      ignoreDurationFilter: false,
    },
  );

  // Scenario C: 1 date waitlist (120m only) + 1 flex waitlist (60m) at 13:45 JST on 60m slot
  // - ignoreDurationFilter=false: date=0 -> flex sent immediately (date=0, flex=1, totalEligible=1),
  //   while totalAllWaitlistCount=1 (ignoreDurationFilter=true sends date=1 first, flex blocked by cutoff)
  const tenantMixed = 'salon-preview-mixed-cutoff';
  await store.createMenu(tenantMixed, 'm60', { name: 'カット60', durationMinutes: 60, active: true });
  await store.createMenu(tenantMixed, 'm120', { name: 'フル120', durationMinutes: 120, active: true });
  await store.createWaitlist(tenantMixed, 'w-d120', {
    targetDate: '2026-03-07', userId: 'u-d120', menuId: 'm120', createdAt: baseCreated,
  });
  await store.upsertWaitlistProfile(tenantMixed, 'u-f60', { customerName: 'ゆる60', visitType: 'new', menuId: 'm60' });
  await store.saveFlexWaitlist(tenantMixed, 'u-f60', ['holiday_afternoon'], baseCreated);

  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId: tenantMixed, startAt, slotDurationMinutes: 60, ignoreDurationFilter: false, now: at1345, escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 0,
      flexWaitlistCount: 1,
      totalEligibleCount: 1,
      totalAllWaitlistCount: 1,
      ignoreDurationFilter: false,
    },
  );
  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId: tenantMixed, startAt, slotDurationMinutes: 60, ignoreDurationFilter: true, now: at1345, escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 1,
      flexWaitlistCount: 0,
      totalEligibleCount: 1,
      totalAllWaitlistCount: 1,
      ignoreDurationFilter: true,
    },
  );
});

test('previewSlotRefillRecipients discrete batch-time simulation handles multi-batch date cutoff, flex expiry before switch, and JST midnight rollover (Round 2 #1 & #2)', async () => {
  // 1) Multi-batch date cutoff: 13:10 JST preview, 15:00 JST start (cutoff 14:00 JST), notifyLimit=3, delay=30m
  //    4 date waitlists + 1 flex waitlist -> Batch 1 (13:10, 3 date) -> Batch 2 (13:40, 1 date) -> Batch 3 (14:10 >= 14:00 cutoff -> flex excluded!)
  const startAt1500 = new Date('2026-03-07T06:00:00Z'); // 15:00 JST Saturday (holiday_afternoon)
  const at1310 = new Date('2026-03-07T04:10:00Z'); // 13:10 JST
  const createdBase = new Date('2026-03-07T01:00:00Z');
  const store = createInMemoryFirestoreAdapter(() => createdBase);

  const tenantMulti = 'salon-r2-multi-batch';
  await store.createMenu(tenantMulti, 'm60', { name: 'カット60', durationMinutes: 60, active: true });
  for (let i = 1; i <= 4; i++) {
    await store.createWaitlist(tenantMulti, `w-mb-${i}`, {
      targetDate: '2026-03-07',
      userId: `u-mb-date-${i}`,
      menuId: 'm60',
      createdAt: new Date(createdBase.getTime() + i * 1000),
    });
  }
  await store.upsertWaitlistProfile(tenantMulti, 'u-mb-flex-1', {
    customerName: 'ゆるMB1', visitType: 'new', menuId: 'm60',
  });
  await store.saveFlexWaitlist(tenantMulti, 'u-mb-flex-1', ['holiday_afternoon'], createdBase);

  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId: tenantMulti,
      startAt: startAt1500,
      slotDurationMinutes: 60,
      ignoreDurationFilter: false,
      now: at1310,
      limit: 3,
      escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 4,
      flexWaitlistCount: 0,
      totalEligibleCount: 4,
      totalAllWaitlistCount: 4,
      ignoreDurationFilter: false,
    },
  );
  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId: tenantMulti,
      startAt: startAt1500,
      slotDurationMinutes: 60,
      ignoreDurationFilter: true,
      now: at1310,
      limit: 3,
      escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 4,
      flexWaitlistCount: 0,
      totalEligibleCount: 4,
      totalAllWaitlistCount: 4,
      ignoreDurationFilter: true,
    },
  );

  // Adding 3 more date waitlists (total 7) -> only 2 batches (6 users) fit before 14:00 cutoff (13:10, 13:40)
  for (let i = 5; i <= 7; i++) {
    await store.createWaitlist(tenantMulti, `w-mb-${i}`, {
      targetDate: '2026-03-07',
      userId: `u-mb-date-${i}`,
      menuId: 'm60',
      createdAt: new Date(createdBase.getTime() + i * 1000),
    });
  }
  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId: tenantMulti,
      startAt: startAt1500,
      slotDurationMinutes: 60,
      ignoreDurationFilter: false,
      now: at1310,
      limit: 3,
      escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 6,
      flexWaitlistCount: 0,
      totalEligibleCount: 6,
      totalAllWaitlistCount: 6,
      ignoreDurationFilter: false,
    },
  );

  // 2) Flex expiring before batch switch:
  //    13:10 preview, flex expires at 13:20 JST (04:20Z).
  //    - With 1 date waitlist: flex batch is at 13:40 -> expired -> flexWaitlistCount=0
  //    - With 0 date waitlists: flex batch is immediate at 13:10 -> active -> flexWaitlistCount=1
  const expiresAt1320 = Date.parse('2026-03-07T04:20:00Z');
  const savedFor1320Expiry = new Date(expiresAt1320 - 60 * 86_400_000);

  const tenantExpWithDate = 'salon-r2-exp-with-date';
  await store.createMenu(tenantExpWithDate, 'm60', { name: 'カット60', durationMinutes: 60, active: true });
  await store.createWaitlist(tenantExpWithDate, 'w-exp-1', {
    targetDate: '2026-03-07', userId: 'u-exp-date-1', menuId: 'm60', createdAt: createdBase,
  });
  await store.upsertWaitlistProfile(tenantExpWithDate, 'u-exp-flex-1', {
    customerName: '期限直前ゆる', visitType: 'new', menuId: 'm60',
  });
  await store.saveFlexWaitlist(tenantExpWithDate, 'u-exp-flex-1', ['holiday_afternoon'], savedFor1320Expiry);

  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId: tenantExpWithDate,
      startAt: startAt1500,
      slotDurationMinutes: 60,
      ignoreDurationFilter: false,
      now: at1310,
      limit: 3,
      escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 1,
      flexWaitlistCount: 0,
      totalEligibleCount: 1,
      totalAllWaitlistCount: 1,
      ignoreDurationFilter: false,
    },
  );

  const tenantExpFlexOnly = 'salon-r2-exp-flex-only';
  await store.createMenu(tenantExpFlexOnly, 'm60', { name: 'カット60', durationMinutes: 60, active: true });
  await store.upsertWaitlistProfile(tenantExpFlexOnly, 'u-exp-flex-only', {
    customerName: '即時ゆる', visitType: 'new', menuId: 'm60',
  });
  await store.saveFlexWaitlist(tenantExpFlexOnly, 'u-exp-flex-only', ['holiday_afternoon'], savedFor1320Expiry);

  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId: tenantExpFlexOnly,
      startAt: startAt1500,
      slotDurationMinutes: 60,
      ignoreDurationFilter: false,
      now: at1310,
      limit: 3,
      escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 0,
      flexWaitlistCount: 1,
      totalEligibleCount: 1,
      totalAllWaitlistCount: 1,
      ignoreDurationFilter: false,
    },
  );

  // 3) JST midnight rollover:
  //    23:50 JST on 2026-03-07 (Day D = 2026-03-07, UTC 14:50Z),
  //    slot at 02:00 JST on 2026-03-08 (Day D+1 = 2026-03-08 Sunday = holiday_morning, UTC 17:00Z, cutoff 01:00 JST).
  //    Flex user already notified on Day D (both flexDailyNotifications doc and lastNotifiedJstDate='2026-03-07').
  //    - With 1 date waitlist: Batch 1 at 23:50 (Day D), Batch 2 at 00:20 (Day D+1) -> daily cap resets -> flexWaitlistCount=1, total=2!
  //    - With 0 date waitlists: Batch 1 at 23:50 (Day D) -> blocked by Day D daily cap -> flexWaitlistCount=0, total=0!
  const at2350DayD = new Date('2026-03-07T14:50:00Z'); // 2026-03-07 23:50 JST
  const startAt0200DayD1 = new Date('2026-03-07T17:00:00Z'); // 2026-03-08 02:00 JST (Sunday -> holiday_morning)

  const tenantMidnightWithDate = 'salon-r2-midnight-date';
  await store.createMenu(tenantMidnightWithDate, 'm60', { name: 'カット60', durationMinutes: 60, active: true });
  await store.createMenu(tenantMidnightWithDate, 'm120', { name: 'フル120', durationMinutes: 120, active: true });
  await store.createWaitlist(tenantMidnightWithDate, 'w-mid-1', {
    targetDate: '2026-03-08', userId: 'u-mid-date-1', menuId: 'm60', createdAt: createdBase,
  });
  await store.upsertWaitlistProfile(tenantMidnightWithDate, 'u-mid-flex-1', {
    customerName: '日またぎゆる', visitType: 'new', menuId: 'm60',
  });
  await store.saveFlexWaitlist(tenantMidnightWithDate, 'u-mid-flex-1', ['holiday_morning'], createdBase);
  await store.claimFlexDailyNotification(tenantMidnightWithDate, {
    userId: 'u-mid-flex-1',
    jstDate: '2026-03-07',
    dispatchId: 'disp-prior-day-d',
    slotId: 'slot-prior-day-d',
    retryKey: 'retry-prior-day-d',
  });
  await store.markFlexWaitlistNotified(tenantMidnightWithDate, 'u-mid-flex-1', '2026-03-07');

  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId: tenantMidnightWithDate,
      startAt: startAt0200DayD1,
      slotDurationMinutes: 60,
      ignoreDurationFilter: false,
      now: at2350DayD,
      limit: 3,
      escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 1,
      flexWaitlistCount: 1,
      totalEligibleCount: 2,
      totalAllWaitlistCount: 2,
      ignoreDurationFilter: false,
    },
  );

  // Without date waitlist -> immediate 23:50 (Day D) delivery -> blocked by Day D cap -> 0
  const tenantMidnightFlexOnly = 'salon-r2-midnight-flex';
  await store.createMenu(tenantMidnightFlexOnly, 'm60', { name: 'カット60', durationMinutes: 60, active: true });
  await store.upsertWaitlistProfile(tenantMidnightFlexOnly, 'u-mid-flex-only', {
    customerName: '当日制限中ゆる', visitType: 'new', menuId: 'm60',
  });
  await store.saveFlexWaitlist(tenantMidnightFlexOnly, 'u-mid-flex-only', ['holiday_morning'], createdBase);
  await store.claimFlexDailyNotification(tenantMidnightFlexOnly, {
    userId: 'u-mid-flex-only',
    jstDate: '2026-03-07',
    dispatchId: 'disp-prior-day-d2',
    slotId: 'slot-prior-day-d2',
    retryKey: 'retry-prior-day-d2',
  });
  await store.markFlexWaitlistNotified(tenantMidnightFlexOnly, 'u-mid-flex-only', '2026-03-07');

  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId: tenantMidnightFlexOnly,
      startAt: startAt0200DayD1,
      slotDurationMinutes: 60,
      ignoreDurationFilter: false,
      now: at2350DayD,
      limit: 3,
      escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 0,
      flexWaitlistCount: 0,
      totalEligibleCount: 0,
      totalAllWaitlistCount: 0,
      ignoreDurationFilter: false,
    },
  );

  // Cache isolation across Day D vs Day D+1:
  // 1 date waitlist with 120m menu + 1 flex waitlist with 60m menu notified on Day D, previewing 60m slot at 23:50 Day D:
  // - ignoreDurationFilter=false: filtered date=0 -> flex checked at 23:50 (Day D) -> blocked -> totalEligible=0
  // - totalAllWaitlistCount (ignoreDurationFilter=true): date=1 at 23:50 -> flex checked at 00:20 (Day D+1) -> eligible -> totalAll=2
  const tenantMidnightMixed = 'salon-r2-midnight-mixed';
  await store.createMenu(tenantMidnightMixed, 'm60', { name: 'カット60', durationMinutes: 60, active: true });
  await store.createMenu(tenantMidnightMixed, 'm120', { name: 'フル120', durationMinutes: 120, active: true });
  await store.createWaitlist(tenantMidnightMixed, 'w-mid-120', {
    targetDate: '2026-03-08', userId: 'u-mid-d120', menuId: 'm120', createdAt: createdBase,
  });
  await store.upsertWaitlistProfile(tenantMidnightMixed, 'u-mid-f60', {
    customerName: '日またぎ混在ゆる', visitType: 'new', menuId: 'm60',
  });
  await store.saveFlexWaitlist(tenantMidnightMixed, 'u-mid-f60', ['holiday_morning'], createdBase);
  await store.claimFlexDailyNotification(tenantMidnightMixed, {
    userId: 'u-mid-f60',
    jstDate: '2026-03-07',
    dispatchId: 'disp-prior-day-d3',
    slotId: 'slot-prior-day-d3',
    retryKey: 'retry-prior-day-d3',
  });

  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId: tenantMidnightMixed,
      startAt: startAt0200DayD1,
      slotDurationMinutes: 60,
      ignoreDurationFilter: false,
      now: at2350DayD,
      limit: 3,
      escalationDelayMinutes: 30,
    }),
    {
      dateWaitlistCount: 0,
      flexWaitlistCount: 0,
      totalEligibleCount: 0,
      totalAllWaitlistCount: 2,
      ignoreDurationFilter: false,
    },
  );
});

test('previewSlotRefillRecipients stops date-batch escalation when store has no active flex waitlist at batchTime (Round 3 #1)', async () => {
  const startAt1500 = new Date('2026-03-07T06:00:00Z'); // 15:00 JST Saturday (cutoff 14:00 JST)
  const at1310 = new Date('2026-03-07T04:10:00Z'); // 13:10 JST
  const createdBase = new Date('2026-03-07T01:00:00Z');
  const store = createInMemoryFirestoreAdapter(() => createdBase);

  const seedFourDateWaitlists = async (tenantId) => {
    await store.createMenu(tenantId, 'm60', { name: 'カット60', durationMinutes: 60, active: true });
    for (let i = 1; i <= 4; i++) {
      await store.createWaitlist(tenantId, `w-r3-${i}`, {
        targetDate: '2026-03-07',
        userId: `u-r3-date-${i}`,
        menuId: 'm60',
        createdAt: new Date(createdBase.getTime() + i * 1000),
      });
    }
  };

  // (a) Date-only store (0 flex waitlists) -> stops after Batch 1 (limit=3)
  const tenantNoFlex = 'salon-r3-no-flex';
  await seedFourDateWaitlists(tenantNoFlex);
  for (const ignoreDurationFilter of [false, true]) {
    assert.deepEqual(
      await previewSlotRefillRecipients(store, {
        tenantId: tenantNoFlex,
        startAt: startAt1500,
        slotDurationMinutes: 60,
        ignoreDurationFilter,
        now: at1310,
        limit: 3,
        escalationDelayMinutes: 30,
      }),
      {
        dateWaitlistCount: 3,
        flexWaitlistCount: 0,
        totalEligibleCount: 3,
        totalAllWaitlistCount: 3,
        ignoreDurationFilter,
      },
    );
  }

  // (b) Sole flex waitlist expires at 13:20 JST -> at 13:40 Batch 2, hasAnyActiveFlexWaitlist is false -> stops at 3!
  const tenantExpiringFlex = 'salon-r3-expiring-flex';
  await seedFourDateWaitlists(tenantExpiringFlex);
  const expiresAt1320 = Date.parse('2026-03-07T04:20:00Z');
  const savedFor1320Expiry = new Date(expiresAt1320 - 60 * 86_400_000);
  await store.upsertWaitlistProfile(tenantExpiringFlex, 'u-r3-flex-exp', {
    customerName: '失効ゆる', visitType: 'new', menuId: 'm60',
  });
  await store.saveFlexWaitlist(tenantExpiringFlex, 'u-r3-flex-exp', ['weekday_morning'], savedFor1320Expiry);
  for (const ignoreDurationFilter of [false, true]) {
    assert.deepEqual(
      await previewSlotRefillRecipients(store, {
        tenantId: tenantExpiringFlex,
        startAt: startAt1500,
        slotDurationMinutes: 60,
        ignoreDurationFilter,
        now: at1310,
        limit: 3,
        escalationDelayMinutes: 30,
      }),
      {
        dateWaitlistCount: 3,
        flexWaitlistCount: 0,
        totalEligibleCount: 3,
        totalAllWaitlistCount: 3,
        ignoreDurationFilter,
      },
    );
  }

  // (c) Another band (weekday_morning) has an active flex waitlist at 13:40 -> Batch 2 runs -> 4 date recipients!
  const tenantOtherBandFlex = 'salon-r3-other-band-flex';
  await seedFourDateWaitlists(tenantOtherBandFlex);
  await store.upsertWaitlistProfile(tenantOtherBandFlex, 'u-r3-flex-other', {
    customerName: '別マス有効ゆる', visitType: 'new', menuId: 'm60',
  });
  await store.saveFlexWaitlist(tenantOtherBandFlex, 'u-r3-flex-other', ['weekday_morning'], createdBase);
  for (const ignoreDurationFilter of [false, true]) {
    assert.deepEqual(
      await previewSlotRefillRecipients(store, {
        tenantId: tenantOtherBandFlex,
        startAt: startAt1500,
        slotDurationMinutes: 60,
        ignoreDurationFilter,
        now: at1310,
        limit: 3,
        escalationDelayMinutes: 30,
      }),
      {
        dateWaitlistCount: 4,
        flexWaitlistCount: 0,
        totalEligibleCount: 4,
        totalAllWaitlistCount: 4,
        ignoreDurationFilter,
      },
    );
  }
});

test('open-slot-finder, preview, and refill consistently exclude paused/deleted menus even for ignoreDurationFilter=true slots (Round 3 #2)', async () => {
  const now = new Date('2026-03-07T01:00:00Z'); // 2026-03-07 10:00 JST (Saturday)
  const startAt = new Date('2026-03-07T05:00:00Z'); // 14:00 JST (holiday_afternoon)
  const store = createInMemoryFirestoreAdapter(() => now);
  const tenantId = 'salon-r3-paused-menu';

  // Store has another active menu (m60), a 120m menu that will be paused, and another active 120m menu
  await store.createMenu(tenantId, 'm60-active', { name: 'カット60', durationMinutes: 60, active: true });
  await store.createMenu(tenantId, 'm120-paused', { name: '休止フル120', durationMinutes: 120, active: true });
  await store.createMenu(tenantId, 'm120-active', { name: '有効フル120', durationMinutes: 120, active: true });

  // Customer registers date waitlist + flex waitlist with m120-paused BEFORE staff pauses it
  await store.createWaitlist(tenantId, 'w-paused-date', {
    targetDate: '2026-03-07', userId: 'u-paused-date', menuId: 'm120-paused', createdAt: now,
  });
  await store.upsertWaitlistProfile(tenantId, 'u-paused-flex', {
    customerName: '休止ゆる', visitType: 'new', menuId: 'm120-paused',
  });
  await store.saveFlexWaitlist(tenantId, 'u-paused-flex', ['holiday_afternoon'], now);

  // Staff pauses m120-paused
  await store.setMenuActive(tenantId, 'm120-paused', false);

  // 1) Preview with ignoreDurationFilter=true -> 0 eligible (paused menu excluded)
  assert.deepEqual(
    await previewSlotRefillRecipients(store, {
      tenantId,
      startAt,
      slotDurationMinutes: 60,
      ignoreDurationFilter: true,
      now,
    }),
    {
      dateWaitlistCount: 0,
      flexWaitlistCount: 0,
      totalEligibleCount: 0,
      totalAllWaitlistCount: 0,
      ignoreDurationFilter: true,
    },
  );

  // Register 60m slot with ignoreDurationFilter=true and strict 60m slot
  await store.createSlot(tenantId, 'slot-r3-ignore-60', {
    startAt,
    durationMinutes: 60,
    ignoreDurationFilter: true,
  });
  await store.createSlot(tenantId, 'slot-r3-strict-60', {
    startAt: new Date('2026-03-07T06:00:00Z'), // 15:00 JST (holiday_afternoon)
    durationMinutes: 60,
  });

  // 2) Real refill delivery sends 0 notifications to paused-menu users
  const pushed = [];
  const refill = createWaitlistRefill({
    getStore: () => store,
    push: async (t, to) => { pushed.push({ t, to }); },
    now: () => now,
    resolveApplyUri: (t, s) => `https://liff.line.me/1657000001-TestLiff?view=apply&slotId=${s}&t=${t}`,
  });
  await refill({ tenantId, slotId: 'slot-r3-ignore-60', batchNumber: 1 });
  assert.deepEqual(pushed, []);

  // 3) open-slot-finder excludes paused and deleted menus for BOTH date and flex (with and without preloaded menus)
  const preloadedMenus = await store.listMenus(tenantId);
  for (const menusOpt of [preloadedMenus, undefined]) {
    assert.deepEqual(
      await findOpenSlotsForDate({
        store,
        tenantId,
        targetDate: '2026-03-07',
        userId: 'u-paused-date',
        menuId: 'm120-paused',
        ...(menusOpt !== undefined && { menus: menusOpt }),
        now,
      }),
      [],
    );
    assert.deepEqual(
      await findOpenSlotsForWaitlists({
        store,
        tenantId,
        userId: 'u-paused-date',
        targets: [
          { targetDate: '2026-03-07', menuId: 'm120-paused' },
          { targetDate: '2026-03-07', menuId: 'm-deleted-nonexistent' },
        ],
        ...(menusOpt !== undefined && { menus: menusOpt }),
        now,
      }),
      [[], []],
    );
    assert.deepEqual(
      await findOpenSlotsForFlexWaitlist({
        store,
        tenantId,
        userId: 'u-paused-flex',
        bands: ['holiday_afternoon'],
        menuId: 'm120-paused',
        ...(menusOpt !== undefined && { menus: menusOpt }),
        now,
      }),
      [],
    );
    assert.deepEqual(
      await findOpenSlotsForFlexWaitlist({
        store,
        tenantId,
        userId: 'u-deleted-flex',
        bands: ['holiday_afternoon'],
        menuId: 'm-deleted-nonexistent',
        ...(menusOpt !== undefined && { menus: menusOpt }),
        now,
      }),
      [],
    );
  }

  // 4) Active 120m menu customer still receives ONLY slot-r3-ignore-60 (not slot-r3-strict-60)
  const activeDateSlots = await findOpenSlotsForDate({
    store,
    tenantId,
    targetDate: '2026-03-07',
    userId: 'u-active-120',
    menuId: 'm120-active',
    menus: preloadedMenus,
    now,
  });
  assert.deepEqual(activeDateSlots.map((s) => s.slotId), ['slot-r3-ignore-60']);

  const activeFlexSlots = await findOpenSlotsForFlexWaitlist({
    store,
    tenantId,
    userId: 'u-active-120',
    bands: ['holiday_afternoon'],
    menuId: 'm120-active',
    menus: preloadedMenus,
    now,
  });
  assert.deepEqual(activeFlexSlots.map((s) => s.slotId), ['slot-r3-ignore-60']);
});










