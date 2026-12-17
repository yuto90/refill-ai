import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isJapaneseHoliday,
  JP_HOLIDAYS,
  JP_HOLIDAYS_SUPPORTED_YEARS,
} from '../dist/data/jp-holidays.js';
import {
  calculateFlexWaitlistExpiresAt,
  classifyFlexWaitlistBand,
  FLEX_WAITLIST_BAND_LABELS,
  FLEX_WAITLIST_BAND_META,
  FLEX_WAITLIST_BANDS,
  FLEX_WAITLIST_TTL_DAYS,
  getFlexWaitlistDayType,
  getFlexWaitlistTimeOfDay,
  isFlexWaitlistBand,
  isHolidayJstDate,
  jstDateString,
  normalizeFlexWaitlistBands,
} from '../dist/services/flex-waitlist-band.js';

const EXPECTED_2026_HOLIDAYS = [
  '2026-01-01', // 元日
  '2026-01-12', // 成人の日
  '2026-02-11', // 建国記念の日
  '2026-02-23', // 天皇誕生日
  '2026-03-20', // 春分の日
  '2026-04-29', // 昭和の日
  '2026-05-03', // 憲法記念日
  '2026-05-04', // みどりの日
  '2026-05-05', // こどもの日
  '2026-05-06', // 振替休日（5/3）
  '2026-07-20', // 海の日
  '2026-08-11', // 山の日
  '2026-09-21', // 敬老の日
  '2026-09-22', // 国民の休日
  '2026-09-23', // 秋分の日
  '2026-10-12', // スポーツの日
  '2026-11-03', // 文化の日
  '2026-11-23', // 勤労感謝の日
];

const EXPECTED_2027_HOLIDAYS = [
  '2027-01-01', // 元日
  '2027-01-11', // 成人の日
  '2027-02-11', // 建国記念の日
  '2027-02-23', // 天皇誕生日
  '2027-03-21', // 春分の日
  '2027-03-22', // 振替休日（3/21）
  '2027-04-29', // 昭和の日
  '2027-05-03', // 憲法記念日
  '2027-05-04', // みどりの日
  '2027-05-05', // こどもの日
  '2027-07-19', // 海の日
  '2027-08-11', // 山の日
  '2027-09-20', // 敬老の日
  '2027-09-23', // 秋分の日
  '2027-10-11', // スポーツの日
  '2027-11-03', // 文化の日
  '2027-11-23', // 勤労感謝の日
];

test('static JP_HOLIDAYS contains exact 2026 and 2027 Cabinet Office national holidays', () => {
  assert.deepEqual([...JP_HOLIDAYS_SUPPORTED_YEARS], [2026, 2027]);
  const expected = [...EXPECTED_2026_HOLIDAYS, ...EXPECTED_2027_HOLIDAYS];
  assert.equal(JP_HOLIDAYS.size, expected.length);
  for (const date of expected) {
    assert.equal(isJapaneseHoliday(date), true, `expected ${date} to be a Japanese holiday`);
    assert.equal(isHolidayJstDate(date), true, `expected ${date} to be classified as holiday`);
  }

  // Adjacent non-holiday weekdays in 2026 & 2027 must NOT be marked as holidays
  for (const weekday of [
    '2026-01-02', // Fri
    '2026-05-01', // Fri
    '2026-05-07', // Thu (day after 5/6 substitute)
    '2026-09-24', // Thu (day after autumn equinox)
    '2027-03-23', // Tue (day after 3/22 substitute)
    '2027-05-06', // Thu (no substitute in 2027)
    '2027-09-21', // Tue (not 国民の休日 in 2027)
    '2027-09-22', // Wed (not 国民の休日 in 2027)
  ]) {
    assert.equal(isJapaneseHoliday(weekday), false, `expected ${weekday} not to be a Japanese holiday`);
    assert.equal(isHolidayJstDate(weekday), false, `expected ${weekday} to be a weekday`);
  }
});

test('distinguishes weekday, Saturday, Sunday, national holidays, substitute holidays, and citizen holiday', () => {
  assert.equal(getFlexWaitlistDayType(new Date('2026-04-10T01:00:00Z')), 'weekday'); // Fri 10:00 JST
  assert.equal(getFlexWaitlistDayType(new Date('2026-04-11T01:00:00Z')), 'holiday'); // Sat 10:00 JST
  assert.equal(getFlexWaitlistDayType(new Date('2026-04-12T01:00:00Z')), 'holiday'); // Sun 10:00 JST
  assert.equal(getFlexWaitlistDayType(new Date('2026-04-13T01:00:00Z')), 'weekday'); // Mon 10:00 JST

  // 2026 Golden Week substitute holiday (Wed 2026-05-06) & Silver Week citizen holiday (Tue 2026-09-22)
  assert.equal(getFlexWaitlistDayType(new Date('2026-05-06T01:00:00Z')), 'holiday');
  assert.equal(getFlexWaitlistDayType(new Date('2026-09-22T01:00:00Z')), 'holiday');

  // 2027 Vernal Equinox Sun (2027-03-21) and substitute holiday Mon (2027-03-22)
  assert.equal(getFlexWaitlistDayType(new Date('2027-03-21T01:00:00Z')), 'holiday');
  assert.equal(getFlexWaitlistDayType(new Date('2027-03-22T01:00:00Z')), 'holiday');
  assert.equal(getFlexWaitlistDayType(new Date('2027-03-23T01:00:00Z')), 'weekday');

  // UTC midnight boundary crossing into JST next day
  // 2026-04-10T14:59:59Z = Fri 2026-04-10 23:59:59 JST (weekday)
  // 2026-04-10T15:00:00Z = Sat 2026-04-11 00:00:00 JST (holiday)
  assert.equal(getFlexWaitlistDayType(new Date('2026-04-10T14:59:59Z')), 'weekday');
  assert.equal(getFlexWaitlistDayType(new Date('2026-04-10T15:00:00Z')), 'holiday');

  // 2026-04-12T14:59:59Z = Sun 2026-04-12 23:59:59 JST (holiday)
  // 2026-04-12T15:00:00Z = Mon 2026-04-13 00:00:00 JST (weekday)
  assert.equal(getFlexWaitlistDayType(new Date('2026-04-12T14:59:59Z')), 'holiday');
  assert.equal(getFlexWaitlistDayType(new Date('2026-04-12T15:00:00Z')), 'weekday');

  // Holiday-to-weekday JST midnight transition: 2026-05-06 (substitute holiday) -> 2026-05-07 (Thu weekday)
  assert.equal(getFlexWaitlistDayType(new Date('2026-05-06T14:59:59Z')), 'holiday');
  assert.equal(getFlexWaitlistDayType(new Date('2026-05-06T15:00:00Z')), 'weekday');
});

test('classifies exact JST time boundaries (00:00, 11:59, 12:00, 16:59, 17:00, 23:59) across all 6 bands', () => {
  // Weekday: Thu 2026-04-09 JST
  const weekdayCases = [
    ['2026-04-08T15:00:00Z', 'morning', 'weekday_morning'],   // JST 2026-04-09 00:00:00
    ['2026-04-09T02:59:00Z', 'morning', 'weekday_morning'],   // JST 2026-04-09 11:59:00
    ['2026-04-09T02:59:59Z', 'morning', 'weekday_morning'],   // JST 2026-04-09 11:59:59
    ['2026-04-09T03:00:00Z', 'afternoon', 'weekday_afternoon'], // JST 2026-04-09 12:00:00
    ['2026-04-09T07:59:00Z', 'afternoon', 'weekday_afternoon'], // JST 2026-04-09 16:59:00
    ['2026-04-09T07:59:59Z', 'afternoon', 'weekday_afternoon'], // JST 2026-04-09 16:59:59
    ['2026-04-09T08:00:00Z', 'evening', 'weekday_evening'],   // JST 2026-04-09 17:00:00
    ['2026-04-09T14:59:00Z', 'evening', 'weekday_evening'],   // JST 2026-04-09 23:59:00
    ['2026-04-09T14:59:59Z', 'evening', 'weekday_evening'],   // JST 2026-04-09 23:59:59
  ];
  for (const [iso, expectedTime, expectedBand] of weekdayCases) {
    const dt = new Date(iso);
    assert.equal(getFlexWaitlistTimeOfDay(dt), expectedTime, iso);
    assert.equal(classifyFlexWaitlistBand(dt), expectedBand, iso);
  }

  // Holiday (substitute holiday Wed 2026-05-06 JST)
  const holidayCases = [
    ['2026-05-05T15:00:00Z', 'morning', 'holiday_morning'],   // JST 2026-05-06 00:00:00
    ['2026-05-06T02:59:59Z', 'morning', 'holiday_morning'],   // JST 2026-05-06 11:59:59
    ['2026-05-06T03:00:00Z', 'afternoon', 'holiday_afternoon'], // JST 2026-05-06 12:00:00
    ['2026-05-06T07:59:59Z', 'afternoon', 'holiday_afternoon'], // JST 2026-05-06 16:59:59
    ['2026-05-06T08:00:00Z', 'evening', 'holiday_evening'],   // JST 2026-05-06 17:00:00
    ['2026-05-06T14:59:59Z', 'evening', 'holiday_evening'],   // JST 2026-05-06 23:59:59
  ];
  for (const [iso, expectedTime, expectedBand] of holidayCases) {
    const dt = new Date(iso);
    assert.equal(getFlexWaitlistTimeOfDay(dt), expectedTime, iso);
    assert.equal(classifyFlexWaitlistBand(dt), expectedBand, iso);
  }

  // Verify explicit +09:00 ISO strings match too
  assert.equal(classifyFlexWaitlistBand(new Date('2026-09-22T11:59:00+09:00')), 'holiday_morning');
  assert.equal(classifyFlexWaitlistBand(new Date('2026-09-22T12:00:00+09:00')), 'holiday_afternoon');
  assert.equal(classifyFlexWaitlistBand(new Date('2026-09-22T16:59:00+09:00')), 'holiday_afternoon');
  assert.equal(classifyFlexWaitlistBand(new Date('2026-09-22T17:00:00+09:00')), 'holiday_evening');
  assert.equal(classifyFlexWaitlistBand(new Date('2027-03-22T09:00:00+09:00')), 'holiday_morning');
  assert.equal(classifyFlexWaitlistBand(new Date('2027-03-23T09:00:00+09:00')), 'weekday_morning');
});

test('exports consistent 6-band metadata, labels, normalization, JST date, and 60-day TTL helpers', () => {
  assert.deepEqual([...FLEX_WAITLIST_BANDS], [
    'weekday_morning',
    'weekday_afternoon',
    'weekday_evening',
    'holiday_morning',
    'holiday_afternoon',
    'holiday_evening',
  ]);
  assert.equal(FLEX_WAITLIST_TTL_DAYS, 60);

  for (const band of FLEX_WAITLIST_BANDS) {
    assert.equal(isFlexWaitlistBand(band), true);
    assert.equal(FLEX_WAITLIST_BAND_META[band].band, band);
    assert.equal(FLEX_WAITLIST_BAND_LABELS[band], FLEX_WAITLIST_BAND_META[band].label);
    assert.ok(FLEX_WAITLIST_BAND_META[band].label.length > 0);
    assert.ok(FLEX_WAITLIST_BAND_META[band].timeRangeLabel.length > 0);
  }
  assert.equal(FLEX_WAITLIST_BAND_LABELS.weekday_morning, '平日 午前');
  assert.equal(FLEX_WAITLIST_BAND_LABELS.holiday_evening, '土日祝 夜');

  for (const bad of ['', 'weekday_night', 'weekend_morning', null, undefined, 123, {}]) {
    assert.equal(isFlexWaitlistBand(bad), false);
  }

  // Deduplication and canonical ordering
  assert.deepEqual(
    normalizeFlexWaitlistBands(['holiday_evening', 'weekday_morning', 'holiday_evening', 'weekday_evening']),
    ['weekday_morning', 'weekday_evening', 'holiday_evening'],
  );
  assert.throws(() => normalizeFlexWaitlistBands([]), TypeError);
  assert.throws(() => normalizeFlexWaitlistBands(['invalid_band']), TypeError);
  assert.throws(() => normalizeFlexWaitlistBands('weekday_morning'), TypeError);

  // JST date string & 60-day expiry calculation
  const base = new Date('2026-05-06T15:00:00Z'); // JST 2026-05-07 00:00:00
  assert.equal(jstDateString(base), '2026-05-07');
  assert.deepEqual(
    calculateFlexWaitlistExpiresAt(base),
    new Date(base.getTime() + 60 * 24 * 60 * 60 * 1000),
  );
  assert.deepEqual(
    calculateFlexWaitlistExpiresAt(base, 30),
    new Date(base.getTime() + 30 * 24 * 60 * 60 * 1000),
  );

  // Invalid inputs throw TypeError
  for (const badDate of [new Date('invalid'), '2026-05-06', null, undefined]) {
    assert.throws(() => classifyFlexWaitlistBand(badDate), TypeError);
    assert.throws(() => jstDateString(badDate), TypeError);
    assert.throws(() => calculateFlexWaitlistExpiresAt(badDate), TypeError);
  }
  assert.throws(() => calculateFlexWaitlistExpiresAt(base, 0), TypeError);
  assert.throws(() => calculateFlexWaitlistExpiresAt(base, -1), TypeError);
  assert.throws(() => isHolidayJstDate('2026-02-30'), TypeError);
  assert.throws(() => isHolidayJstDate('invalid'), TypeError);
});
