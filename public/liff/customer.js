import {
  applicationStatusLabel,
  clearEl,
  createInlineConfirm,
  el,
  formatDateJa,
  formatSlotTimeRange,
  generateRequestKey,
  getWaitlistDateBounds,
  normalizeInlineText,
  registerView,
  renderBanner,
  shiftScheduleDate,
  visitTypeLabel,
  withSubmitLock,
} from './common.js';

const MAX_CUSTOMER_NAME_LENGTH = 100;
const MAX_FREE_TEXT_MENU_LENGTH = 200;

const FLEX_BAND_ORDER = [
  'weekday_morning',
  'weekday_afternoon',
  'weekday_evening',
  'holiday_morning',
  'holiday_afternoon',
  'holiday_evening',
];

const FLEX_BAND_LABELS = {
  weekday_morning: '平日 午前',
  weekday_afternoon: '平日 午後',
  weekday_evening: '平日 夜',
  holiday_morning: '土日祝 午前',
  holiday_afternoon: '土日祝 午後',
  holiday_evening: '土日祝 夜',
};

const FLEX_BAND_ROWS = [
  {
    dayType: 'weekday',
    dayLabel: '平日',
    cells: [
      { band: 'weekday_morning', timeLabel: '午前', timeRange: '〜12時' },
      { band: 'weekday_afternoon', timeLabel: '午後', timeRange: '12〜17時' },
      { band: 'weekday_evening', timeLabel: '夜', timeRange: '17時〜' },
    ],
  },
  {
    dayType: 'holiday',
    dayLabel: '土日祝',
    cells: [
      { band: 'holiday_morning', timeLabel: '午前', timeRange: '〜12時' },
      { band: 'holiday_afternoon', timeLabel: '午後', timeRange: '12〜17時' },
      { band: 'holiday_evening', timeLabel: '夜', timeRange: '17時〜' },
    ],
  },
];

const jstMonthDayFmt = new Intl.DateTimeFormat('en-US', {
  month: 'numeric',
  day: 'numeric',
  timeZone: 'Asia/Tokyo',
});

export function parseFlexQueryOptions(search = '', route = null) {
  if (route?.flexStop === true || route?.flex === 'stop') {
    return { flexStop: true, registerMode: 'flex' };
  }
  if (route?.flexStop === false) {
    return {
      flexStop: false,
      registerMode: route?.registerMode === 'flex' || route?.modeParam === 'flex' ? 'flex' : 'date',
    };
  }
  if (route?.registerMode === 'flex' || route?.modeParam === 'flex') {
    return { flexStop: false, registerMode: 'flex' };
  }
  if (route?.registerMode === 'date') {
    return { flexStop: false, registerMode: 'date' };
  }

  const params = new URLSearchParams(search || '');
  let flex = params.get('flex') || '';
  let modeParam = params.get('mode') || '';
  if (!flex && !modeParam && params.has('liff.state')) {
    const rawState = params.get('liff.state') || '';
    const queryPart = rawState.includes('?')
      ? rawState.slice(rawState.indexOf('?') + 1)
      : rawState.replace(/^\/+/, '');
    const stateParams = new URLSearchParams(queryPart);
    flex = stateParams.get('flex') || '';
    modeParam = stateParams.get('mode') || '';
  }

  return {
    flexStop: flex === 'stop',
    registerMode: modeParam === 'flex' ? 'flex' : 'date',
  };
}

function normalizeSelectedBands(rawBands) {
  if (!Array.isArray(rawBands)) return [];
  const validSet = new Set(rawBands.filter((band) => typeof band === 'string' && Object.prototype.hasOwnProperty.call(FLEX_BAND_LABELS, band)));
  return FLEX_BAND_ORDER.filter((band) => validSet.has(band));
}

function formatFlexBandLabels(flexWaitlist) {
  if (!flexWaitlist) return '';
  if (Array.isArray(flexWaitlist.bandLabels) && flexWaitlist.bandLabels.length > 0) {
    return flexWaitlist.bandLabels.join('・');
  }
  const bands = normalizeSelectedBands(flexWaitlist.bands);
  return bands.map((band) => FLEX_BAND_LABELS[band] || band).join('・');
}

function formatFlexExpiryLabel(flexWaitlist) {
  if (!flexWaitlist) return '';
  if (typeof flexWaitlist.expiresAtLabel === 'string' && flexWaitlist.expiresAtLabel.trim()) {
    return flexWaitlist.expiresAtLabel.trim();
  }
  if (typeof flexWaitlist.expiresAtDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(flexWaitlist.expiresAtDate)) {
    const [, m, d] = flexWaitlist.expiresAtDate.split('-');
    return `${Number(m)}/${Number(d)}`;
  }
  if (flexWaitlist.expiresAt) {
    const dt = new Date(flexWaitlist.expiresAt);
    if (Number.isFinite(dt.getTime())) {
      const parts = Object.fromEntries(jstMonthDayFmt.formatToParts(dt).map((p) => [p.type, p.value]));
      return `${Number(parts.month)}/${Number(parts.day)}`;
    }
  }
  return '60日後';
}

function buildFlexBandSelector({ initialBands = [], onChange } = {}) {
  const selected = new Set(normalizeSelectedBands(initialBands));
  const buttons = [];
  let locked = false;

  const getBands = () => FLEX_BAND_ORDER.filter((band) => selected.has(band));

  const syncButtons = () => {
    for (const btn of buttons) {
      const active = selected.has(btn.dataset.band);
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('selected', active);
      btn.disabled = locked;
    }
  };

  const rows = FLEX_BAND_ROWS.map((row) => {
    const cellNodes = row.cells.map((cell) => {
      const active = selected.has(cell.band);
      const btn = el(
        'button',
        {
          type: 'button',
          className: `flex-band-btn${active ? ' selected' : ''}`,
          'data-band': cell.band,
          'aria-pressed': String(active),
          'aria-label': `${row.dayLabel} ${cell.timeLabel}（${cell.timeRange}）`,
          onClick: () => {
            if (locked) return;
            if (selected.has(cell.band)) {
              selected.delete(cell.band);
            } else {
              selected.add(cell.band);
            }
            syncButtons();
            if (typeof onChange === 'function') {
              onChange(getBands());
            }
          },
        },
        el('span', { className: 'flex-band-time', textContent: cell.timeLabel }),
        el('span', { className: 'flex-band-range', textContent: cell.timeRange }),
      );
      buttons.push(btn);
      return btn;
    });

    return el(
      'div',
      { className: 'flex-band-row', role: 'group', 'aria-label': row.dayLabel },
      el('div', { className: 'flex-band-day', textContent: row.dayLabel }),
      el('div', { className: 'flex-band-cells' }, ...cellNodes),
    );
  });

  const node = el(
    'div',
    { className: 'form-group' },
    el('span', { className: 'form-label', textContent: 'ご希望の曜日・時間帯（複数選択可）' }),
    el('div', { className: 'flex-band-grid' }, ...rows),
    el('p', { className: 'form-help', textContent: 'タップで ON / OFF を切り替えられます（1 つ以上選択してください）。' }),
  );

  return {
    node,
    getBands,
    setDisabled(nextDisabled) {
      locked = Boolean(nextDisabled);
      syncButtons();
    },
    validate() {
      const bands = getBands();
      if (bands.length === 0) {
        return { ok: false, message: '曜日・時間帯を 1 つ以上選択してください。' };
      }
      return { ok: true, bands };
    },
  };
}

function extractActiveMenus(config) {
  const raw = Array.isArray(config?.menus)
    ? config.menus
    : (Array.isArray(config?.activeMenus) ? config.activeMenus : []);
  return raw.filter((menu) => menu && typeof menu.id === 'string' && menu.active !== false);
}

function hasAnyRegisteredMenus(config, activeMenus) {
  if (typeof config?.hasRegisteredMenus === 'boolean') {
    return config.hasRegisteredMenus;
  }
  return activeMenus.length > 0;
}

function resolveMenuName(menuId, activeMenus, fallbackName) {
  if (typeof fallbackName === 'string' && fallbackName.trim()) {
    return fallbackName.trim();
  }
  if (!menuId) return '';
  const found = activeMenus.find((m) => m.id === menuId);
  return found ? `${found.name}（${found.durationMinutes}分）` : '登録済みメニュー';
}

function isProfileCompatibleWithMenuMode(profile, activeMenus, storeHasMenus) {
  if (!profile) return false;
  if (!normalizeInlineText(profile.customerName)) return false;
  if (profile.visitType !== 'new' && profile.visitType !== 'returning') return false;
  if (storeHasMenus) {
    return Boolean(profile.menuId && activeMenus.some((m) => m.id === profile.menuId));
  }
  return Boolean(normalizeInlineText(profile.freeTextMenu));
}

function buildProfileSummaryCard(profile, activeMenus, storeHasMenus, { title = '保存済みプロフィール', onEdit } = {}) {
  const treatmentLabel = storeHasMenus
    ? resolveMenuName(profile.menuId, activeMenus, profile.menuName)
    : (normalizeInlineText(profile.freeTextMenu) || '未設定');

  const headerRow = el(
    'div',
    { className: 'list-item-header' },
    el('h2', { className: 'card-title', textContent: title }),
    onEdit
      ? el('button', {
          type: 'button',
          className: 'btn btn-sm btn-secondary',
          textContent: '変更',
          onClick: onEdit,
        })
      : null,
  );

  return el(
    'section',
    { className: 'card' },
    headerRow,
    el(
      'dl',
      { className: 'summary-dl' },
      el('dt', { textContent: 'お名前' }),
      el('dd', { textContent: profile.customerName || '未設定' }),
      el('dt', { textContent: 'ご来店区分' }),
      el('dd', { textContent: visitTypeLabel(profile.visitType) }),
      el('dt', { textContent: storeHasMenus ? 'メニュー' : '希望施術' }),
      el('dd', { textContent: treatmentLabel }),
    ),
  );
}

function buildProfileFields({ initialProfile, activeMenus, storeHasMenus }) {
  const state = {
    customerName: initialProfile?.customerName || '',
    visitType: initialProfile?.visitType === 'new' || initialProfile?.visitType === 'returning'
      ? initialProfile.visitType
      : 'returning',
    menuId: initialProfile?.menuId && activeMenus.some((m) => m.id === initialProfile.menuId)
      ? initialProfile.menuId
      : (activeMenus.length === 1 ? activeMenus[0].id : ''),
    freeTextMenu: initialProfile?.freeTextMenu || '',
  };

  const nameInput = el('input', {
    id: 'profile-customer-name',
    className: 'input',
    type: 'text',
    maxLength: MAX_CUSTOMER_NAME_LENGTH,
    placeholder: '例：山田 花子',
    value: state.customerName,
    autocomplete: 'name',
    onInput: (e) => {
      state.customerName = e.target.value;
    },
  });

  const visitButtons = [];
  const updateVisitButtons = () => {
    for (const btn of visitButtons) {
      const selected = btn.dataset.visitType === state.visitType;
      btn.setAttribute('aria-pressed', String(selected));
      btn.classList.toggle('selected', selected);
    }
  };
  for (const [value, label] of [
    ['new', '新規（はじめて）'],
    ['returning', '再来（2回目以降）'],
  ]) {
    const btn = el('button', {
      type: 'button',
      className: 'pill-btn',
      'data-visit-type': value,
      'aria-pressed': String(state.visitType === value),
      textContent: label,
      onClick: () => {
        state.visitType = value;
        updateVisitButtons();
      },
    });
    visitButtons.push(btn);
  }
  updateVisitButtons();

  let treatmentSection;
  if (storeHasMenus) {
    if (activeMenus.length === 0) {
      treatmentSection = renderBanner('warning', '現在受付中のメニューはありません。店舗からの案内をお待ちください。');
    } else {
      const menuCards = [];
      const updateMenuCards = () => {
        for (const card of menuCards) {
          const selected = card.dataset.menuId === state.menuId;
          card.setAttribute('aria-pressed', String(selected));
          card.classList.toggle('selected', selected);
        }
      };
      for (const menu of activeMenus) {
        const card = el(
          'button',
          {
            type: 'button',
            className: 'choice-card',
            'data-menu-id': menu.id,
            'aria-pressed': String(state.menuId === menu.id),
            onClick: () => {
              state.menuId = menu.id;
              updateMenuCards();
            },
          },
          el('span', { className: 'choice-title', textContent: menu.name }),
          el('span', { className: 'choice-meta', textContent: `${menu.durationMinutes}分` }),
        );
        menuCards.push(card);
      }
      updateMenuCards();

      treatmentSection = el(
        'div',
        { className: 'form-group' },
        el('span', { className: 'form-label', textContent: 'ご希望のメニュー（必須）' }),
        el('div', { className: 'choice-list' }, ...menuCards),
      );
    }
  } else {
    const freeTextInput = el('textarea', {
      id: 'profile-free-text',
      className: 'textarea',
      maxLength: MAX_FREE_TEXT_MENU_LENGTH,
      rows: 3,
      placeholder: '例：カットとカラー、前髪カット など',
      value: state.freeTextMenu,
      onInput: (e) => {
        state.freeTextMenu = e.target.value;
      },
    });
    treatmentSection = el(
      'div',
      { className: 'form-group' },
      el('label', { className: 'form-label', htmlFor: 'profile-free-text', textContent: 'ご希望の施術内容（必須・200文字以内）' }),
      freeTextInput,
    );
  }

  const container = el(
    'div',
    { className: 'list-stack' },
    el(
      'div',
      { className: 'form-group' },
      el('label', { className: 'form-label', htmlFor: 'profile-customer-name', textContent: 'お名前（必須）' }),
      nameInput,
      el('p', { className: 'form-help', textContent: '初回のみご入力ください。次回以降は自動で引き継がれます。' }),
    ),
    el(
      'div',
      { className: 'form-group' },
      el('span', { className: 'form-label', textContent: 'ご来店区分（必須）' }),
      el('div', { className: 'pill-grid' }, ...visitButtons),
    ),
    treatmentSection,
  );

  function validateAndBuildPayload() {
    const customerName = normalizeInlineText(state.customerName);
    if (customerName.length < 1 || customerName.length > MAX_CUSTOMER_NAME_LENGTH) {
      return { ok: false, message: 'お名前は 1〜100 文字で入力してください。' };
    }
    if (state.visitType !== 'new' && state.visitType !== 'returning') {
      return { ok: false, message: 'ご来店区分（新規または再来）を選択してください。' };
    }
    if (storeHasMenus) {
      if (activeMenus.length === 0) {
        return { ok: false, message: '現在受付中のメニューがないため登録できません。' };
      }
      if (!state.menuId || !activeMenus.some((m) => m.id === state.menuId)) {
        return { ok: false, message: 'ご希望のメニューを選択してください。' };
      }
      return {
        ok: true,
        payload: {
          customerName,
          visitType: state.visitType,
          menuId: state.menuId,
        },
      };
    }
    const freeTextMenu = normalizeInlineText(state.freeTextMenu);
    if (freeTextMenu.length < 1 || freeTextMenu.length > MAX_FREE_TEXT_MENU_LENGTH) {
      return { ok: false, message: 'ご希望の施術内容は 1〜200 文字で入力してください。' };
    }
    return {
      ok: true,
      payload: {
        customerName,
        visitType: state.visitType,
        freeTextMenu,
      },
    };
  }

  return { container, validateAndBuildPayload };
}

function buildDateSelector({ initialDate, bounds }) {
  let selectedDate = initialDate || bounds.min;
  const dateInput = el('input', {
    id: 'waitlist-target-date',
    className: 'input',
    type: 'date',
    min: bounds.min,
    max: bounds.max,
    value: selectedDate,
    onChange: (e) => {
      selectedDate = e.target.value;
      updateQuickPills();
    },
  });

  const quickOptions = [
    { label: '今日', value: bounds.min },
    { label: '明日', value: shiftScheduleDate(bounds.min, 1) },
    { label: '明後日', value: shiftScheduleDate(bounds.min, 2) },
  ];

  const quickButtons = [];
  const updateQuickPills = () => {
    for (const btn of quickButtons) {
      const active = btn.dataset.date === selectedDate;
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('selected', active);
    }
  };

  for (const opt of quickOptions) {
    const btn = el('button', {
      type: 'button',
      className: 'pill-btn',
      'data-date': opt.value,
      textContent: opt.label,
      onClick: () => {
        selectedDate = opt.value;
        dateInput.value = opt.value;
        updateQuickPills();
      },
    });
    quickButtons.push(btn);
  }
  updateQuickPills();

  const node = el(
    'div',
    { className: 'form-group' },
    el('label', { className: 'form-label', htmlFor: 'waitlist-target-date', textContent: 'ご希望日（本日から30日以内）' }),
    el('div', { className: 'pill-grid' }, ...quickButtons),
    dateInput,
    el('p', { className: 'form-help', textContent: `受付期間：${formatDateJa(bounds.min)} 〜 ${formatDateJa(bounds.max)}` }),
  );

  return {
    node,
    getDate: () => selectedDate,
    validate() {
      if (!selectedDate || !/^\d{4}-\d{2}-\d{2}$/.test(selectedDate)) {
        return { ok: false, message: 'ご希望日を選択してください。' };
      }
      if (selectedDate < bounds.min || selectedDate > bounds.max) {
        return { ok: false, message: 'ご希望日は本日から 30 日以内の日付を選択してください。' };
      }
      return { ok: true, targetDate: selectedDate };
    },
  };
}

function normalizeOpenSlots(rawSlots) {
  if (!Array.isArray(rawSlots)) return [];
  return rawSlots.filter((slot) => slot && typeof slot.slotId === 'string' && slot.slotId.trim().length > 0);
}

function buildApplyHref(slotId) {
  return `?view=apply&slotId=${encodeURIComponent(slotId)}`;
}

function buildOpenSlotsGuidance(
  openSlots,
  { targetDate, navigate, compact = false, heading, description } = {},
) {
  const validSlots = normalizeOpenSlots(openSlots);
  if (validSlots.length === 0) return null;

  const resolvedHeading = heading || 'この日に募集中の空き枠があります';
  const resolvedDescription = description || (targetDate
    ? `${formatDateJa(targetDate)} にすぐ応募できるキャンセル枠があります。`
    : 'すぐ応募できるキャンセル枠があります。');

  const slotItems = validSlots.map((slot) => {
    const slotId = slot.slotId.trim();
    const durationMinutes = Number.isInteger(slot.durationMinutes) && slot.durationMinutes > 0
      ? slot.durationMinutes
      : 30;
    const timeRange = formatSlotTimeRange(slot, durationMinutes);
    const applyHref = buildApplyHref(slotId);

    return el(
      'div',
      { className: 'open-slot-item', 'data-open-slot-id': slotId },
      el(
        'div',
        { className: 'open-slot-meta' },
        el('span', { className: 'open-slot-time', textContent: timeRange }),
        el('span', { className: 'open-slot-duration', textContent: `${durationMinutes}分` }),
      ),
      el('a', {
        className: 'btn btn-primary btn-sm btn-full open-slot-apply-btn',
        href: applyHref,
        textContent: 'この枠に応募する',
        onClick: (e) => {
          if (typeof navigate === 'function') {
            e.preventDefault();
            navigate({ mode: 'customer', view: 'apply', slotId });
          }
        },
      }),
    );
  });

  if (compact) {
    return el(
      'div',
      { className: 'open-slots-panel', role: 'region', 'aria-label': resolvedHeading },
      el('p', { className: 'open-slots-heading', textContent: resolvedHeading }),
      el('div', { className: 'open-slots-list' }, ...slotItems),
    );
  }

  return el(
    'section',
    { className: 'card open-slots-card', role: 'region', 'aria-label': resolvedHeading },
    el('h2', { className: 'card-title open-slots-title', textContent: resolvedHeading }),
    el('p', {
      className: 'card-desc',
      textContent: resolvedDescription,
    }),
    el('div', { className: 'open-slots-list' }, ...slotItems),
  );
}

function renderHeader(root, { title, subtitle }) {
  root.appendChild(
    el(
      'header',
      { className: 'app-header' },
      el(
        'div',
        { className: 'app-header-inner' },
        el(
          'div',
          null,
          el('h1', { className: 'app-title', textContent: title }),
          subtitle ? el('p', { className: 'app-subtitle', textContent: subtitle }) : null,
        ),
      ),
    ),
  );
}

async function mountCustomerTabs(ctx, activeTab, initialRegisterMode = 'date') {
  const { root, api, navigate } = ctx;
  const [config, me] = await Promise.all([
    api.get('/config', { auth: false }),
    api.get('/me'),
  ]);

  const activeMenus = extractActiveMenus(config);
  const storeHasMenus = hasAnyRegisteredMenus(config, activeMenus);

  let currentTab = activeTab === 'manage' ? 'manage' : 'register';
  let registerMode = initialRegisterMode === 'flex' ? 'flex' : 'date';
  let currentProfile = me?.profile || null;
  let currentWaitlists = Array.isArray(me?.waitlists) ? me.waitlists : [];
  let currentFlexWaitlist = me?.flexWaitlist || null;
  let currentFlexOpenSlots = normalizeOpenSlots(me?.flexOpenSlots);
  let editingProfile = false;
  let bannerState = null;
  let recentRegistration = null;
  let recentFlexRegistration = null;
  let manageRefreshToken = 0;
  let stateVersion = 0;
  let latestMeSeq = 0;
  let flexSubmitSeq = 0;
  let activeFlexSubmitSeq = 0;
  let latestFlexMutationSeq = 0;
  let latestProfileMutationSeq = 0;
  let activeFlexMutationOps = 0;
  let activeFlexControls = null;
  let manageTabBtnNode = null;
  let manageDynamicUpdater = null;
  let flexConflictPending = false;
  let conflictRefreshed = false;

  const replaceUrl = (query) => {
    if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
      history.replaceState(null, '', query);
    }
  };

  const captureFlexCas = (flex) => {
    if (!flex) {
      return { requireAbsent: true, requireExisting: false };
    }
    return {
      requireAbsent: false,
      requireExisting: true,
      ...(Number.isInteger(flex.version) && flex.version >= 1 ? { expectedVersion: flex.version } : {}),
      ...(typeof flex.revisionToken === 'string' && flex.revisionToken.trim()
        ? { expectedRevisionToken: flex.revisionToken.trim() }
        : {}),
      ...(typeof flex.updatedAt === 'string' && flex.updatedAt.trim()
        ? { expectedUpdatedAt: flex.updatedAt.trim() }
        : {}),
    };
  };

  const captureProfileCas = (profile) => {
    if (!profile) {
      return {
        requireProfileAbsent: true,
        expectedProfileRevisionToken: null,
      };
    }
    return {
      requireProfileAbsent: false,
      ...(typeof profile.revisionToken === 'string' && profile.revisionToken.trim()
        ? { expectedProfileRevisionToken: profile.revisionToken.trim() }
        : {}),
      ...(typeof profile.updatedAt === 'string' && profile.updatedAt.trim()
        ? { expectedProfileUpdatedAt: profile.updatedAt.trim() }
        : {}),
    };
  };

  const buildFlexPutPayload = ({ bands, profile = null, flexCas = null, profileCas = null }) => {
    const payload = { bands };
    if (profile) {
      payload.profile = profile;
      if (profileCas) {
        if (profileCas.requireProfileAbsent) {
          payload.requireProfileAbsent = true;
          payload.expectedProfileRevisionToken = null;
        } else {
          if (typeof profileCas.expectedProfileRevisionToken === 'string' && profileCas.expectedProfileRevisionToken) {
            payload.expectedProfileRevisionToken = profileCas.expectedProfileRevisionToken;
          }
          if (typeof profileCas.expectedProfileUpdatedAt === 'string' && profileCas.expectedProfileUpdatedAt) {
            payload.expectedProfileUpdatedAt = profileCas.expectedProfileUpdatedAt;
          }
        }
      }
    }
    if (flexCas) {
      if (flexCas.requireAbsent) {
        payload.requireAbsent = true;
      } else if (flexCas.requireExisting) {
        payload.requireExisting = true;
        if (Number.isInteger(flexCas.expectedVersion) && flexCas.expectedVersion >= 1) {
          payload.expectedVersion = flexCas.expectedVersion;
        }
        if (typeof flexCas.expectedRevisionToken === 'string' && flexCas.expectedRevisionToken) {
          payload.expectedRevisionToken = flexCas.expectedRevisionToken;
        }
        if (typeof flexCas.expectedUpdatedAt === 'string' && flexCas.expectedUpdatedAt) {
          payload.expectedUpdatedAt = flexCas.expectedUpdatedAt;
        }
      }
    }
    return payload;
  };

  const getActiveWaitlists = () => currentWaitlists
    .filter((w) => !w.status || w.status === 'waiting')
    .slice()
    .sort((a, b) => String(a.targetDate || '').localeCompare(String(b.targetDate || '')));

  const updateManageTabBadge = () => {
    if (!manageTabBtnNode) return;
    const totalManageCount = getActiveWaitlists().length + (currentFlexWaitlist ? 1 : 0);
    clearEl(manageTabBtnNode);
    manageTabBtnNode.appendChild(document.createTextNode('確認・解除'));
    if (totalManageCount > 0) {
      manageTabBtnNode.appendChild(el('span', { className: 'tab-count', textContent: String(totalManageCount) }));
    }
  };

  const applySoftRefreshView = () => {
    if (editingProfile || flexConflictPending) {
      updateManageTabBadge();
      if (currentTab === 'manage' && typeof manageDynamicUpdater === 'function') {
        manageDynamicUpdater();
      }
      return;
    }
    render();
  };

  const markMutationStart = () => {
    stateVersion += 1;
    manageRefreshToken += 1;
  };

  const beginFlexMutation = () => {
    markMutationStart();
    latestFlexMutationSeq += 1;
    return latestFlexMutationSeq;
  };

  const beginProfileMutation = () => {
    markMutationStart();
    latestProfileMutationSeq += 1;
    return latestProfileMutationSeq;
  };

  const isFlexSubmitLocked = () => activeFlexSubmitSeq !== 0 || activeFlexMutationOps > 0;

  const syncActiveFlexControls = () => {
    if (activeFlexControls) {
      activeFlexControls.setDisabled(isFlexSubmitLocked());
      activeFlexControls.syncSubmitState();
    }
  };

  const registerFlexControls = (controls) => {
    activeFlexControls = controls;
    syncActiveFlexControls();
  };

  const beginFlexSubmit = () => {
    const seq = ++flexSubmitSeq;
    activeFlexSubmitSeq = seq;
    syncActiveFlexControls();
    return seq;
  };

  const endFlexSubmit = (seq) => {
    if (activeFlexSubmitSeq !== seq) return;
    activeFlexSubmitSeq = 0;
    syncActiveFlexControls();
  };

  const beginFlexMutationOp = () => {
    activeFlexMutationOps += 1;
    syncActiveFlexControls();
  };

  const endFlexMutationOp = () => {
    if (activeFlexMutationOps > 0) activeFlexMutationOps -= 1;
    syncActiveFlexControls();
  };

  const refreshMe = async () => {
    const requestSeq = ++latestMeSeq;
    const expectedVersion = stateVersion;
    const latest = await api.get('/me');
    if (requestSeq !== latestMeSeq || expectedVersion !== stateVersion) {
      return false;
    }
    currentProfile = latest?.profile || null;
    currentWaitlists = Array.isArray(latest?.waitlists) ? latest.waitlists : [];
    currentFlexWaitlist = latest?.flexWaitlist || null;
    currentFlexOpenSlots = normalizeOpenSlots(latest?.flexOpenSlots);
    return true;
  };

  const trySoftRefreshMe = async () => {
    try {
      return await refreshMe();
    } catch {
      return false;
    }
  };

  const scheduleSoftRefreshAndRender = () => {
    void trySoftRefreshMe().then((refreshed) => {
      if (refreshed) {
        applySoftRefreshView();
      }
    });
  };

  const openManageTab = () => {
    currentTab = 'manage';
    bannerState = null;
    recentRegistration = null;
    recentFlexRegistration = null;
    editingProfile = false;
    flexConflictPending = false;
    conflictRefreshed = false;
    replaceUrl('?tab=manage');
    render();

    const token = ++manageRefreshToken;
    const expectedVersion = stateVersion;
    void refreshMe()
      .then((applied) => {
        if (!applied || token !== manageRefreshToken || expectedVersion !== stateVersion || currentTab !== 'manage') {
          return;
        }
        applySoftRefreshView();
      })
      .catch(() => {
        if (token !== manageRefreshToken || expectedVersion !== stateVersion || currentTab !== 'manage') {
          return;
        }
        bannerState = {
          type: 'warning',
          message: '最新情報の再取得に失敗しました。しばらくしてから再度お試しください。',
        };
        if (!editingProfile) {
          render();
        }
      });
  };

  const render = () => {
    activeFlexControls = null;
    manageTabBtnNode = null;
    manageDynamicUpdater = null;
    clearEl(root);

    const activeWaitlists = getActiveWaitlists();
    const totalManageCount = activeWaitlists.length + (currentFlexWaitlist ? 1 : 0);

    renderHeader(root, {
      title: 'キャンセル待ち',
      subtitle: '空きが出たら LINE でお知らせします',
    });

    const main = el('main', { className: 'container' });

    manageTabBtnNode = el(
      'button',
      {
        type: 'button',
        role: 'tab',
        className: `tab-btn${currentTab === 'manage' ? ' active' : ''}`,
        'aria-selected': String(currentTab === 'manage'),
        onClick: openManageTab,
      },
      '確認・解除',
      totalManageCount > 0 ? el('span', { className: 'tab-count', textContent: String(totalManageCount) }) : null,
    );

    const tabBar = el(
      'nav',
      { className: 'tabs', role: 'tablist', 'aria-label': 'お客さまメニュー' },
      el('button', {
        type: 'button',
        role: 'tab',
        className: `tab-btn${currentTab === 'register' ? ' active' : ''}`,
        'aria-selected': String(currentTab === 'register'),
        textContent: 'キャンセル待ち登録',
        onClick: () => {
          manageRefreshToken += 1;
          currentTab = 'register';
          bannerState = null;
          recentRegistration = null;
          recentFlexRegistration = null;
          editingProfile = false;
          flexConflictPending = false;
          conflictRefreshed = false;
          replaceUrl(registerMode === 'flex' ? '?tab=register&mode=flex' : '?tab=register');
          render();
        },
      }),
      manageTabBtnNode,
    );
    main.appendChild(tabBar);

    if (bannerState) {
      main.appendChild(renderBanner(bannerState.type, bannerState.message));
    }

    if (currentTab === 'register') {
      renderRegisterTab(main, {
        api,
        navigate,
        activeMenus,
        storeHasMenus,
        registerMode,
        currentProfile,
        currentFlexWaitlist,
        editingProfile,
        recentRegistration,
        recentFlexRegistration,
        getFlexSubmitting: isFlexSubmitLocked,
        getLatestFlexMutationSeq: () => latestFlexMutationSeq,
        getProfileMutationSeq: () => latestProfileMutationSeq,
        beginFlexSubmit,
        endFlexSubmit,
        registerFlexControls,
        markMutationStart,
        beginFlexMutation,
        beginProfileMutation,
        captureFlexCas,
        captureProfileCas,
        buildFlexPutPayload,
        onFlexWaitlistConflict: (message) => {
          flexConflictPending = true;
          conflictRefreshed = false;
          bannerState = {
            type: 'error',
            message: message || '別の操作で内容が更新または解除されました。最新状態を確認してからやり直してください。',
          };
          void trySoftRefreshMe().then((refreshed) => {
            if (!refreshed) return;
            conflictRefreshed = true;
            updateManageTabBadge();
            if (currentTab === 'manage' && typeof manageDynamicUpdater === 'function') {
              manageDynamicUpdater();
            }
          });
        },
        onReloadLatestFlexForm: () => {
          flexConflictPending = false;
          bannerState = null;
          recentRegistration = null;
          recentFlexRegistration = null;
          const needsRefresh = !conflictRefreshed;
          conflictRefreshed = false;
          render();
          if (needsRefresh) {
            scheduleSoftRefreshAndRender();
          }
        },
        setRegisterMode: (nextMode) => {
          registerMode = nextMode === 'flex' ? 'flex' : 'date';
          bannerState = null;
          recentRegistration = null;
          recentFlexRegistration = null;
          flexConflictPending = false;
          conflictRefreshed = false;
          replaceUrl(registerMode === 'flex' ? '?tab=register&mode=flex' : '?tab=register');
          render();
        },
        setEditingProfile: (val) => {
          editingProfile = val;
          flexConflictPending = false;
          conflictRefreshed = false;
          if (val) {
            recentRegistration = null;
            recentFlexRegistration = null;
          }
          render();
        },
        setBanner: (next) => {
          bannerState = next;
          recentRegistration = null;
          recentFlexRegistration = null;
          render();
        },
        onProfileSaved: (saved, { showBannerMessage = null, refreshAfter = false, profileMutationSeq = null } = {}) => {
          if (profileMutationSeq !== null && profileMutationSeq !== latestProfileMutationSeq) {
            return;
          }
          stateVersion += 1;
          currentProfile = saved;
          editingProfile = false;
          currentFlexOpenSlots = [];
          recentRegistration = null;
          recentFlexRegistration = null;
          if (showBannerMessage) {
            bannerState = { type: 'success', message: showBannerMessage };
          }
          if (showBannerMessage || currentTab === 'manage') {
            render();
          }
          if (refreshAfter) {
            scheduleSoftRefreshAndRender();
          }
        },
        onWaitlistRegistered: (targetDate, registeredOpenSlots, createdWaitlist = null) => {
          stateVersion += 1;
          const normalizedOpenSlots = normalizeOpenSlots(registeredOpenSlots);
          if (createdWaitlist && typeof createdWaitlist.id === 'string') {
            const existingIdx = currentWaitlists.findIndex((w) => w.id === createdWaitlist.id);
            const nextEntry = { ...createdWaitlist, openSlots: normalizedOpenSlots };
            if (existingIdx >= 0) {
              currentWaitlists = currentWaitlists.map((w, idx) => (idx === existingIdx ? nextEntry : w));
            } else {
              currentWaitlists = [...currentWaitlists, nextEntry];
            }
          }
          recentRegistration = normalizedOpenSlots.length > 0
            ? { targetDate, openSlots: normalizedOpenSlots }
            : null;
          recentFlexRegistration = null;
          bannerState = {
            type: 'success',
            message: `${formatDateJa(targetDate)} のキャンセル待ちを登録しました。空きが出たら LINE でお知らせします。`,
          };
          render();
          scheduleSoftRefreshAndRender();
        },
        onFlexWaitlistSaved: (
          savedFlex,
          savedOpenSlots,
          savedProfile = null,
          mutationSeq = null,
          profileMutationSeq = null,
          profileMutationSeqAtStart = null,
        ) => {
          if (mutationSeq !== null && mutationSeq !== latestFlexMutationSeq) {
            return;
          }
          stateVersion += 1;
          const profileStale = savedProfile !== null
            ? (profileMutationSeq !== null && profileMutationSeq !== latestProfileMutationSeq)
            : (profileMutationSeqAtStart !== null && profileMutationSeqAtStart !== latestProfileMutationSeq);
          if (savedProfile && !profileStale) {
            currentProfile = savedProfile;
            editingProfile = false;
          }
          if (savedFlex) {
            currentFlexWaitlist = savedFlex;
          }
          const effectiveOpenSlots = profileStale
            ? []
            : normalizeOpenSlots(savedOpenSlots);
          currentFlexOpenSlots = effectiveOpenSlots;
          const effectiveFlex = savedFlex || currentFlexWaitlist;
          recentRegistration = null;
          recentFlexRegistration = effectiveOpenSlots.length > 0
            ? { openSlots: effectiveOpenSlots }
            : null;
          const bandSummary = formatFlexBandLabels(effectiveFlex);
          const expiryLabel = formatFlexExpiryLabel(effectiveFlex);
          bannerState = {
            type: 'success',
            message: bandSummary
              ? `ゆる登録を保存しました（${bandSummary}・${expiryLabel} まで）。空きが出たら LINE でお知らせします。`
              : 'ゆる登録を保存しました。空きが出たら LINE でお知らせします。',
          };
          flexConflictPending = false;
          conflictRefreshed = false;
          applySoftRefreshView();
          scheduleSoftRefreshAndRender();
        },
        onOpenManage: openManageTab,
      });
    } else {
      renderManageTab(main, {
        api,
        navigate,
        activeMenus,
        storeHasMenus,
        currentProfile,
        getDynamicState: () => ({
          activeWaitlists: getActiveWaitlists(),
          currentFlexWaitlist,
          currentFlexOpenSlots,
        }),
        registerDynamicUpdater: (fn) => {
          manageDynamicUpdater = fn;
        },
        editingProfile,
        isFlexBusy: isFlexSubmitLocked,
        beginFlexMutationOp,
        endFlexMutationOp,
        markMutationStart,
        beginFlexMutation,
        beginProfileMutation,
        setEditingProfile: (val) => {
          editingProfile = val;
          render();
        },
        setBanner: (next) => {
          bannerState = next;
          render();
        },
        onProfileSaved: (saved, profileMutationSeq = null) => {
          if (profileMutationSeq !== null && profileMutationSeq !== latestProfileMutationSeq) {
            return;
          }
          stateVersion += 1;
          currentProfile = saved;
          editingProfile = false;
          currentFlexOpenSlots = [];
          recentRegistration = null;
          recentFlexRegistration = null;
          bannerState = { type: 'success', message: 'プロフィールを更新しました。' };
          render();
          scheduleSoftRefreshAndRender();
        },
        onWaitlistCancelled: (cancelledId) => {
          stateVersion += 1;
          if (cancelledId) {
            currentWaitlists = currentWaitlists.filter((w) => w.id !== cancelledId);
          }
          bannerState = { type: 'success', message: 'キャンセル待ちを解除しました。' };
          render();
          scheduleSoftRefreshAndRender();
        },
        onFlexWaitlistExtended: (extendedFlex, mutationSeq = null) => {
          if (mutationSeq !== null && mutationSeq !== latestFlexMutationSeq) {
            return;
          }
          stateVersion += 1;
          if (extendedFlex) {
            currentFlexWaitlist = extendedFlex;
          }
          const expiryLabel = formatFlexExpiryLabel(extendedFlex || currentFlexWaitlist);
          bannerState = {
            type: 'success',
            message: `ゆる登録の有効期限を ${expiryLabel} まで延長しました。`,
          };
          render();
          scheduleSoftRefreshAndRender();
        },
        onFlexWaitlistDeleted: (mutationSeq = null) => {
          if (mutationSeq !== null && mutationSeq !== latestFlexMutationSeq) {
            return;
          }
          stateVersion += 1;
          currentFlexWaitlist = null;
          currentFlexOpenSlots = [];
          bannerState = { type: 'success', message: 'ゆる登録を解除しました。' };
          render();
          scheduleSoftRefreshAndRender();
        },
        onEditFlexBands: () => {
          manageRefreshToken += 1;
          currentTab = 'register';
          registerMode = 'flex';
          bannerState = null;
          recentRegistration = null;
          recentFlexRegistration = null;
          editingProfile = false;
          flexConflictPending = false;
          conflictRefreshed = false;
          replaceUrl('?tab=register&mode=flex');
          render();
        },
        onOpenRegister: (targetMode = 'date') => {
          manageRefreshToken += 1;
          currentTab = 'register';
          registerMode = targetMode === 'flex' ? 'flex' : 'date';
          bannerState = null;
          recentRegistration = null;
          recentFlexRegistration = null;
          flexConflictPending = false;
          conflictRefreshed = false;
          replaceUrl(registerMode === 'flex' ? '?tab=register&mode=flex' : '?tab=register');
          render();
        },
      });
    }

    root.appendChild(main);
  };

  render();
}

function buildRegisterModeSwitcher(registerMode, onSelectMode) {
  return el(
    'div',
    { className: 'mode-switch', role: 'tablist', 'aria-label': '待ち方の切替' },
    el(
      'button',
      {
        type: 'button',
        role: 'tab',
        className: `mode-switch-btn${registerMode === 'date' ? ' active' : ''}`,
        'data-register-mode': 'date',
        'aria-selected': String(registerMode === 'date'),
        onClick: () => {
          if (registerMode !== 'date') onSelectMode('date');
        },
      },
      el('span', { className: 'mode-switch-title', textContent: '日付で待つ' }),
      el('span', { className: 'mode-switch-sub', textContent: '（今まで通り）' }),
    ),
    el(
      'button',
      {
        type: 'button',
        role: 'tab',
        className: `mode-switch-btn${registerMode === 'flex' ? ' active' : ''}`,
        'data-register-mode': 'flex',
        'aria-selected': String(registerMode === 'flex'),
        onClick: () => {
          if (registerMode !== 'flex') onSelectMode('flex');
        },
      },
      el('span', { className: 'mode-switch-title', textContent: '曜日・時間帯でゆるく待つ' }),
      el('span', { className: 'mode-switch-sub', textContent: '日付を決めずに待つ' }),
    ),
  );
}

function renderRegisterTab(main, opts) {
  const {
    api,
    navigate,
    activeMenus,
    storeHasMenus,
    registerMode,
    currentProfile,
    currentFlexWaitlist,
    editingProfile,
    recentRegistration,
    recentFlexRegistration,
    getFlexSubmitting,
    getLatestFlexMutationSeq,
    getProfileMutationSeq,
    beginFlexSubmit,
    endFlexSubmit,
    registerFlexControls,
    markMutationStart,
    beginFlexMutation,
    beginProfileMutation,
    captureFlexCas,
    captureProfileCas,
    buildFlexPutPayload,
    onFlexWaitlistConflict,
    onReloadLatestFlexForm,
    setRegisterMode,
    setEditingProfile,
    setBanner,
    onProfileSaved,
    onWaitlistRegistered,
    onFlexWaitlistSaved,
    onOpenManage,
  } = opts;

  const bounds = getWaitlistDateBounds();
  const profileValid = isProfileCompatibleWithMenuMode(currentProfile, activeMenus, storeHasMenus);
  const needsProfileRepair = Boolean(currentProfile && !profileValid);
  const showProfileForm = !currentProfile || editingProfile || needsProfileRepair;

  if (storeHasMenus && activeMenus.length === 0) {
    main.appendChild(
      el(
        'section',
        { className: 'card' },
        el('h2', { className: 'card-title', textContent: 'キャンセル待ち登録' }),
        renderBanner('warning', '現在受付中のメニューはありません。受付再開までしばらくお待ちください。'),
      ),
    );
    return;
  }

  if (!editingProfile) {
    main.appendChild(buildRegisterModeSwitcher(registerMode, setRegisterMode));
  }

  if (showProfileForm) {
    const profileForm = buildProfileFields({
      initialProfile: currentProfile,
      activeMenus,
      storeHasMenus,
    });
    const isFirstTime = !currentProfile;
    const isFlexInitial = (isFirstTime || needsProfileRepair) && !editingProfile && registerMode === 'flex';
    const editingFlexCas = isFlexInitial ? captureFlexCas(currentFlexWaitlist) : null;
    const editingProfileCas = isFlexInitial ? captureProfileCas(currentProfile) : null;
    const dateSelector = isFirstTime && registerMode === 'date'
      ? buildDateSelector({ initialDate: bounds.min, bounds })
      : null;
    const errorBox = el('div');

    const submitBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary btn-full',
      textContent: isFlexInitial
        ? 'この内容で待つ'
        : (isFirstTime ? 'この内容でキャンセル待ちを登録' : 'プロフィールを保存する'),
    });

    let flexSelector = null;
    const syncFlexSubmitState = () => {
      if (flexSelector) {
        submitBtn.disabled = getFlexSubmitting() || flexSelector.getBands().length === 0;
      }
    };

    flexSelector = isFlexInitial
      ? buildFlexBandSelector({
          initialBands: currentFlexWaitlist?.bands || [],
          onChange: () => {
            syncFlexSubmitState();
          },
        })
      : null;

    if (flexSelector) {
      registerFlexControls({
        setDisabled: (disabled) => flexSelector.setDisabled(disabled),
        syncSubmitState: syncFlexSubmitState,
      });
    }

    const form = el(
      'form',
      {
        className: 'card',
        noValidate: true,
        onSubmit: (e) => {
          e.preventDefault();
          if (isFlexInitial && getFlexSubmitting()) return;
          void withSubmitLock(submitBtn, async () => {
            const submitSeq = isFlexInitial ? beginFlexSubmit() : 0;
            try {
              clearEl(errorBox);
              const validatedProfile = profileForm.validateAndBuildPayload();
              if (!validatedProfile.ok) {
                errorBox.appendChild(renderBanner('error', validatedProfile.message));
                return;
              }
              if (isFlexInitial && flexSelector) {
                const validatedBands = flexSelector.validate();
                if (!validatedBands.ok) {
                  errorBox.appendChild(renderBanner('error', validatedBands.message));
                  return;
                }
                const mutationSeq = beginFlexMutation();
                const profileMutationSeq = beginProfileMutation();
                const putPayload = buildFlexPutPayload({
                  bands: validatedBands.bands,
                  profile: validatedProfile.payload,
                  flexCas: editingFlexCas,
                  profileCas: editingProfileCas,
                });
                try {
                  const res = await api.put('/flex-waitlist', putPayload);
                  const savedProfile = res?.profile || validatedProfile.payload;
                  endFlexSubmit(submitSeq);
                  onFlexWaitlistSaved(
                    res?.flexWaitlist,
                    res?.openSlots,
                    savedProfile,
                    mutationSeq,
                    profileMutationSeq,
                  );
                } catch (err) {
                  if (mutationSeq !== getLatestFlexMutationSeq()) {
                    return;
                  }
                  const isConflict =
                    err?.status === 409 ||
                    err?.code === 'flex_waitlist_conflict' ||
                    err?.code === 'profile_conflict';
                  const errMsg = isConflict
                    ? (err instanceof Error && err.message
                      ? err.message
                      : '別の操作で内容が更新または解除されました。最新状態を確認してからやり直してください。')
                    : (err instanceof Error ? err.message : '保存に失敗しました。');
                  errorBox.appendChild(renderBanner('error', errMsg));
                  if (isConflict) {
                    errorBox.appendChild(
                      el('button', {
                        type: 'button',
                        className: 'btn btn-secondary btn-full',
                        'data-flex-reload': 'true',
                        textContent: '最新の状態でやり直す',
                        onClick: onReloadLatestFlexForm,
                      }),
                    );
                    onFlexWaitlistConflict(errMsg);
                  }
                }
                return;
              }

              let targetDate = null;
              if (isFirstTime && dateSelector) {
                const validatedDate = dateSelector.validate();
                if (!validatedDate.ok) {
                  errorBox.appendChild(renderBanner('error', validatedDate.message));
                  return;
                }
                targetDate = validatedDate.targetDate;
              }

              const profileMutationSeq = beginProfileMutation();
              try {
                const savedRes = await api.put('/profile', validatedProfile.payload);
                const savedProfile = savedRes?.profile || savedRes || validatedProfile.payload;

                if (isFirstTime && targetDate) {
                  onProfileSaved(savedProfile, { refreshAfter: false, profileMutationSeq });
                  const regRes = await api.post('/waitlists', { targetDate });
                  onWaitlistRegistered(targetDate, regRes?.openSlots, regRes?.waitlist);
                } else {
                  onProfileSaved(savedProfile, {
                    showBannerMessage: registerMode === 'flex'
                      ? 'プロフィールを保存しました。曜日・時間帯を選択して登録できます。'
                      : 'プロフィールを保存しました。ご希望日を選択して登録できます。',
                    refreshAfter: true,
                    profileMutationSeq,
                  });
                }
              } catch (err) {
                errorBox.appendChild(renderBanner('error', err instanceof Error ? err.message : '保存に失敗しました。'));
              }
            } finally {
              if (isFlexInitial) {
                endFlexSubmit(submitSeq);
              }
            }
          }).finally(() => {
            syncFlexSubmitState();
          });
        },
      },
      el('h2', {
        className: 'card-title',
        textContent: isFlexInitial
          ? (isFirstTime ? '初回登録（プロフィール＆曜日・時間帯）' : 'プロフィール再確認＆曜日・時間帯')
          : (isFirstTime ? '初回登録（プロフィール＆ご希望日）' : 'プロフィールを変更'),
      }),
      needsProfileRepair
        ? renderBanner('warning', '店舗のメニュー設定が更新されました。お手数ですが内容を再確認して保存してください。')
        : null,
      errorBox,
      profileForm.container,
      dateSelector ? el('hr', { className: 'divider' }) : null,
      dateSelector ? dateSelector.node : null,
      flexSelector ? el('hr', { className: 'divider' }) : null,
      flexSelector ? flexSelector.node : null,
      flexSelector
        ? el('p', { className: 'flex-expiry-note', textContent: '有効期限：60日後まで（期限が来ると自動で終了します）' })
        : null,
      submitBtn,
      !isFirstTime && !needsProfileRepair
        ? el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-full',
            textContent: 'キャンセル',
            onClick: () => setEditingProfile(false),
          })
        : null,
    );

    main.appendChild(form);
    return;
  }

  if (registerMode === 'flex') {
    if (recentFlexRegistration && recentFlexRegistration.openSlots.length > 0) {
      const openSlotsCard = buildOpenSlotsGuidance(recentFlexRegistration.openSlots, {
        navigate,
        heading: '条件に合う募集中の空き枠があります',
        description: 'ゆる登録の条件に合う、すぐ応募できるキャンセル枠があります。',
      });
      if (openSlotsCard) {
        main.appendChild(openSlotsCard);
      }
    }

    main.appendChild(
      buildProfileSummaryCard(currentProfile, activeMenus, storeHasMenus, {
        title: 'ご登録プロフィール',
        onEdit: () => setEditingProfile(true),
      }),
    );

    const errorBox = el('div');
    const editingFlexCas = captureFlexCas(currentFlexWaitlist);
    const initialBands = currentFlexWaitlist?.bands || [];
    const submitBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary btn-full',
      textContent: 'この内容で待つ',
      disabled: getFlexSubmitting() || initialBands.length === 0,
    });
    let flexSelector = null;
    const syncFlexSubmitState = () => {
      submitBtn.disabled = getFlexSubmitting() || !flexSelector || flexSelector.getBands().length === 0;
    };
    flexSelector = buildFlexBandSelector({
      initialBands,
      onChange: () => {
        syncFlexSubmitState();
      },
    });
    registerFlexControls({
      setDisabled: (disabled) => flexSelector.setDisabled(disabled),
      syncSubmitState: syncFlexSubmitState,
    });

    const expiryNoteText = currentFlexWaitlist
      ? `有効期限：60日後まで（現在の期限：${formatFlexExpiryLabel(currentFlexWaitlist)} まで・保存すると今日から60日後に更新されます）`
      : '有効期限：60日後まで（期限が来ると自動で終了します）';

    main.appendChild(
      el(
        'form',
        {
          className: 'card',
          noValidate: true,
          onSubmit: (e) => {
            e.preventDefault();
            if (getFlexSubmitting()) return;
            void withSubmitLock(submitBtn, async () => {
              const submitSeq = beginFlexSubmit();
              try {
                clearEl(errorBox);
                const validated = flexSelector.validate();
                if (!validated.ok) {
                  errorBox.appendChild(renderBanner('error', validated.message));
                  return;
                }
                const mutationSeq = beginFlexMutation();
                const profileMutationSeqAtStart = getProfileMutationSeq();
                const putPayload = buildFlexPutPayload({
                  bands: validated.bands,
                  flexCas: editingFlexCas,
                });
                try {
                  const res = await api.put('/flex-waitlist', putPayload);
                  endFlexSubmit(submitSeq);
                  onFlexWaitlistSaved(
                    res?.flexWaitlist,
                    res?.openSlots,
                    null,
                    mutationSeq,
                    null,
                    profileMutationSeqAtStart,
                  );
                } catch (err) {
                  if (mutationSeq !== getLatestFlexMutationSeq()) {
                    return;
                  }
                  const isConflict =
                    err?.status === 409 ||
                    err?.code === 'flex_waitlist_conflict' ||
                    err?.code === 'profile_conflict';
                  const errMsg = isConflict
                    ? (err instanceof Error && err.message
                      ? err.message
                      : '別の操作で内容が更新または解除されました。最新状態を確認してからやり直してください。')
                    : (err instanceof Error ? err.message : '登録に失敗しました。');
                  errorBox.appendChild(renderBanner('error', errMsg));
                  if (isConflict) {
                    errorBox.appendChild(
                      el('button', {
                        type: 'button',
                        className: 'btn btn-secondary btn-full',
                        'data-flex-reload': 'true',
                        textContent: '最新の状態でやり直す',
                        onClick: onReloadLatestFlexForm,
                      }),
                    );
                    onFlexWaitlistConflict(errMsg);
                  }
                }
              } finally {
                endFlexSubmit(submitSeq);
              }
            }).finally(() => {
              syncFlexSubmitState();
            });
          },
        },
        el('h2', { className: 'card-title', textContent: '曜日・時間帯でゆるく待つ' }),
        el('p', {
          className: 'card-desc',
          textContent: '日付を決めずに、ご都合のよい曜日・時間帯に空きが出たら LINE でお知らせします。',
        }),
        errorBox,
        flexSelector.node,
        el('p', { className: 'flex-expiry-note', textContent: expiryNoteText }),
        submitBtn,
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-full',
          textContent: '登録済みのキャンセル待ちを確認',
          onClick: onOpenManage,
        }),
      ),
    );
    return;
  }

  // Returning user with valid saved profile (date mode): show open slots card (if just registered), summary + quick date registration.
  if (recentRegistration && recentRegistration.openSlots.length > 0) {
    const openSlotsCard = buildOpenSlotsGuidance(recentRegistration.openSlots, {
      targetDate: recentRegistration.targetDate,
      navigate,
    });
    if (openSlotsCard) {
      main.appendChild(openSlotsCard);
    }
  }

  main.appendChild(
    buildProfileSummaryCard(currentProfile, activeMenus, storeHasMenus, {
      title: 'ご登録プロフィール',
      onEdit: () => setEditingProfile(true),
    }),
  );

  const dateSelector = buildDateSelector({ initialDate: bounds.min, bounds });
  const errorBox = el('div');
  const submitBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary btn-full',
    textContent: 'この希望日でキャンセル待ちを登録',
  });

  main.appendChild(
    el(
      'form',
      {
        className: 'card',
        noValidate: true,
        onSubmit: (e) => {
          e.preventDefault();
          void withSubmitLock(submitBtn, async () => {
            clearEl(errorBox);
            const validated = dateSelector.validate();
            if (!validated.ok) {
              errorBox.appendChild(renderBanner('error', validated.message));
              return;
            }
            try {
              markMutationStart();
              const res = await api.post('/waitlists', { targetDate: validated.targetDate });
              if (res?.status === 'already_waiting') {
                setBanner({ type: 'info', message: `${formatDateJa(validated.targetDate)} はすでにキャンセル待ち登録済みです。` });
                return;
              }
              await onWaitlistRegistered(validated.targetDate, res?.openSlots, res?.waitlist);
            } catch (err) {
              errorBox.appendChild(renderBanner('error', err instanceof Error ? err.message : '登録に失敗しました。'));
            }
          });
        },
      },
      el('h2', { className: 'card-title', textContent: 'ご希望日を選択' }),
      errorBox,
      dateSelector.node,
      submitBtn,
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-full',
        textContent: '登録済みのキャンセル待ちを確認',
        onClick: onOpenManage,
      }),
    ),
  );
}

function renderManageTab(main, opts) {
  const {
    api,
    navigate,
    activeMenus,
    storeHasMenus,
    currentProfile,
    getDynamicState,
    registerDynamicUpdater,
    editingProfile,
    isFlexBusy,
    beginFlexMutationOp,
    endFlexMutationOp,
    markMutationStart,
    beginFlexMutation,
    beginProfileMutation,
    setEditingProfile,
    onProfileSaved,
    onWaitlistCancelled,
    onFlexWaitlistExtended,
    onFlexWaitlistDeleted,
    onEditFlexBands,
    onOpenRegister,
  } = opts;

  if (editingProfile) {
    const profileForm = buildProfileFields({
      initialProfile: currentProfile,
      activeMenus,
      storeHasMenus,
    });
    const errorBox = el('div');
    const saveBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary btn-full',
      textContent: 'プロフィールを保存する',
    });

    main.appendChild(
      el(
        'form',
        {
          className: 'card',
          noValidate: true,
          onSubmit: (e) => {
            e.preventDefault();
            void withSubmitLock(saveBtn, async () => {
              clearEl(errorBox);
              const validated = profileForm.validateAndBuildPayload();
              if (!validated.ok) {
                errorBox.appendChild(renderBanner('error', validated.message));
                return;
              }
              try {
                const profileMutationSeq = beginProfileMutation();
                const res = await api.put('/profile', validated.payload);
                onProfileSaved(res?.profile || res || validated.payload, profileMutationSeq);
              } catch (err) {
                errorBox.appendChild(renderBanner('error', err instanceof Error ? err.message : '保存に失敗しました。'));
              }
            });
          },
        },
        el('h2', { className: 'card-title', textContent: 'プロフィールを変更' }),
        errorBox,
        profileForm.container,
        saveBtn,
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-full',
          textContent: 'キャンセル',
          onClick: () => setEditingProfile(false),
        }),
      ),
    );
  } else if (currentProfile) {
    main.appendChild(
      buildProfileSummaryCard(currentProfile, activeMenus, storeHasMenus, {
        title: '保存済みプロフィール',
        onEdit: () => setEditingProfile(true),
      }),
    );
  }

  const dynamicContainer = el('div', { className: 'list-stack', 'data-manage-dynamic': 'true' });

  const renderDynamicLists = () => {
    clearEl(dynamicContainer);
    const { activeWaitlists, currentFlexWaitlist, currentFlexOpenSlots } = getDynamicState();

    // Flex waitlist card (when active)
    if (currentFlexWaitlist) {
      const bandSummary = formatFlexBandLabels(currentFlexWaitlist);
      const expiryLabel = formatFlexExpiryLabel(currentFlexWaitlist);
      const confirmSlot = el('div');
      const errorSlot = el('div');

      const dateDisplayedSlotIds = new Set();
      for (const entry of activeWaitlists) {
        for (const slot of normalizeOpenSlots(entry.openSlots)) {
          dateDisplayedSlotIds.add(slot.slotId.trim());
        }
      }
      const dedupedFlexOpenSlots = normalizeOpenSlots(currentFlexOpenSlots).filter(
        (slot) => !dateDisplayedSlotIds.has(slot.slotId.trim()),
      );

      const changeBandsBtn = el('button', {
        type: 'button',
        className: 'btn btn-sm btn-secondary',
        textContent: 'マスを変える',
        onClick: onEditFlexBands,
      });

      const extendBtn = el('button', {
        type: 'button',
        className: 'btn btn-sm btn-secondary',
        textContent: '延長（今日から60日）',
        onClick: () => {
          if (isFlexBusy()) return;
          void withSubmitLock(extendBtn, async () => {
            clearEl(errorSlot);
            clearEl(confirmSlot);
            beginFlexMutationOp();
            try {
              const mutationSeq = beginFlexMutation();
              const res = await api.post('/flex-waitlist/extend');
              onFlexWaitlistExtended(res?.flexWaitlist, mutationSeq);
            } catch (err) {
              errorSlot.appendChild(renderBanner('error', err instanceof Error ? err.message : '延長に失敗しました。'));
            } finally {
              endFlexMutationOp();
            }
          });
        },
      });

      const deleteTriggerBtn = el('button', {
        type: 'button',
        className: 'btn btn-sm btn-danger-outline',
        textContent: '解除',
        onClick: () => {
          clearEl(confirmSlot);
          confirmSlot.appendChild(
            createInlineConfirm({
              message: 'ゆる登録を解除しますか？',
              confirmLabel: '解除を確定',
              onCancel: () => clearEl(confirmSlot),
              onConfirm: async () => {
                clearEl(errorSlot);
                beginFlexMutationOp();
                try {
                  const mutationSeq = beginFlexMutation();
                  await api.delete('/flex-waitlist');
                  onFlexWaitlistDeleted(mutationSeq);
                } catch (err) {
                  errorSlot.appendChild(renderBanner('error', err instanceof Error ? err.message : '解除に失敗しました。'));
                } finally {
                  endFlexMutationOp();
                }
              },
            }),
          );
        },
      });

      const flexOpenSlotsPanel = buildOpenSlotsGuidance(dedupedFlexOpenSlots, {
        navigate,
        compact: true,
        heading: '条件に合う募集中の空き枠があります',
      });

      dynamicContainer.appendChild(
        el(
          'section',
          { className: 'card flex-waitlist-card', 'data-flex-waitlist-card': 'true' },
          el(
            'div',
            { className: 'list-item-header' },
            el('h2', { className: 'card-title', textContent: 'ゆる登録（曜日・時間帯）' }),
            el('span', { className: 'badge badge-active', textContent: '登録中' }),
          ),
          el('p', {
            className: 'flex-status-summary',
            textContent: `ゆる登録中：${bandSummary}（${expiryLabel} まで）`,
          }),
          el('div', { className: 'flex-action-row' }, changeBandsBtn, extendBtn, deleteTriggerBtn),
          errorSlot,
          confirmSlot,
          flexOpenSlotsPanel,
        ),
      );
    }

    const listCard = el(
      'section',
      { className: 'card' },
      el('h2', { className: 'card-title', textContent: `登録中のキャンセル待ち（${activeWaitlists.length}件）` }),
    );

    if (activeWaitlists.length === 0) {
      listCard.appendChild(
        el(
          'div',
          { className: 'empty-state' },
          el('p', {
            textContent: currentFlexWaitlist
              ? '現在登録中の日付指定キャンセル待ちはありません。'
              : '現在登録中のキャンセル待ちはありません。',
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-full',
            textContent: currentFlexWaitlist ? '日付を指定して登録する' : 'キャンセル待ちを登録する',
            onClick: () => onOpenRegister('date'),
          }),
        ),
      );
      dynamicContainer.appendChild(listCard);
      return;
    }

    const listStack = el('div', { className: 'list-stack' });
    for (const entry of activeWaitlists) {
      const treatmentText = entry.menuId
        ? resolveMenuName(entry.menuId, activeMenus, entry.menuName)
        : (normalizeInlineText(entry.freeTextMenu) || 'ご希望の施術');

      const confirmSlot = el('div');
      const errorSlot = el('div');

      const cancelTriggerBtn = el('button', {
        type: 'button',
        className: 'btn btn-sm btn-danger-outline',
        textContent: '解除する',
        onClick: () => {
          clearEl(confirmSlot);
          confirmSlot.appendChild(
            createInlineConfirm({
              message: `${formatDateJa(entry.targetDate)} のキャンセル待ちを解除しますか？`,
              confirmLabel: '解除を確定',
              onCancel: () => clearEl(confirmSlot),
              onConfirm: async () => {
                clearEl(errorSlot);
                try {
                  markMutationStart();
                  await api.delete(`/waitlists/${encodeURIComponent(entry.id)}`);
                  onWaitlistCancelled(entry.id);
                } catch (err) {
                  errorSlot.appendChild(renderBanner('error', err instanceof Error ? err.message : '解除に失敗しました。'));
                }
              },
            }),
          );
        },
      });

      const openSlotsPanel = buildOpenSlotsGuidance(entry.openSlots, {
        targetDate: entry.targetDate,
        navigate,
        compact: true,
      });

      listStack.appendChild(
        el(
          'article',
          { className: 'list-item' },
          el(
            'div',
            { className: 'list-item-header' },
            el(
              'div',
              null,
              el('h3', { className: 'list-item-title', textContent: formatDateJa(entry.targetDate) }),
              el('p', { className: 'list-item-sub', textContent: treatmentText }),
            ),
            cancelTriggerBtn,
          ),
          openSlotsPanel,
          errorSlot,
          confirmSlot,
        ),
      );
    }

    listCard.appendChild(listStack);
    dynamicContainer.appendChild(listCard);
  };

  renderDynamicLists();
  registerDynamicUpdater(renderDynamicLists);
  main.appendChild(dynamicContainer);
}

async function mountFlexStopView(ctx) {
  const { root, api, navigate, closeWindow, liff } = ctx;
  const me = await api.get('/me');

  let flexWaitlist = me?.flexWaitlist || null;
  let stopState = flexWaitlist ? 'confirm' : 'empty'; // 'confirm' | 'stopped' | 'empty'
  let errorMessage = '';

  const render = () => {
    clearEl(root);
    renderHeader(root, {
      title: 'ゆる登録の停止',
      subtitle: 'ゆる登録からの空き枠案内を止められます',
    });

    const main = el('main', { className: 'container' });
    const canClose = typeof liff?.isInClient === 'function' && liff.isInClient();

    if (errorMessage) {
      main.appendChild(renderBanner('error', errorMessage));
    }

    if (stopState === 'empty') {
      main.appendChild(
        el(
          'section',
          { className: 'card', 'data-flex-stop-view': 'empty' },
          el('h2', { className: 'card-title', textContent: 'ゆる登録の確認' }),
          renderBanner('info', '現在、ゆる登録はありません。'),
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-full',
            textContent: 'キャンセル待ち画面を開く',
            onClick: () => navigate({ mode: 'customer', view: 'register', tab: 'register', flexStop: false }),
          }),
          canClose
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-full',
                textContent: '画面を閉じる',
                onClick: () => closeWindow(),
              })
            : null,
        ),
      );
      root.appendChild(main);
      return;
    }

    if (stopState === 'stopped') {
      main.appendChild(
        el(
          'section',
          { className: 'card', 'data-flex-stop-view': 'stopped' },
          el('h2', { className: 'card-title', textContent: 'ゆる登録を止めました' }),
          renderBanner('success', 'ゆる登録を解除しました。ゆる登録からの空き枠案内は届かなくなります。'),
          canClose
            ? el('button', {
                type: 'button',
                className: 'btn btn-primary btn-full',
                textContent: '画面を閉じる',
                onClick: () => closeWindow(),
              })
            : null,
          el('button', {
            type: 'button',
            className: canClose ? 'btn btn-secondary btn-full' : 'btn btn-primary btn-full',
            textContent: 'キャンセル待ち画面を開く',
            onClick: () => navigate({ mode: 'customer', view: 'register', tab: 'register', flexStop: false }),
          }),
        ),
      );
      root.appendChild(main);
      return;
    }

    const bandSummary = formatFlexBandLabels(flexWaitlist);
    const expiryLabel = formatFlexExpiryLabel(flexWaitlist);
    const stopBtn = el('button', {
      type: 'button',
      className: 'btn btn-danger btn-full',
      textContent: '止める',
      onClick: () => {
        void withSubmitLock(stopBtn, async () => {
          errorMessage = '';
          try {
            const res = await api.delete('/flex-waitlist');
            flexWaitlist = null;
            stopState = res?.deleted === false ? 'empty' : 'stopped';
            render();
          } catch (err) {
            errorMessage = err instanceof Error ? err.message : 'ゆる登録の停止に失敗しました。';
            render();
          }
        });
      },
    });

    main.appendChild(
      el(
        'section',
        { className: 'card', 'data-flex-stop-view': 'confirm' },
        el('h2', { className: 'card-title', textContent: 'ゆる登録を止めますか？' }),
        el(
          'dl',
          { className: 'summary-dl' },
          el('dt', { textContent: '登録中の時間帯' }),
          el('dd', { textContent: bandSummary || '未設定' }),
          el('dt', { textContent: '有効期限' }),
          el('dd', { textContent: `${expiryLabel} まで` }),
        ),
        el('p', {
          className: 'card-desc',
          textContent: '「止める」を押すと、ゆる登録からの空き枠案内が届かなくなります。日付指定のキャンセル待ちには影響しません。',
        }),
        stopBtn,
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-full',
          textContent: '通常画面へ戻る',
          onClick: () => navigate({ mode: 'customer', view: 'manage', tab: 'manage', flexStop: false }),
        }),
      ),
    );

    root.appendChild(main);
  };

  render();
}

async function mountApplyView(ctx) {
  const { root, api, route, navigate, closeWindow, liff } = ctx;
  const slotId = route.slotId;

  if (!slotId) {
    clearEl(root);
    renderHeader(root, { title: '空き枠への応募' });
    root.appendChild(
      el(
        'main',
        { className: 'container' },
        el(
          'section',
          { className: 'card' },
          renderBanner('error', '応募対象のキャンセル枠 ID が見つかりませんでした。'),
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-full',
            textContent: 'キャンセル待ち画面を開く',
            onClick: () => navigate({ mode: 'customer', view: 'register', tab: 'register' }),
          }),
        ),
      ),
    );
    return;
  }

  const [config, applyContext] = await Promise.all([
    api.get('/config', { auth: false }),
    api.get(`/slots/${encodeURIComponent(slotId)}/apply`),
  ]);

  const activeMenus = extractActiveMenus(config);
  const storeHasMenus = hasAnyRegisteredMenus(config, activeMenus);
  const idempotencyKey = generateRequestKey();

  let currentCtx = applyContext;
  let editingProfile = false;
  let completedResult = null;
  let bannerState = null;

  const reloadApplyContext = async () => {
    currentCtx = await api.get(`/slots/${encodeURIComponent(slotId)}/apply`);
  };

  const render = () => {
    clearEl(root);
    renderHeader(root, {
      title: '空き枠への応募確認',
      subtitle: '内容をご確認のうえ 1 タップで応募できます',
    });

    const main = el('main', { className: 'container' });

    if (bannerState) {
      main.appendChild(renderBanner(bannerState.type, bannerState.message));
    }

    const slot = currentCtx?.slot;
    const durationMinutes = currentCtx?.durationMinutes ?? slot?.durationMinutes ?? 30;
    const timeRange = currentCtx?.timeRange || formatSlotTimeRange(slot, durationMinutes);

    if (slot || currentCtx?.timeRange) {
      main.appendChild(
        el(
          'section',
          { className: 'card' },
          el('h2', { className: 'card-title', textContent: '募集中のキャンセル枠' }),
          el(
            'dl',
            { className: 'summary-dl' },
            el('dt', { textContent: '日時' }),
            el('dd', { textContent: timeRange }),
            el('dt', { textContent: '枠長' }),
            el('dd', { textContent: `${durationMinutes}分` }),
          ),
        ),
      );
    }

    if (completedResult) {
      const canClose = typeof liff?.isInClient === 'function' && liff.isInClient();
      main.appendChild(
        el(
          'section',
          { className: 'card' },
          el('h2', { className: 'card-title', textContent: 'ご応募を受け付けました' }),
          renderBanner(
            'success',
            'お店のスタッフが確認次第、LINE にて結果をご連絡いたします。しばらくお待ちください。',
          ),
          canClose
            ? el('button', {
                type: 'button',
                className: 'btn btn-primary btn-full',
                textContent: '画面を閉じる',
                onClick: () => closeWindow(),
              })
            : null,
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-full',
            textContent: 'キャンセル待ち一覧を見る',
            onClick: () => navigate({ mode: 'customer', view: 'manage', tab: 'manage' }),
          }),
        ),
      );
      root.appendChild(main);
      return;
    }

    if (!currentCtx?.canApply && currentCtx?.reason !== 'profile_required') {
      const reasonMessages = {
        already_applied: 'このキャンセル枠にはすでにご応募済みです。店舗からのご連絡をお待ちください。',
        slot_closed: 'このキャンセル枠は募集を終了いたしました。また空きが出た際にご案内いたします。',
        too_close: '開始時刻の 1 時間前を過ぎているため、この枠への応募受付は終了しました。',
        slot_not_found: '指定されたキャンセル枠が見つかりませんでした。',
      };
      const reasonText = reasonMessages[currentCtx?.reason] || '現在このキャンセル枠には応募できません。';
      const existingApp = currentCtx?.existingApplication;

      main.appendChild(
        el(
          'section',
          { className: 'card' },
          renderBanner(currentCtx?.reason === 'already_applied' ? 'info' : 'warning', reasonText),
          existingApp?.status
            ? el(
                'p',
                { className: 'card-desc' },
                '現在の応募ステータス：',
                el('span', {
                  className: `badge badge-${existingApp.status}`,
                  textContent: applicationStatusLabel(existingApp.status),
                }),
              )
            : null,
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-full',
            textContent: 'キャンセル待ち登録・確認へ',
            onClick: () => navigate({ mode: 'customer', view: 'manage', tab: 'manage' }),
          }),
        ),
      );
      root.appendChild(main);
      return;
    }

    const profile = currentCtx?.profile || null;
    const needsProfileForm = currentCtx?.reason === 'profile_required' || !profile || editingProfile;

    if (needsProfileForm) {
      const profileForm = buildProfileFields({
        initialProfile: profile,
        activeMenus,
        storeHasMenus,
      });
      const errorBox = el('div');
      const isEditingExisting = Boolean(profile && editingProfile);
      const submitBtn = el('button', {
        type: 'submit',
        className: 'btn btn-primary btn-full',
        textContent: isEditingExisting ? 'プロフィールを保存する' : 'プロフィールを保存して応募する',
      });

      main.appendChild(
        el(
          'form',
          {
            className: 'card',
            noValidate: true,
            onSubmit: (e) => {
              e.preventDefault();
              void withSubmitLock(submitBtn, async () => {
                clearEl(errorBox);
                const validated = profileForm.validateAndBuildPayload();
                if (!validated.ok) {
                  errorBox.appendChild(renderBanner('error', validated.message));
                  return;
                }
                try {
                  await api.put('/profile', validated.payload);
                  if (isEditingExisting) {
                    editingProfile = false;
                    await reloadApplyContext();
                    bannerState = { type: 'success', message: 'プロフィールを更新しました。内容を確認して応募してください。' };
                    render();
                    return;
                  }
                  const applyRes = await api.post(`/slots/${encodeURIComponent(slotId)}/apply`, {
                    idempotencyKey,
                  });
                  if (applyRes?.status === 'already_applied') {
                    await reloadApplyContext();
                    bannerState = { type: 'info', message: 'このキャンセル枠にはすでに応募済みです。' };
                    render();
                    return;
                  }
                  completedResult = applyRes || { status: 'submitted' };
                  bannerState = null;
                  render();
                } catch (err) {
                  errorBox.appendChild(renderBanner('error', err instanceof Error ? err.message : '送信に失敗しました。'));
                }
              });
            },
          },
          el('h2', {
            className: 'card-title',
            textContent: isEditingExisting ? 'プロフィールを変更' : '応募者情報の入力',
          }),
          errorBox,
          profileForm.container,
          submitBtn,
          isEditingExisting
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-full',
                textContent: '戻る',
                onClick: () => {
                  editingProfile = false;
                  render();
                },
              })
            : null,
        ),
      );
      root.appendChild(main);
      return;
    }

    // 1-tap apply confirmation with saved profile
    const profileWithMenuName = {
      ...profile,
      menuName: currentCtx.menuName || profile.menuName,
    };
    main.appendChild(
      buildProfileSummaryCard(profileWithMenuName, activeMenus, storeHasMenus, {
        title: '応募者情報',
        onEdit: () => {
          editingProfile = true;
          render();
        },
      }),
    );

    const errorBox = el('div');
    const applyBtn = el('button', {
      type: 'button',
      className: 'btn btn-primary btn-full',
      textContent: 'この内容で応募する',
      onClick: () => {
        void withSubmitLock(applyBtn, async () => {
          clearEl(errorBox);
          try {
            const res = await api.post(`/slots/${encodeURIComponent(slotId)}/apply`, {
              idempotencyKey,
            });
            if (res?.status === 'already_applied') {
              await reloadApplyContext();
              bannerState = { type: 'info', message: 'このキャンセル枠にはすでに応募済みです。' };
              render();
              return;
            }
            if (res?.status === 'slot_closed' || res?.status === 'too_close' || res?.status === 'not_found') {
              await reloadApplyContext();
              render();
              return;
            }
            completedResult = res || { status: 'submitted' };
            bannerState = null;
            render();
          } catch (err) {
            errorBox.appendChild(renderBanner('error', err instanceof Error ? err.message : '応募に失敗しました。'));
          }
        });
      },
    });

    main.appendChild(
      el(
        'section',
        { className: 'card' },
        el('p', {
          className: 'card-desc',
          textContent: 'ボタンを押すと店舗スタッフへ応募内容が送信されます。予約の確定は店舗からの確認連絡をもって完了となります。',
        }),
        errorBox,
        applyBtn,
      ),
    );

    root.appendChild(main);
  };

  render();
}

export async function mountCustomerView(ctx) {
  if (ctx.route.view === 'apply') {
    await mountApplyView(ctx);
    return;
  }
  const search = typeof ctx.search === 'string'
    ? ctx.search
    : (typeof window !== 'undefined' && window.location ? window.location.search : '');
  const flexQuery = parseFlexQueryOptions(search, ctx.route);
  if (flexQuery.flexStop) {
    await mountFlexStopView(ctx);
    return;
  }
  await mountCustomerTabs(ctx, ctx.route.tab, flexQuery.registerMode);
}

registerView('customer', mountCustomerView);
