import { type FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  effectiveSlotDuration,
  hasRefillLeadTime,
  isDuration,
  isScheduleDate,
  isScheduleDocumentId,
  isTenantId,
  REFILL_LEAD_MINUTES,
  refillTargetDate,
  type Menu,
  type ScheduledSlot,
  type StoredApplication,
  type StoredMenu,
} from '../data/types.js';
import { formatSlotTimeRange } from './store-admin.js';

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
    'listSlotsByDate' | 'getMenu' | 'listMenus' | 'listApplicationsByUser' | 'listApplicationsBySlot'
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
      eligibility.requiredDurationMinutes > durationMinutes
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
