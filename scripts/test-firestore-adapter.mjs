import assert from 'node:assert/strict';
import test from 'node:test';
import { FieldValue, Timestamp } from '@google-cloud/firestore';
import {
  createFirestoreAdapter,
  createInMemoryFirestoreAdapter,
} from '../dist/data/firestore-adapter.js';

function mockFirestore() {
  let records = new Map();
  let revision = 0;
  const paths = new Set();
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
    paths,
    collection(path) {
      return {
        where(field, operator, value) {
          assert.equal(operator, '==');
          return {
            async get() {
              const prefix = path + '/';
              return { docs: [...records].flatMap(([key, data]) =>
                key.startsWith(prefix) && data[field] === value
                  ? [{ id: key.slice(prefix.length), ...snapshot(data) }]
                  : [],
              ) };
            },
          };
        },
      };
    },
    doc(path) {
      paths.add(path);
      return {
        path,
        async get() {
          return snapshot(records.get(path));
        },
        async create(data) {
          create(records, path, data);
          revision++;
        },
      };
    },
    async runTransaction(operation) {
      // Concurrent transactions read the same snapshot. A conflicting commit
      // retries from the current snapshot, as the Firestore client would.
      for (;;) {
        const readRevision = revision;
        const staged = new Map(records);
        let hasWrites = false;
        const result = await operation({
          async get({ path }) {
            assert.equal(hasWrites, false, 'Firestore reads must precede writes');
            return snapshot(staged.get(path));
          },
          create({ path }, data) {
            create(staged, path, data);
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

for (const storage of ['in-memory', 'Firestore SDK mock']) {
  test(storage, async (t) => {
    const firestore = mockFirestore();
    const registeredAt = new Date('2026-01-01T06:00:00Z');
    let currentTime = registeredAt;
    const now = () => currentTime;
    const adapter = storage === 'in-memory'
      ? createInMemoryFirestoreAdapter(now)
      : createFirestoreAdapter(firestore, now);

    await t.test('rejects invalid tenant IDs before accessing storage in every operation', async () => {
      const operations = {
        createWebhookEventOnce: ['event'],
        claimOpenSlot: ['slot', 'reservation'],
        createSlot: ['slot'],
        createWaitlist: ['wait', 'slot'],
        getWebhookEvent: ['event'],
        completeWebhookEvent: ['event'],
        getSlot: ['slot'],
        getReservation: ['reservation'],
        getWaitlist: ['wait'],
      };
      for (const tenant of [
        undefined, null, 42, {}, ['salon-a'], '', 'A', 'a/b', '..', 'a'.repeat(49), 'salon-a\n',
      ]) {
        for (const [name, args] of Object.entries(operations)) {
          await assert.rejects(adapter[name](tenant, ...args), /Invalid tenantId/);
        }
      }
      await assert.rejects(adapter.getSlot('salon-a', 'slot/tenants/salon-b'), /Invalid document ID/);
      assert.equal(firestore.paths.size, 0);
    });

    await t.test('creates each event once and preserves the original status and TTL', async () => {
      const data = {
        eventType: 'postback', userId: 'fixture-user', replyToken: 'fixture-token',
        text: 'fixture-text', postbackData: 'fixture-postback',
      };
      const registrations = await Promise.all([
        adapter.createWebhookEventOnce('salon-a', 'event', data),
        adapter.createWebhookEventOnce('salon-a', 'event', data),
      ]);
      assert.equal(registrations.filter(({ created }) => created).length, 1);
      currentTime = new Date('2026-01-01T08:00:00Z');
      assert.deepEqual(await adapter.createWebhookEventOnce('salon-a', 'event'), { created: false });
      assert.deepEqual(await adapter.getWebhookEvent('salon-a', 'event'), {
        ...data,
        status: 'queued',
        createdAt: registeredAt,
        expiresAt: new Date('2026-01-02T06:00:00Z'),
      });
      assert.equal(await adapter.getWebhookEvent('salon-b', 'event'), undefined);
      assert.deepEqual(await adapter.createWebhookEventOnce('salon-b', 'event'), { created: true });
      assert.deepEqual((await adapter.getWebhookEvent('salon-b', 'event')).createdAt, currentTime);
    });

    await t.test('commits one reservation and its slot update, scoped to the tenant', async () => {
      await adapter.createSlot('salon-a', 'slot');
      assert.equal(await adapter.getSlot('salon-b', 'slot'), undefined);
      await adapter.createSlot('salon-b', 'slot');
      const attempts = await Promise.all(
        ['r1', 'r2'].map((id) => adapter.claimOpenSlot('salon-a', 'slot', id)),
      );
      const winner = attempts.find(({ status }) => status === 'reserved');
      assert.ok(winner);
      assert.equal(attempts.filter(({ status }) => status === 'already_taken').length, 1);
      assert.deepEqual(await adapter.getSlot('salon-a', 'slot'), { status: 'reserved' });
      assert.deepEqual(await adapter.getReservation('salon-a', winner.reservationId), { slotId: 'slot' });
      const loser = winner.reservationId === 'r1' ? 'r2' : 'r1';
      assert.equal(await adapter.getReservation('salon-a', loser), undefined);
      assert.deepEqual(await adapter.claimOpenSlot('salon-a', 'slot', 'r3'), { status: 'already_taken' });
      assert.deepEqual(await adapter.getSlot('salon-b', 'slot'), { status: 'open' });
      assert.equal(await adapter.getReservation('salon-b', winner.reservationId), undefined);
      assert.equal((await adapter.claimOpenSlot('salon-b', 'slot', winner.reservationId)).status, 'reserved');

      await adapter.createSlot('salon-a', 'second-slot');
      await assert.rejects(
        adapter.claimOpenSlot('salon-a', 'second-slot', winner.reservationId),
        /already exists/,
      );
      assert.deepEqual(await adapter.getSlot('salon-a', 'second-slot'), { status: 'open' });
      assert.deepEqual(await adapter.getReservation('salon-a', winner.reservationId), { slotId: 'slot' });
      assert.deepEqual(await adapter.claimOpenSlot('salon-a', 'missing-slot', 'r4'), { status: 'not_found' });
      assert.equal(await adapter.getReservation('salon-a', 'r4'), undefined);
    });

    await t.test('queries tenant schedules and commits only one concurrent reschedule', async () => {
      const tenant = 'schedule';
      const first = new Date('2026-01-02T08:00:00Z');
      const next = new Date('2026-01-02T09:00:00Z');
      const later = new Date('2026-01-02T10:00:00Z');
      for (const [id, startAt] of [['old-a', first], ['old-b', first], ['later', later], ['next', next]]) {
        await adapter.createSlot(tenant, id, { startAt, label: id });
      }
      await adapter.createSlot(tenant, 'undated');
      await adapter.claimOpenSlot(tenant, 'old-a', 'r-a', 'u-a');
      await adapter.claimOpenSlot(tenant, 'old-b', 'r-b', 'u-b');
      assert.equal((await adapter.findActiveReservationByUser(tenant, 'u-a')).id, 'r-a');
      assert.deepEqual((await adapter.listOpenSlots(tenant, { after: next, limit: 3 })).map(({ id }) => id), ['later']);
      assert.deepEqual(await adapter.listOpenSlots(tenant, { after: first, limit: 1 }), [
        { id: 'next', startAt: next, label: 'next', status: 'open' },
      ]);
      const owners = ['a', 'b'].map((id) => ({ reservationId: 'r-' + id, userId: 'u-' + id }));
      const results = await Promise.all(owners.map((owner) =>
        adapter.rescheduleReservation(tenant, { ...owner, newSlotId: 'next' }),
      ));
      assert.deepEqual(results.map(({ status }) => status).sort(), ['already_taken', 'rescheduled']);
      const index = results.findIndex(({ status }) => status === 'rescheduled');
      const winner = owners[index];
      assert.equal((await adapter.getSlot(tenant, index === 0 ? 'old-a' : 'old-b')).status, 'open');
      assert.equal((await adapter.getSlot(tenant, index === 0 ? 'old-b' : 'old-a')).status, 'reserved');
      assert.equal((await adapter.getReservation(tenant, winner.reservationId)).slotId, 'next');
      assert.equal((await adapter.cancelReservation('other', winner)).status, 'not_found');
      assert.equal((await adapter.cancelReservation(tenant, { ...winner, userId: 'wrong' })).status, 'not_found');
      assert.deepEqual(await adapter.cancelReservation(tenant, winner), { status: 'cancelled', slotId: 'next' });
      assert.equal((await adapter.cancelReservation(tenant, winner)).status, 'already_cancelled');
      assert.deepEqual(await adapter.getSlot(tenant, 'next'), { status: 'open', startAt: next, label: 'next' });
      assert.equal(await adapter.findActiveReservationByUser(tenant, winner.userId), undefined);
    });

    await t.test('isolates waitlists with the same ID and uses the four tenant paths', async () => {
      await adapter.createWaitlist('salon-a', 'wait', 'slot');
      assert.equal(await adapter.getWaitlist('salon-b', 'wait'), undefined);
      await adapter.createWaitlist('salon-b', 'wait', 'another-slot');
      assert.deepEqual(await adapter.getWaitlist('salon-a', 'wait'), { slotId: 'slot' });
      assert.deepEqual(await adapter.getWaitlist('salon-b', 'wait'), { slotId: 'another-slot' });

      if (storage === 'Firestore SDK mock') {
        for (const path of firestore.paths) {
          assert.match(path, /^tenants\/(?:salon-[ab]|schedule|other)\/(webhookEvents|reservations|slots|waitlists)\/[^/]+$/);
        }
        for (const collection of ['webhookEvents', 'reservations', 'slots', 'waitlists']) {
          assert.ok([...firestore.paths].some((path) => path.startsWith(`tenants/salon-a/${collection}/`)));
        }
      }
    });
  });
}
