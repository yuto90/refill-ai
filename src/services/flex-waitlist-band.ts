import { isJapaneseHoliday, JP_HOLIDAYS, JP_HOLIDAYS_SUPPORTED_YEARS } from '../data/jp-holidays.js';
import {
  calculateFlexWaitlistExpiresAt,
  FLEX_WAITLIST_BANDS,
  FLEX_WAITLIST_TTL_DAYS,
  isFlexWaitlistBand,
  isScheduleDate,
  jstDateString,
  normalizeFlexWaitlistBands,
  type FlexWaitlistBand,
} from '../data/types.js';

export {
  calculateFlexWaitlistExpiresAt,
  FLEX_WAITLIST_BANDS,
  FLEX_WAITLIST_TTL_DAYS,
  isFlexWaitlistBand,
  isJapaneseHoliday,
  JP_HOLIDAYS,
  JP_HOLIDAYS_SUPPORTED_YEARS,
  jstDateString,
  normalizeFlexWaitlistBands,
  type FlexWaitlistBand,
};

export type FlexWaitlistDayType = 'weekday' | 'holiday';
export type FlexWaitlistTimeOfDay = 'morning' | 'afternoon' | 'evening';

export interface FlexWaitlistBandMeta {
  band: FlexWaitlistBand;
  dayType: FlexWaitlistDayType;
  timeOfDay: FlexWaitlistTimeOfDay;
  label: string;
  dayLabel: string;
  timeLabel: string;
  timeRangeLabel: string;
}

export const FLEX_WAITLIST_BAND_META: Readonly<Record<FlexWaitlistBand, FlexWaitlistBandMeta>> = {
  weekday_morning: {
    band: 'weekday_morning',
    dayType: 'weekday',
    timeOfDay: 'morning',
    label: '平日 午前',
    dayLabel: '平日',
    timeLabel: '午前',
    timeRangeLabel: '〜11:59',
  },
  weekday_afternoon: {
    band: 'weekday_afternoon',
    dayType: 'weekday',
    timeOfDay: 'afternoon',
    label: '平日 午後',
    dayLabel: '平日',
    timeLabel: '午後',
    timeRangeLabel: '12:00〜16:59',
  },
  weekday_evening: {
    band: 'weekday_evening',
    dayType: 'weekday',
    timeOfDay: 'evening',
    label: '平日 夜',
    dayLabel: '平日',
    timeLabel: '夜',
    timeRangeLabel: '17:00〜',
  },
  holiday_morning: {
    band: 'holiday_morning',
    dayType: 'holiday',
    timeOfDay: 'morning',
    label: '土日祝 午前',
    dayLabel: '土日祝',
    timeLabel: '午前',
    timeRangeLabel: '〜11:59',
  },
  holiday_afternoon: {
    band: 'holiday_afternoon',
    dayType: 'holiday',
    timeOfDay: 'afternoon',
    label: '土日祝 午後',
    dayLabel: '土日祝',
    timeLabel: '午後',
    timeRangeLabel: '12:00〜16:59',
  },
  holiday_evening: {
    band: 'holiday_evening',
    dayType: 'holiday',
    timeOfDay: 'evening',
    label: '土日祝 夜',
    dayLabel: '土日祝',
    timeLabel: '夜',
    timeRangeLabel: '17:00〜',
  },
};

export const FLEX_WAITLIST_BAND_LABELS: Readonly<Record<FlexWaitlistBand, string>> = {
  weekday_morning: FLEX_WAITLIST_BAND_META.weekday_morning.label,
  weekday_afternoon: FLEX_WAITLIST_BAND_META.weekday_afternoon.label,
  weekday_evening: FLEX_WAITLIST_BAND_META.weekday_evening.label,
  holiday_morning: FLEX_WAITLIST_BAND_META.holiday_morning.label,
  holiday_afternoon: FLEX_WAITLIST_BAND_META.holiday_afternoon.label,
  holiday_evening: FLEX_WAITLIST_BAND_META.holiday_evening.label,
};

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

function assertValidDate(date: unknown): asserts date is Date {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new TypeError('Invalid date');
  }
}

export function isHolidayJstDate(jstDate: string): boolean {
  if (!isScheduleDate(jstDate)) {
    throw new TypeError('Invalid JST date');
  }
  const dayOfWeek = new Date(`${jstDate}T00:00:00Z`).getUTCDay();
  return dayOfWeek === 0 || dayOfWeek === 6 || isJapaneseHoliday(jstDate);
}

export function getFlexWaitlistDayType(startAt: Date): FlexWaitlistDayType {
  assertValidDate(startAt);
  return isHolidayJstDate(jstDateString(startAt)) ? 'holiday' : 'weekday';
}

export function getFlexWaitlistTimeOfDay(startAt: Date): FlexWaitlistTimeOfDay {
  assertValidDate(startAt);
  const jstHour = new Date(startAt.getTime() + JST_OFFSET_MS).getUTCHours();
  if (jstHour < 12) return 'morning';
  if (jstHour < 17) return 'afternoon';
  return 'evening';
}

export function classifyFlexWaitlistBand(startAt: Date): FlexWaitlistBand {
  const dayType = getFlexWaitlistDayType(startAt);
  const timeOfDay = getFlexWaitlistTimeOfDay(startAt);
  return `${dayType}_${timeOfDay}`;
}
