import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryFirestoreAdapter } from '../dist/data/firestore-adapter.js';
import { createStoreAdmin, StoreAdminError } from '../dist/services/store-admin.js';

test('registers deterministic JST slots and skips duplicate IDs safely', async () => {
  const repository = createInMemoryFirestoreAdapter(() => new Date('2026-01-01T00:00:00Z'));
  const admin = createStoreAdmin({ getAdmin: () => repository });
  assert.deepEqual(await admin.registerSlots('salon-a', { date: '2026-01-03', time: '09:00-11:00' }), {
    createdCount: 4, skippedCount: 0,
  });
  assert.deepEqual(await admin.registerSlots('salon-a', {
    date: '2026-01-03', time: '09:00-11:00', durationMinutes: 30,
  }), { createdCount: 0, skippedCount: 4 });
  const slots = await repository.listSlotsByDate('salon-a', '2026-01-03');
  assert.deepEqual(slots.map(({ id }) => id), [
    'slot-20260103-0900', 'slot-20260103-0930', 'slot-20260103-1000', 'slot-20260103-1030',
  ]);
  assert.equal(slots[0].startAt.toISOString(), '2026-01-03T00:00:00.000Z');
  assert.deepEqual(await admin.registerSlots('salon-a', { date: '2026-01-03', time: '12:45' }), {
    createdCount: 1, skippedCount: 0,
  });
});

test('validates slot dates, times, ranges, durations and batch limits', async () => {
  const repository = createInMemoryFirestoreAdapter();
  const admin = createStoreAdmin({ getAdmin: () => repository });
  const cases = [
    [{ date: '2026-02-30', time: '09:00' }, 'invalid_date'],
    [{ date: '2026-02-01', time: '24:00' }, 'invalid_time'],
    [{ date: '2026-02-01', time: '09:00-09:00' }, 'invalid_range'],
    [{ date: '2026-02-01', time: '10:00-09:00' }, 'invalid_range'],
    [{ date: '2026-02-01', time: '09:00-11:00', durationMinutes: 14 }, 'invalid_duration'],
    [{ date: '2026-02-01', time: '00:00-24:00', durationMinutes: 15 }, 'invalid_time'],
    [{ date: '2026-02-01', time: '00:00-12:15', durationMinutes: 15 }, 'too_many_slots'],
  ];
  for (const [input, code] of cases) {
    await assert.rejects(admin.registerSlots('salon-a', input), (error) =>
      error instanceof StoreAdminError && error.code === code);
  }
});

test('adds retry-safe menus and exposes management operations without LINE dependencies', async () => {
  const repository = createInMemoryFirestoreAdapter(() => new Date('2026-01-01T00:00:00Z'));
  const admin = createStoreAdmin({ getAdmin: () => repository });
  const menu = await admin.addMenu('salon-a', {
    name: '  Cut  ', durationMinutes: 45, menuId: 'request-123',
  });
  assert.equal(menu.menuId, 'menu-request-123');
  assert.deepEqual(menu.menu, { name: 'Cut', durationMinutes: 45, active: true });
  assert.equal((await admin.addMenu('salon-a', {
    name: 'Cut', durationMinutes: 45, menuId: 'request-123',
  })).status, 'exists');
  await assert.rejects(admin.addMenu('salon-a', { name: '  ', durationMinutes: 30 }), (error) =>
    error instanceof StoreAdminError && error.code === 'invalid_menu_name');
  await assert.rejects(admin.addMenu('salon-a', { name: 'Cut', durationMinutes: 481 }), (error) =>
    error instanceof StoreAdminError && error.code === 'invalid_duration');
  await assert.rejects(admin.addMenu('salon-a', {
    name: 'Cut', durationMinutes: 30, menuId: '../unsafe',
  }), (error) => error instanceof StoreAdminError && error.code === 'invalid_menu_id');

  await admin.registerSlots('salon-a', { date: '2026-01-03', time: '09:00' });
  assert.deepEqual(await admin.setMenuActive('salon-a', menu.menuId, false), {
    status: 'updated', menu: { name: 'Cut', durationMinutes: 45, active: false },
  });
  assert.deepEqual(await admin.setSlotBlocked('salon-a', 'slot-20260103-0900', true), { status: 'updated' });
  const summary = await admin.getDailyScheduleSummary('salon-a', '2026-01-03');
  assert.equal(summary.slots[0].status, 'blocked');
  assert.equal(summary.reservations.length, 0);
  assert.equal(summary.waitingCount, 0);
});
