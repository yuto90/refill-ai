import { type FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  effectiveSlotDuration,
  fitsSlotDuration,
  hasRefillLeadTime,
  isBookableMenu,
  isDuration,
  isScheduleDate,
  isScheduleDocumentId,
  isTenantId,
  jstDateString,
  normalizeFlexWaitlistBands,
  REFILL_LEAD_MINUTES,
  refillTargetDate,
  type FlexWaitlistBand,
  type Menu,
  type ScheduledSlot,
  type StoredApplication,
  type StoredMenu,
} from '../data/types.js';
import {
  classifyFlexWaitlistBand,
  FLEX_WAITLIST_BAND_META,
  isHolidayJstDate,
} from './flex-waitlist-band.js';
import { formatSlotTimeRange } from './store-admin.js';

export const FLEX_OPEN_SLOT_MAX_OFFSET_DAYS = 30;
const SLOT_FETCH_CONCURRENCY = 8;

export interface OpenSlotSummary {
  slotId: string;
  startAt: string;
  endAt: string;
  durationMinutes: number;
  timeRange: string;
  label?: string;
}

export type OpenSlotFinderRepository = Partial<
  Pick<
    FirestoreAdapter,
    | 'listSlotsByDate'
    | 'listOpenSlots'
    | 'getMenu'
    | 'listMenus'
    | 'listApplicationsByUser'
    | 'listApplicationsBySlot'
  >
>;

export interface OpenSlotEligibilityTarget {
  targetDate?: string;
  menuId?: string;
  freeTextMenu?: string;
}

export interface FindOpenSlotsInput {
  store: OpenSlotFinderRepository;
  tenantId: string;
  targetDate: string;
  userId: string;
  menuId?: string;
  freeTextMenu?: string;
  menus?: readonly StoredMenu[];
  now?: Date;
  leadMinutes?: number;
  logError?: (message: string) => void;
}

export interface FindOpenSlotsBatchInput {
  store: OpenSlotFinderRepository;
  tenantId: string;
  userId: string;
  targets: readonly OpenSlotEligibilityTarget[];
  menus?: readonly StoredMenu[];
  now?: Date;
  leadMinutes?: number;
  logError?: (message: string) => void;
}

export interface FindOpenSlotsForFlexWaitlistInput {
  store: OpenSlotFinderRepository;
  tenantId: string;
  userId: string;
  bands: readonly FlexWaitlistBand[];
  menuId?: string;
  freeTextMenu?: string;
  menus?: readonly StoredMenu[];
  now?: Date;
  leadMinutes?: number;
  maxOffsetDays?: number;
  logError?: (message: string) => void;
}

type MenuEligibility =
  | { eligible: true; requiredDurationMinutes?: number }
  | { eligible: false };

interface CandidateSlot {
  slot: ScheduledSlot;
  durationMinutes: number;
}

function describeError(error: unknown): { kind: string } {
  if (error instanceof Error) {
    return { kind: error.name || 'Error' };
  }
  return { kind: 'unknown' };
}

function logSafeError(
  logError: (message: string) => void,
  stage: string,
  tenantId: string,
  error: unknown,
): void {
  logError(JSON.stringify({
    event: 'open_slot_finder_error',
    stage,
    ...(isTenantId(tenantId) && { tenantId }),
    ...describeError(error),
  }));
}

function toOpenSlotSummary(slot: ScheduledSlot, durationMinutes: number): OpenSlotSummary {
  const endAt = new Date(slot.startAt.getTime() + durationMinutes * 60_000);
  return {
    slotId: slot.id,
    startAt: slot.startAt.toISOString(),
    endAt: endAt.toISOString(),
    durationMinutes,
    timeRange: formatSlotTimeRange(slot.startAt, durationMinutes),
    ...(slot.label !== undefined && { label: slot.label }),
  };
}

function isValidLeadMinutes(value: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function filterSlotsForTarget(
  slots: readonly ScheduledSlot[],
  targetDate: string,
  eligibility: Extract<MenuEligibility, { eligible: true }>,
  currentTime: Date,
  leadMinutes: number,
): CandidateSlot[] {
  const candidates: CandidateSlot[] = [];
  for (const slot of slots) {
    if (!slot || !isScheduleDocumentId(slot.id)) continue;
    if (slot.status !== 'open') continue;
    if (!(slot.startAt instanceof Date) || !Number.isFinite(slot.startAt.getTime())) continue;
    if (refillTargetDate(slot.startAt) !== targetDate) continue;
    const durationMinutes = effectiveSlotDuration(slot);
    if (durationMinutes === undefined) continue;
    if (!hasRefillLeadTime(slot.startAt, currentTime, leadMinutes)) continue;
    if (
      eligibility.requiredDurationMinutes !== undefined &&
      !fitsSlotDuration(eligibility.requiredDurationMinutes, durationMinutes, slot.ignoreDurationFilter === true)
    ) {
      continue;
    }
    candidates.push({ slot, durationMinutes });
  }
  candidates.sort(
    (a, b) => a.slot.startAt.getTime() - b.slot.startAt.getTime() || a.slot.id.localeCompare(b.slot.id),
  );
  return candidates;
}

async function resolveAppliedSlotIds(
  store: OpenSlotFinderRepository,
  tenantId: string,
  userId: string,
  candidateSlotIds: ReadonlySet<string>,
): Promise<Set<string>> {
  const applied = new Set<string>();
  if (candidateSlotIds.size === 0) return applied;

  if (typeof store.listApplicationsByUser === 'function') {
    const applications: StoredApplication[] = await store.listApplicationsByUser(tenantId, userId);
    for (const app of applications) {
      if (app && app.userId === userId && typeof app.slotId === 'string') {
        applied.add(app.slotId);
      }
    }
    return applied;
  }

  if (typeof store.listApplicationsBySlot === 'function') {
    const slotIds = [...candidateSlotIds];
    const perSlotApps = await Promise.all(
      slotIds.map((slotId) => store.listApplicationsBySlot!(tenantId, slotId)),
    );
    for (let i = 0; i < slotIds.length; i += 1) {
      const apps = perSlotApps[i] ?? [];
      if (apps.some((app) => app && app.userId === userId)) {
        applied.add(slotIds[i]!);
      }
    }
    return applied;
  }

  throw new Error('Application lookup method is unavailable on store');
}

export async function findOpenSlotsForWaitlists({
  store,
  tenantId,
  userId,
  targets,
  menus,
  now = new Date(),
  leadMinutes = REFILL_LEAD_MINUTES,
  logError = console.error,
}: FindOpenSlotsBatchInput): Promise<OpenSlotSummary[][]> {
  const emptyResults = (): OpenSlotSummary[][] => targets.map(() => []);

  if (targets.length === 0) return [];
  if (!isTenantId(tenantId) || !isScheduleDocumentId(userId)) return emptyResults();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return emptyResults();
  if (!isValidLeadMinutes(leadMinutes)) return emptyResults();
  if (typeof store.listSlotsByDate !== 'function') return emptyResults();

  try {
    const menuById = new Map<string, Menu | undefined>();
    const hasPreloadedMenus = menus !== undefined;
    if (menus !== undefined) {
      for (const menu of menus) {
        if (menu && typeof menu.id === 'string') {
          menuById.set(menu.id, menu);
        }
      }
    }

    const resolveMenu = async (menuId: string): Promise<Menu | undefined> => {
      if (menuById.has(menuId)) return menuById.get(menuId);
      if (hasPreloadedMenus || typeof store.getMenu !== 'function') return undefined;
      const fetched = await store.getMenu(tenantId, menuId);
      menuById.set(menuId, fetched);
      return fetched;
    };

    const eligibilities: MenuEligibility[] = [];
    const datesToFetch = new Set<string>();

    for (const target of targets) {
      if (!target.targetDate || !isScheduleDate(target.targetDate)) {
        eligibilities.push({ eligible: false });
        continue;
      }

      if (target.menuId !== undefined) {
        if (!isScheduleDocumentId(target.menuId)) {
          eligibilities.push({ eligible: false });
          continue;
        }
        let menu: Menu | undefined;
        try {
          menu = await resolveMenu(target.menuId);
        } catch (error) {
          logSafeError(logError, 'get_menu', tenantId, error);
          eligibilities.push({ eligible: false });
          continue;
        }
        if (
          !menu ||
          typeof menu.name !== 'string' ||
          menu.name.trim().length === 0 ||
          !isDuration(menu.durationMinutes)
        ) {
          eligibilities.push({ eligible: false });
          continue;
        }
        eligibilities.push({ eligible: true, requiredDurationMinutes: menu.durationMinutes });
        datesToFetch.add(target.targetDate);
      } else {
        const label = typeof target.freeTextMenu === 'string' ? target.freeTextMenu.trim() : '';
        if (label.length === 0) {
          eligibilities.push({ eligible: false });
          continue;
        }
        eligibilities.push({ eligible: true });
        datesToFetch.add(target.targetDate);
      }
    }

    if (datesToFetch.size === 0) return emptyResults();

    const slotsByDate = new Map<string, ScheduledSlot[]>();
    await Promise.all(
      [...datesToFetch].map(async (targetDate) => {
        try {
          const slots = await store.listSlotsByDate!(tenantId, targetDate);
          slotsByDate.set(targetDate, Array.isArray(slots) ? slots : []);
        } catch (error) {
          logSafeError(logError, 'list_slots', tenantId, error);
          slotsByDate.set(targetDate, []);
        }
      }),
    );

    const candidatesPerTarget: CandidateSlot[][] = [];
    const candidateSlotIds = new Set<string>();

    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i]!;
      const eligibility = eligibilities[i]!;
      if (!eligibility.eligible || !target.targetDate) {
        candidatesPerTarget.push([]);
        continue;
      }
      const dateSlots = slotsByDate.get(target.targetDate) ?? [];
      const candidates = filterSlotsForTarget(
        dateSlots,
        target.targetDate,
        eligibility,
        now,
        leadMinutes,
      );
      for (const candidate of candidates) {
        candidateSlotIds.add(candidate.slot.id);
      }
      candidatesPerTarget.push(candidates);
    }

    if (candidateSlotIds.size === 0) return emptyResults();

    let appliedSlotIds: Set<string>;
    try {
      appliedSlotIds = await resolveAppliedSlotIds(store, tenantId, userId, candidateSlotIds);
    } catch (error) {
      logSafeError(logError, 'list_applications', tenantId, error);
      return emptyResults();
    }

    return candidatesPerTarget.map((candidates) =>
      candidates
        .filter((candidate) => !appliedSlotIds.has(candidate.slot.id))
        .map((candidate) => toOpenSlotSummary(candidate.slot, candidate.durationMinutes)),
    );
  } catch (error) {
    logSafeError(logError, 'find_open_slots', tenantId, error);
    return emptyResults();
  }
}

export async function findOpenSlotsForDate({
  store,
  tenantId,
  targetDate,
  userId,
  menuId,
  freeTextMenu,
  menus,
  now = new Date(),
  leadMinutes = REFILL_LEAD_MINUTES,
  logError = console.error,
}: FindOpenSlotsInput): Promise<OpenSlotSummary[]> {
  const [results] = await findOpenSlotsForWaitlists({
    store,
    tenantId,
    userId,
    targets: [
      {
        targetDate,
        ...(menuId !== undefined && { menuId }),
        ...(freeTextMenu !== undefined && { freeTextMenu }),
      },
    ],
    ...(menus !== undefined && { menus }),
    now,
    leadMinutes,
    logError,
  });
  return results ?? [];
}

function shiftJstDate(jstDate: string, days: number): string {
  return new Date(Date.parse(`${jstDate}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function isBeforeFlexLeadTimeCutoff(startAt: Date, now: Date, leadMinutes: number): boolean {
  return startAt.getTime() - now.getTime() > leadMinutes * 60_000;
}

export async function findOpenSlotsForFlexWaitlist({
  store,
  tenantId,
  userId,
  bands,
  menuId,
  freeTextMenu,
  menus,
  now = new Date(),
  leadMinutes = REFILL_LEAD_MINUTES,
  maxOffsetDays = FLEX_OPEN_SLOT_MAX_OFFSET_DAYS,
  logError = console.error,
}: FindOpenSlotsForFlexWaitlistInput): Promise<OpenSlotSummary[]> {
  if (!isTenantId(tenantId) || !isScheduleDocumentId(userId)) return [];
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return [];
  if (!isValidLeadMinutes(leadMinutes)) return [];
  if (!Number.isInteger(maxOffsetDays) || maxOffsetDays < 0) return [];
  const hasListOpenSlots = typeof store.listOpenSlots === 'function';
  const hasListSlotsByDate = typeof store.listSlotsByDate === 'function';
  if (!hasListOpenSlots && !hasListSlotsByDate) return [];

  let normalizedBands: FlexWaitlistBand[];
  try {
    normalizedBands = normalizeFlexWaitlistBands(bands);
  } catch {
    return [];
  }

  try {
    const menuById = new Map<string, Menu | undefined>();
    const hasPreloadedMenus = menus !== undefined;
    if (menus !== undefined) {
      for (const menu of menus) {
        if (menu && typeof menu.id === 'string') {
          menuById.set(menu.id, menu);
        }
      }
    }

    let requiredDurationMinutes: number | undefined;
    if (menuId !== undefined) {
      if (!isScheduleDocumentId(menuId)) return [];
      let menu: Menu | undefined;
      try {
        if (menuById.has(menuId)) {
          menu = menuById.get(menuId);
        } else if (!hasPreloadedMenus && typeof store.getMenu === 'function') {
          menu = await store.getMenu(tenantId, menuId);
        }
      } catch (error) {
        logSafeError(logError, 'get_menu', tenantId, error);
        return [];
      }
      if (
        !menu ||
        typeof menu.name !== 'string' ||
        menu.name.trim().length === 0 ||
        !isDuration(menu.durationMinutes)
      ) {
        return [];
      }
      requiredDurationMinutes = menu.durationMinutes;
    } else {
      const label = typeof freeTextMenu === 'string' ? freeTextMenu.trim() : '';
      if (label.length === 0) return [];
      if (menus !== undefined && menus.some((menu) => isBookableMenu(menu))) {
        return [];
      }
    }

    const bandSet = new Set<FlexWaitlistBand>(normalizedBands);
    const minDate = jstDateString(now);
    const maxDate = shiftJstDate(minDate, maxOffsetDays);

    const candidateById = new Map<string, CandidateSlot>();
    const considerSlot = (slot: ScheduledSlot, expectedDate?: string): void => {
      if (!slot || !isScheduleDocumentId(slot.id)) return;
      if (slot.status !== 'open') return;
      if (!(slot.startAt instanceof Date) || !Number.isFinite(slot.startAt.getTime())) return;
      const slotDate = jstDateString(slot.startAt);
      if (expectedDate !== undefined && slotDate !== expectedDate) return;
      if (slotDate < minDate || slotDate > maxDate) return;
      if (!bandSet.has(classifyFlexWaitlistBand(slot.startAt))) return;
      const durationMinutes = effectiveSlotDuration(slot);
      if (durationMinutes === undefined) return;
      if (!isBeforeFlexLeadTimeCutoff(slot.startAt, now, leadMinutes)) return;
      if (
        requiredDurationMinutes !== undefined &&
        !fitsSlotDuration(requiredDurationMinutes, durationMinutes, slot.ignoreDurationFilter === true)
      ) {
        return;
      }
      if (!candidateById.has(slot.id)) {
        candidateById.set(slot.id, { slot, durationMinutes });
      }
    };

    if (hasListOpenSlots) {
      let openSlots: ScheduledSlot[];
      try {
        const fetched = await store.listOpenSlots!(tenantId, { fromDate: minDate, toDate: maxDate });
        openSlots = Array.isArray(fetched) ? fetched : [];
      } catch (error) {
        logSafeError(logError, 'list_open_slots', tenantId, error);
        return [];
      }
      for (const slot of openSlots) {
        considerSlot(slot);
      }
    } else {
      let wantsWeekday = false;
      let wantsHoliday = false;
      for (const band of normalizedBands) {
        if (FLEX_WAITLIST_BAND_META[band].dayType === 'holiday') {
          wantsHoliday = true;
        } else {
          wantsWeekday = true;
        }
      }

      const datesToFetch: string[] = [];
      for (let offset = 0; offset <= maxOffsetDays; offset += 1) {
        const candidateDate = shiftJstDate(minDate, offset);
        const isHoliday = isHolidayJstDate(candidateDate);
        if ((isHoliday && wantsHoliday) || (!isHoliday && wantsWeekday)) {
          datesToFetch.push(candidateDate);
        }
      }

      if (datesToFetch.length === 0) return [];

      let loggedListSlotsError = false;
      for (let i = 0; i < datesToFetch.length; i += SLOT_FETCH_CONCURRENCY) {
        const batch = datesToFetch.slice(i, i + SLOT_FETCH_CONCURRENCY);
        const batchResults = await Promise.all(
          batch.map(async (targetDate) => {
            try {
              const slots = await store.listSlotsByDate!(tenantId, targetDate);
              return { targetDate, slots: Array.isArray(slots) ? slots : [] };
            } catch (error) {
              if (!loggedListSlotsError) {
                loggedListSlotsError = true;
                logSafeError(logError, 'list_slots', tenantId, error);
              }
              return { targetDate, slots: [] as ScheduledSlot[] };
            }
          }),
        );

        for (const { targetDate, slots } of batchResults) {
          for (const slot of slots) {
            considerSlot(slot, targetDate);
          }
        }
      }
    }

    if (candidateById.size === 0) return [];

    const candidates = [...candidateById.values()].sort(
      (a, b) => a.slot.startAt.getTime() - b.slot.startAt.getTime() || a.slot.id.localeCompare(b.slot.id),
    );
    const candidateSlotIds = new Set(candidates.map((candidate) => candidate.slot.id));

    let appliedSlotIds: Set<string>;
    try {
      appliedSlotIds = await resolveAppliedSlotIds(store, tenantId, userId, candidateSlotIds);
    } catch (error) {
      logSafeError(logError, 'list_applications', tenantId, error);
      return [];
    }

    return candidates
      .filter((candidate) => !appliedSlotIds.has(candidate.slot.id))
      .map((candidate) => toOpenSlotSummary(candidate.slot, candidate.durationMinutes));
  } catch (error) {
    logSafeError(logError, 'find_open_slots_flex', tenantId, error);
    return [];
  }
}
