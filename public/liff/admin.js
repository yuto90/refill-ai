import {
  applicationStatusLabel,
  clearEl,
  copyTextToClipboard,
  createInlineConfirm,
  defaultAdminTimeJst,
  el,
  formatDateJa,
  formatDateTimeJst,
  formatSlotTimeRange,
  normalizeInlineText,
  registerView,
  renderBanner,
  shiftScheduleDate,
  slotStatusLabel,
  todayJst,
  visitTypeLabel,
  withSubmitLock,
} from './common.js';

const SLOT_DURATION_OPTIONS = [30, 45, 60, 90, 120];
const MIN_DURATION_MINUTES = 15;
const MAX_DURATION_MINUTES = 480;
const MAX_MENU_NAME_LENGTH = 40;
const MAX_PRICE_YEN = 1_000_000;
const SLOT_PREVIEW_DEBOUNCE_MS = 250;
const VALID_ADMIN_SECTIONS = new Set(['register', 'summary', 'menus', 'report']);

export function resolveAdminSection(route, search = '') {
  if (route && typeof route.section === 'string' && VALID_ADMIN_SECTIONS.has(route.section)) {
    if (route.section !== 'register') {
      return route.section;
    }
  }
  const rawSearch = search || (typeof window !== 'undefined' && window.location ? window.location.search : '');
  if (rawSearch) {
    const params = new URLSearchParams(rawSearch);
    let section = params.get('section') || '';
    if (!section && params.has('liff.state')) {
      const rawState = params.get('liff.state') || '';
      const queryPart = rawState.includes('?') ? rawState.slice(rawState.indexOf('?') + 1) : rawState.replace(/^\/+/, '');
      const stateParams = new URLSearchParams(queryPart);
      section = stateParams.get('section') || '';
    }
    if (VALID_ADMIN_SECTIONS.has(section)) {
      return section;
    }
  }
  return 'register';
}

function shiftYearMonthStr(monthStr, deltaMonths) {
  if (typeof monthStr !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthStr)) {
    return monthStr;
  }
  const year = Number(monthStr.slice(0, 4));
  const month = Number(monthStr.slice(5, 7));
  const total = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12 + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

function formatMonthJa(monthStr) {
  if (typeof monthStr !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthStr)) {
    return monthStr || '';
  }
  return `${Number(monthStr.slice(0, 4))}年${Number(monthStr.slice(5, 7))}月`;
}

function formatYen(amount) {
  const safe = typeof amount === 'number' && Number.isFinite(amount) ? amount : 0;
  return `¥${safe.toLocaleString('ja-JP')}`;
}

function formatFillRate(fillRate) {
  if (typeof fillRate !== 'number' || !Number.isFinite(fillRate)) {
    return '−';
  }
  return `${Math.round(fillRate * 100)}%`;
}

function shortVisitTypeLabel(visitType) {
  if (visitType === 'new') return '新規';
  if (visitType === 'returning') return '再来';
  return '未設定';
}

function formatAmountSourceLabel(source) {
  if (source === 'menu') return 'メニュー単価';
  if (source === 'manual') return '手動入力';
  return '';
}

function buildPositiveZeroMessage(report) {
  const waitlistAdded = Number(report?.waitlistAdded ?? 0);
  const slotsPosted = Number(report?.slotsPosted ?? 0);
  if (waitlistAdded > 0) {
    return `この月はまだ埋まった枠はありませんが、キャンセル待ち登録が＋${waitlistAdded}人増えました。空き枠が出たら登録するだけで、すぐ募集できます。`;
  }
  if (slotsPosted > 0) {
    return `この月は${slotsPosted}枠を募集しました。空き枠が出たタイミングで登録を続けると、待機中のお客さまへすぐ募集できます。`;
  }
  return 'この月はまだ埋まった枠はありません。空き枠が出たら「枠登録」から登録するだけで、待機中のお客さまへすぐ募集できます。';
}

function parseOptionalPriceYen(rawValue) {
  const trimmed = String(rawValue ?? '').trim();
  if (!trimmed) return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_PRICE_YEN) {
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

function formatMenuPrice(priceYen) {
  return typeof priceYen === 'number' ? `${priceYen.toLocaleString('ja-JP')}円（税込）` : '未設定';
}

const jstBillingDateFmt = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  timeZone: 'Asia/Tokyo',
});

function formatBillingDatePartsJst(isoValue) {
  if (!isoValue) return null;
  const dt = isoValue instanceof Date ? isoValue : new Date(isoValue);
  if (!Number.isFinite(dt.getTime())) return null;
  const map = Object.fromEntries(jstBillingDateFmt.formatToParts(dt).map((p) => [p.type, p.value]));
  if (!map.year || !map.month || !map.day) return null;
  return { year: map.year, month: map.month, day: map.day };
}

function formatBillingDateJa(isoValue) {
  const parts = formatBillingDatePartsJst(isoValue);
  if (!parts) return '';
  return `${parts.year}年${parts.month}月${parts.day}日`;
}

function formatBillingShortDateJa(isoValue) {
  const parts = formatBillingDatePartsJst(isoValue);
  if (!parts) return '';
  return `${parts.month}月${parts.day}日`;
}

function billingPlanLabel(planType) {
  switch (planType) {
    case 'free_monitor':
      return 'モニタープラン（無料）';
    case 'monthly':
      return 'スタンダード（月額 2,980円）';
    case 'yearly':
      return 'スタンダード（年額 29,800円）';
    case 'monitor':
      return 'モニター継続（月額 1,980円）';
    default:
      return 'ご契約プラン';
  }
}

function billingStatusMeta(billing) {
  const status = billing?.status;
  const isCancelScheduled = Boolean(billing?.cancelAtPeriodEnd || billing?.cancelAt);
  if (status === 'free_monitor') {
    return { label: 'ご利用中', badgeClass: 'badge-active' };
  }
  if (status === 'trialing') {
    return {
      label: isCancelScheduled ? '無料お試し中（解約予定）' : '無料お試し中',
      badgeClass: isCancelScheduled ? 'badge-reviewing' : 'badge-active',
    };
  }
  if (status === 'active') {
    return {
      label: isCancelScheduled ? '解約予定' : 'ご利用中',
      badgeClass: isCancelScheduled ? 'badge-reviewing' : 'badge-active',
    };
  }
  if (status === 'past_due') {
    return { label: 'お支払い未確認', badgeClass: 'badge-danger' };
  }
  if (status === 'unpaid') {
    return { label: 'お支払い未払い', badgeClass: 'badge-danger' };
  }
  if (status === 'canceled') {
    return { label: '解約済み', badgeClass: 'badge-closed' };
  }
  return { label: '確認中', badgeClass: 'badge-inactive' };
}

async function openBillingPortal(api, errorBox) {
  clearEl(errorBox);
  try {
    const res = await api.post('/admin/billing/portal', {});
    const url = typeof res?.url === 'string' ? res.url.trim() : '';
    if (!url || !url.startsWith('https://')) {
      errorBox.appendChild(renderBanner('error', 'お支払い管理画面の URL を取得できませんでした。'));
      return;
    }
    if (typeof window !== 'undefined' && window.location && typeof window.location.assign === 'function') {
      window.location.assign(url);
    }
  } catch (err) {
    errorBox.appendChild(
      renderBanner('error', err instanceof Error ? err.message : 'お支払い管理画面を開けませんでした。'),
    );
  }
}

function renderBillingAlertBanner(main, { api, billingData }) {
  if (!billingData) return;
  const status = billingData.status;
  if (status !== 'past_due' && status !== 'unpaid' && status !== 'canceled') {
    return;
  }

  const portalError = el('div');
  const isPaymentIssue = status === 'past_due' || status === 'unpaid';
  const titleText = isPaymentIssue
    ? 'お支払いが確認できていません'
    : 'ご契約期間が終了しています';
  const descText = isPaymentIssue
    ? 'お支払いが確認できていないため、新規キャンセル枠の募集を停止しています。お支払い方法を更新すると再開されます（既存の待機者・募集中枠・過去レポートの閲覧は引き続きご利用いただけます）。'
    : 'ご契約期間が終了しているため、新規キャンセル枠の募集を停止しています（既存の待機者・募集中枠・過去レポートの閲覧は引き続きご利用いただけます）。';

  let portalBtn = null;
  if (billingData.hasPortal) {
    portalBtn = el('button', {
      type: 'button',
      className: `btn ${isPaymentIssue ? 'btn-danger' : 'btn-secondary'} btn-full`,
      'data-billing-portal-btn': 'alert',
      textContent: isPaymentIssue ? 'お支払い方法の更新' : 'お支払い履歴の確認',
      onClick: () => {
        void withSubmitLock(portalBtn, () => openBillingPortal(api, portalError));
      },
    });
  }

  main.appendChild(
    el(
      'section',
      {
        className: `card billing-alert-card ${isPaymentIssue ? 'billing-alert-danger' : 'billing-alert-muted'}`,
        role: 'alert',
        'data-billing-alert': status,
      },
      el('h2', { className: 'billing-alert-title', textContent: titleText }),
      el('p', { className: 'billing-alert-desc', textContent: descText }),
      portalBtn,
      portalError,
    ),
  );
}

function renderBillingStatusCard(main, { api, billingData }) {
  if (!billingData) return;
  const meta = billingStatusMeta(billingData);
  const portalError = el('div');

  const dlItems = [
    el('dt', { textContent: 'プラン' }),
    el('dd', { textContent: billingPlanLabel(billingData.planType) }),
  ];

  const periodIso = billingData.currentPeriodEnd || billingData.trialEnd;
  const fullDate = formatBillingDateJa(periodIso);
  const cancelShortDate =
    formatBillingShortDateJa(billingData.cancelAt)
    || formatBillingShortDateJa(billingData.currentPeriodEnd)
    || formatBillingShortDateJa(billingData.trialEnd);
  const trialEndJa = formatBillingDateJa(billingData.trialEnd);
  const isCancelScheduled = Boolean(billingData.cancelAtPeriodEnd === true || billingData.cancelAt);

  if (billingData.status === 'trialing' && trialEndJa) {
    dlItems.push(
      el('dt', { textContent: '無料期間終了日' }),
      el('dd', { textContent: trialEndJa }),
    );
  }

  if (
    isCancelScheduled
    && (billingData.status === 'active' || billingData.status === 'trialing')
  ) {
    dlItems.push(
      el('dt', { textContent: '解約予定' }),
      el('dd', {
        'data-billing-cancel-note': 'true',
        textContent: cancelShortDate
          ? `${cancelShortDate}までご利用可能・解約予定`
          : '現在の契約期間終了までご利用可能・解約予定',
      }),
    );
  } else if (billingData.status === 'active' && fullDate) {
    dlItems.push(
      el('dt', { textContent: '次回更新日' }),
      el('dd', { textContent: fullDate }),
    );
  } else if (billingData.status === 'canceled' && fullDate) {
    dlItems.push(
      el('dt', { textContent: '契約終了日' }),
      el('dd', { textContent: fullDate }),
    );
  }

  let portalBtn = null;
  if (billingData.hasPortal) {
    portalBtn = el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-full',
      'data-billing-portal-btn': 'card',
      textContent: 'お支払い・解約管理',
      onClick: () => {
        void withSubmitLock(portalBtn, () => openBillingPortal(api, portalError));
      },
    });
  }

  main.appendChild(
    el(
      'section',
      { className: 'card billing-status-card', 'data-billing-status': billingData.status },
      el(
        'div',
        { className: 'list-item-header' },
        el('h2', { className: 'card-title', textContent: 'ご契約状況' }),
        el('span', { className: `badge ${meta.badgeClass}`, textContent: meta.label }),
      ),
      el('dl', { className: 'summary-dl' }, ...dlItems),
      portalBtn,
      portalError,
    ),
  );
}

function renderAdminHeader(root, { title, subtitle, rightAction } = {}) {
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
          el('h1', { className: 'app-title', textContent: title || 'スタッフ管理' }),
          subtitle ? el('p', { className: 'app-subtitle', textContent: subtitle }) : null,
        ),
        rightAction || null,
      ),
    ),
  );
}

function renderNonStaffIdView(ctx, userId) {
  const { root, navigate } = ctx;
  clearEl(root);
  renderAdminHeader(root, {
    title: 'スタッフ管理',
    subtitle: 'スタッフ権限の確認',
  });

  const safeUserId = typeof userId === 'string' ? userId : '';
  const copyFeedback = el('div');
  const idInput = el('input', {
    id: 'my-staff-id-input',
    className: 'input input-readonly',
    type: 'text',
    value: safeUserId,
    readOnly: true,
    'aria-label': '自分のスタッフ ID',
    onClick: () => {
      idInput.select();
    },
  });

  const copyBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary btn-full',
    textContent: 'スタッフ ID をコピー',
    onClick: async () => {
      clearEl(copyFeedback);
      if (!safeUserId) {
        copyFeedback.appendChild(renderBanner('error', 'スタッフ ID を取得できませんでした。'));
        return;
      }
      const result = await copyTextToClipboard(safeUserId, idInput);
      if (result.copied) {
        copyFeedback.appendChild(renderBanner('success', 'スタッフ ID をコピーしました。管理者へ共有してください。'));
      } else {
        copyFeedback.appendChild(
          renderBanner('info', 'ID を選択状態にしました。長押しして手動でコピーしてください。'),
        );
      }
    },
  });

  root.appendChild(
    el(
      'main',
      { className: 'container' },
      el(
        'section',
        { className: 'card' },
        el('h2', { className: 'card-title', textContent: 'スタッフ権限が未登録です' }),
        renderBanner(
          'warning',
          'この画面は登録済みの店舗スタッフのみ操作できます。下の「自分のスタッフ ID」をコピーして店舗管理者へ登録をご依頼ください。',
        ),
        el(
          'div',
          { className: 'form-group' },
          el('label', { className: 'form-label', htmlFor: 'my-staff-id-input', textContent: '自分のスタッフ ID' }),
          idInput,
        ),
        copyBtn,
        copyFeedback,
        el('hr', { className: 'divider' }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-full',
          textContent: 'お客さま画面へ戻る',
          onClick: () => navigate({ mode: 'customer', view: 'register', tab: 'register' }),
        }),
      ),
    ),
  );
}

function normalizeSlotStatuses(summary) {
  if (Array.isArray(summary?.slotStatuses)) {
    return summary.slotStatuses;
  }
  if (Array.isArray(summary?.slots)) {
    return summary.slots.map((slot) => ({
      slot,
      applications: Array.isArray(slot.applications) ? slot.applications : [],
      activeApplicationCount: Number(slot.activeApplicationCount || 0),
    }));
  }
  return [];
}

function normalizeMenusList(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.menus)) return data.menus;
  return [];
}

async function mountAdminDashboard(ctx) {
  const { root, api, route, search, navigate, isActive = () => true, replaceRouteUrl = () => {}, signal } = ctx;
  let activeSection = resolveAdminSection(route, search);
  const defaultTiming = defaultAdminTimeJst();
  const initialCurrentMonth = todayJst().slice(0, 7);
  let summaryDate = todayJst();
  let summaryData = null;
  let menusData = null;
  let reportMonth = initialCurrentMonth;
  let reportCurrentMonth = initialCurrentMonth;
  let reportData = null;
  let recoveriesData = [];
  let reportSettings = { monthlyPushEnabled: true };
  let billingData = null;
  let bannerState = null;
  let disposeCurrentSection = null;
  signal?.addEventListener('abort', () => disposeCurrentSection?.(), { once: true });

  const slotFormState = {
    date: defaultTiming.date,
    time: defaultTiming.time,
    durationMinutes: 60,
    ignoreDurationFilter: false,
  };

  const menuFormState = {
    name: '',
    durationMinutes: 60,
    priceYen: '',
  };

  const loadBilling = async () => {
    try {
      const res = await api.get('/admin/billing');
      if (res && typeof res === 'object' && typeof res.status === 'string') {
        billingData = res;
      }
    } catch {
      billingData = null;
    }
  };

  const loadSummary = async (date) => {
    summaryDate = date;
    summaryData = await api.get(`/admin/summary?date=${encodeURIComponent(date)}`);
  };

  const loadMenus = async () => {
    const res = await api.get('/admin/menus');
    menusData = normalizeMenusList(res);
  };

  const loadReport = async (month) => {
    reportMonth = month;
    const [reportRes, recoveriesRes] = await Promise.all([
      api.get(`/admin/report?month=${encodeURIComponent(month)}`),
      api.get(`/admin/recoveries?month=${encodeURIComponent(month)}`),
    ]);
    reportData = reportRes;
    if (typeof reportRes?.currentMonth === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(reportRes.currentMonth)) {
      reportCurrentMonth = reportRes.currentMonth;
    }
    recoveriesData = Array.isArray(recoveriesRes?.recoveries) ? recoveriesRes.recoveries : [];
    if (reportRes?.settings && typeof reportRes.settings.monthlyPushEnabled === 'boolean') {
      reportSettings = { ...reportRes.settings };
    }
  };

  const switchSection = async (nextSection, { preserveBanner = false } = {}) => {
    if (!isActive()) return;
    activeSection = nextSection;
    if (!preserveBanner) bannerState = null;
    const qs = nextSection === 'register' ? '?view=admin' : `?view=admin&section=${encodeURIComponent(nextSection)}`;
    replaceRouteUrl(qs);
    try {
      if (nextSection === 'summary') {
        await loadSummary(summaryDate);
      } else if (nextSection === 'menus') {
        await loadMenus();
      } else if (nextSection === 'report') {
        await loadReport(reportMonth);
      }
    } catch (err) {
      if (!isActive()) return;
      bannerState = { type: 'error', message: err instanceof Error ? err.message : 'データの読み込みに失敗しました。' };
    }
    render();
  };

  const render = () => {
    if (!isActive()) return;
    if (typeof disposeCurrentSection === 'function') {
      disposeCurrentSection();
      disposeCurrentSection = null;
    }
    clearEl(root);
    renderAdminHeader(root, {
      title: 'スタッフ管理メニュー',
      subtitle: 'キャンセル枠の登録・状況確認・メニュー管理・レポート',
      rightAction: el('button', {
        type: 'button',
        className: 'btn btn-link',
        textContent: 'お客さま画面',
        onClick: () => navigate({ mode: 'customer', view: 'register', tab: 'register' }),
      }),
    });

    const main = el('main', { className: 'container' });

    const tabs = el(
      'nav',
      { className: 'tabs tabs-4', role: 'tablist', 'aria-label': 'スタッフ管理メニュー' },
      ...[
        ['register', '枠登録'],
        ['summary', '日別状況'],
        ['menus', 'メニュー管理'],
        ['report', 'レポート'],
      ].map(([key, label]) =>
        el('button', {
          type: 'button',
          role: 'tab',
          className: `tab-btn${activeSection === key ? ' active' : ''}`,
          'aria-selected': String(activeSection === key),
          textContent: label,
          onClick: () => {
            void switchSection(key);
          },
        }),
      ),
    );
    main.appendChild(tabs);

    renderBillingAlertBanner(main, { api, billingData });

    if (bannerState) {
      main.appendChild(renderBanner(bannerState.type, bannerState.message));
    }

    if (activeSection === 'register') {
      renderSlotRegisterSection(main, {
        api,
        slotFormState,
        billingData,
        onDispose: (fn) => {
          disposeCurrentSection = fn;
        },
        onRegistered: async (registeredDate, res) => {
          const exists = res?.status === 'exists';
          const registeredTime = slotFormState.time;
          const registeredDuration = slotFormState.durationMinutes;
          if (!exists) {
            slotFormState.ignoreDurationFilter = false;
          }
          bannerState = {
            type: exists ? 'info' : 'success',
            message: exists
              ? '指定された日時のキャンセル枠はすでに登録済みです。'
              : `${formatDateJa(registeredDate)} ${registeredTime}（${registeredDuration}分）のキャンセル枠を登録し、募集を開始しました。`,
          };
          summaryDate = registeredDate;
          await switchSection('summary', { preserveBanner: true });
        },
      });
    } else if (activeSection === 'summary') {
      renderSummarySection(main, {
        api,
        summaryDate,
        summaryData,
        onChangeDate: async (nextDate) => {
          bannerState = null;
          try {
            await loadSummary(nextDate);
          } catch (err) {
            bannerState = { type: 'error', message: err instanceof Error ? err.message : '状況の取得に失敗しました。' };
          }
          render();
        },
        onActionCompleted: async (message) => {
          bannerState = { type: 'success', message };
          await loadSummary(summaryDate);
          render();
        },
        onOpenReview: (slotId, applicationId) => {
          navigate({
            mode: 'admin',
            view: 'admin-review',
            slotId,
            applicationId,
          });
        },
        onGoRegister: () => {
          slotFormState.date = summaryDate;
          void switchSection('register');
        },
      });
    } else if (activeSection === 'report') {
      renderReportSection(main, {
        api,
        reportMonth,
        currentMonth: reportCurrentMonth,
        reportData,
        recoveriesData,
        reportSettings,
        onSelectMonth: async (nextMonth) => {
          bannerState = null;
          try {
            await loadReport(nextMonth);
          } catch (err) {
            bannerState = { type: 'error', message: err instanceof Error ? err.message : 'レポートの取得に失敗しました。' };
          }
          render();
        },
        onRecoveryUpdated: async (message) => {
          bannerState = { type: 'success', message };
          await loadReport(reportMonth);
          render();
        },
        onSettingsUpdated: (nextSettings, message) => {
          reportSettings = { ...nextSettings };
          if (reportData) {
            reportData = { ...reportData, settings: { ...nextSettings } };
          }
          bannerState = { type: 'success', message };
          render();
        },
        onGoRegister: () => {
          void switchSection('register');
        },
      });
    } else {
      renderMenusSection(main, {
        api,
        menusData: menusData || [],
        menuFormState,
        onMenusChanged: async (message) => {
          bannerState = { type: 'success', message };
          await loadMenus();
          render();
        },
      });
    }

    renderBillingStatusCard(main, { api, billingData });

    root.appendChild(main);
  };

  await loadBilling();
  if (!isActive()) return;
  if (activeSection === 'summary') {
    await loadSummary(summaryDate);
  } else if (activeSection === 'menus') {
    await loadMenus();
  } else if (activeSection === 'report') {
    await loadReport(reportMonth);
  }
  render();
}

function renderSlotRegisterSection(main, { api, slotFormState, billingData, onRegistered, onDispose }) {
  const minDate = todayJst();
  const maxDate = shiftScheduleDate(minDate, 365);
  const errorBox = el('div');
  const isPostingSuspended = Boolean(billingData && billingData.canPostSlots === false);

  let previewSeq = 0;
  let previewTimer = null;

  const cancelPendingPreview = () => {
    if (previewTimer !== null) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
  };

  if (typeof onDispose === 'function') {
    onDispose(() => {
      cancelPendingPreview();
      previewSeq += 1;
    });
  }

  const previewBox = el('div', {
    id: 'admin-slot-preview',
    className: 'slot-preview-box slot-preview-loading',
    role: 'status',
    'aria-live': 'polite',
    'data-preview-state': 'loading',
  });

  const renderPreviewContent = (state) => {
    clearEl(previewBox);
    if (state.status === 'loading') {
      previewBox.className = 'slot-preview-box slot-preview-loading';
      previewBox.setAttribute('data-preview-state', 'loading');
      previewBox.appendChild(
        el('p', { className: 'slot-preview-note', textContent: '案内対象の人数を確認しています…' }),
      );
      return;
    }

    if (state.status === 'incomplete') {
      previewBox.className = 'slot-preview-box slot-preview-muted';
      previewBox.setAttribute('data-preview-state', 'incomplete');
      previewBox.appendChild(
        el('p', {
          className: 'slot-preview-note',
          textContent: '日付・開始時刻・枠長（15〜480分）を入力すると、案内対象の人数が表示されます。',
        }),
      );
      return;
    }

    if (state.status === 'error') {
      previewBox.className = 'slot-preview-box slot-preview-error';
      previewBox.setAttribute('data-preview-state', 'error');
      previewBox.appendChild(
        el('p', {
          className: 'slot-preview-note',
          textContent: state.isValidationError
            ? state.message
            : '対象人数のプレビューを取得できませんでした。枠の登録自体はそのまま行えます。',
        }),
      );
      return;
    }

    const data = state.data || {};
    const dateCount = Number(data.dateWaitlistCount ?? 0);
    const flexCount = Number(data.flexWaitlistCount ?? 0);
    const totalEligible = Number(data.totalEligibleCount ?? 0);
    const totalAll = Number(data.totalAllWaitlistCount ?? 0);
    const ignoreDuration = Boolean(data.ignoreDurationFilter);

    if (totalEligible > 0) {
      previewBox.className = 'slot-preview-box slot-preview-eligible';
      previewBox.setAttribute('data-preview-state', 'eligible');
      previewBox.appendChild(
        el('p', {
          className: 'slot-preview-title',
          textContent: `この条件で案内対象：合計 ${totalEligible} 人`,
        }),
      );
      previewBox.appendChild(
        el('p', {
          className: 'slot-preview-breakdown',
          textContent: `内訳：日付指定 ${dateCount} 人・ゆる登録 ${flexCount} 人`,
        }),
      );
      if (ignoreDuration) {
        previewBox.appendChild(
          el('p', {
            className: 'slot-preview-note',
            textContent: '※ 時間条件を無視して、対象日時の待機者全員へ案内します。',
          }),
        );
      }
      return;
    }

    previewBox.className = 'slot-preview-box slot-preview-zero';
    previewBox.setAttribute('data-preview-state', 'zero');
    previewBox.appendChild(
      el('p', {
        className: 'slot-preview-title',
        textContent: 'この枠の長さに入るキャンセル待ちは現在 0 人です',
      }),
    );

    if (!ignoreDuration && totalAll > 0) {
      previewBox.appendChild(
        el('p', {
          className: 'slot-preview-breakdown',
          textContent: `時間条件を無視して全員に送る場合の対象：${totalAll} 人`,
        }),
      );
      previewBox.appendChild(
        el(
          'ul',
          { className: 'slot-preview-guidance' },
          el('li', { textContent: '枠長を広げて案内対象を増やす' }),
          el('li', {
            textContent: `下の「時間条件を無視して待機者全員に送る」をオンにする（対象 ${totalAll} 人）`,
          }),
          el('li', { textContent: 'このまま登録して、後から登録されたキャンセル待ちを待つ' }),
        ),
      );
    } else if (!ignoreDuration) {
      previewBox.appendChild(
        el(
          'ul',
          { className: 'slot-preview-guidance' },
          el('li', { textContent: '枠長や日時を見直して再度確認する' }),
          el('li', { textContent: '時間条件を無視して全員に送る場合も現在の対象は 0 人です' }),
          el('li', { textContent: 'このまま登録して、後から登録されたキャンセル待ちを待つ' }),
        ),
      );
    } else {
      previewBox.appendChild(
        el('p', {
          className: 'slot-preview-note',
          textContent: '時間条件を無視しても現在の対象は 0 人です。このまま登録して、後から登録されたキャンセル待ちを待つことができます。',
        }),
      );
    }
  };

  const runPreview = async (seq) => {
    const date = slotFormState.date;
    const time = slotFormState.time;
    const durationMinutes = Number(slotFormState.durationMinutes);
    const ignoreDurationFilter = Boolean(slotFormState.ignoreDurationFilter);

    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
      !Number.isInteger(durationMinutes) ||
      durationMinutes < MIN_DURATION_MINUTES ||
      durationMinutes > MAX_DURATION_MINUTES
    ) {
      if (seq === previewSeq) {
        renderPreviewContent({ status: 'incomplete' });
      }
      return;
    }

    renderPreviewContent({ status: 'loading' });

    const params = new URLSearchParams({
      date,
      time,
      durationMinutes: String(durationMinutes),
      ignoreDurationFilter: ignoreDurationFilter ? 'true' : 'false',
    });

    try {
      const data = await api.get(`/admin/slots/preview?${params.toString()}`);
      if (seq !== previewSeq) return;
      renderPreviewContent({ status: 'ready', data });
    } catch (err) {
      if (seq !== previewSeq) return;
      renderPreviewContent({
        status: 'error',
        message: err instanceof Error && err.message ? err.message : '対象人数の取得に失敗しました。',
        isValidationError: Boolean(err && err.status === 400),
      });
    }
  };

  const schedulePreview = ({ immediate = false } = {}) => {
    cancelPendingPreview();
    const seq = ++previewSeq;
    if (immediate) {
      void runPreview(seq);
      return;
    }
    previewTimer = setTimeout(() => {
      previewTimer = null;
      void runPreview(seq);
    }, SLOT_PREVIEW_DEBOUNCE_MS);
  };

  const onDateChange = (e) => {
    slotFormState.date = e.target.value;
    schedulePreview();
  };

  const dateInput = el('input', {
    id: 'admin-slot-date',
    className: 'input',
    type: 'date',
    min: minDate,
    max: maxDate,
    value: slotFormState.date,
    onChange: onDateChange,
    onInput: onDateChange,
  });

  const onTimeChange = (e) => {
    slotFormState.time = e.target.value;
    schedulePreview();
  };

  const timeInput = el('input', {
    id: 'admin-slot-time',
    className: 'input',
    type: 'time',
    value: slotFormState.time,
    onChange: onTimeChange,
    onInput: onTimeChange,
  });

  const customDurationInput = el('input', {
    id: 'admin-slot-duration',
    className: 'input',
    type: 'number',
    inputMode: 'numeric',
    min: MIN_DURATION_MINUTES,
    max: MAX_DURATION_MINUTES,
    step: 5,
    value: String(slotFormState.durationMinutes),
    onInput: (e) => {
      const raw = String(e.target.value ?? '').trim();
      slotFormState.durationMinutes = raw === '' ? Number.NaN : Number(raw);
      updateDurationButtons();
      schedulePreview();
    },
  });

  const durationButtons = [];
  const updateDurationButtons = () => {
    for (const btn of durationButtons) {
      const minutes = Number(btn.dataset.minutes);
      const selected = slotFormState.durationMinutes === minutes;
      btn.setAttribute('aria-pressed', String(selected));
      btn.classList.toggle('selected', selected);
    }
  };

  for (const minutes of SLOT_DURATION_OPTIONS) {
    const btn = el('button', {
      type: 'button',
      className: 'pill-btn',
      'data-minutes': String(minutes),
      textContent: `${minutes}分`,
      onClick: () => {
        slotFormState.durationMinutes = minutes;
        customDurationInput.value = String(minutes);
        updateDurationButtons();
        schedulePreview();
      },
    });
    durationButtons.push(btn);
  }
  updateDurationButtons();

  const ignoreDurationCheckbox = el('input', {
    id: 'admin-slot-ignore-duration',
    className: 'slot-ignore-duration-checkbox',
    type: 'checkbox',
    checked: Boolean(slotFormState.ignoreDurationFilter),
    onChange: (e) => {
      slotFormState.ignoreDurationFilter = Boolean(e.target.checked);
      ignoreDurationLabel.classList.toggle('checked', slotFormState.ignoreDurationFilter);
      schedulePreview({ immediate: true });
    },
  });

  const ignoreDurationLabel = el(
    'label',
    {
      className: `slot-ignore-duration-label${slotFormState.ignoreDurationFilter ? ' checked' : ''}`,
      htmlFor: 'admin-slot-ignore-duration',
    },
    ignoreDurationCheckbox,
    el(
      'span',
      { className: 'slot-ignore-duration-copy' },
      el('span', {
        className: 'slot-ignore-duration-title',
        textContent: '時間条件を無視して待機者全員に送る',
      }),
      el('span', {
        className: 'slot-ignore-duration-desc',
        textContent: 'オンにすると、メニュー所要時間が枠長より長い待機者にも案内します（休止メニュー・一時停止・1日1回制限などの基本ルールは維持されます）。',
      }),
    ),
  );

  const submitBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary btn-full',
    disabled: isPostingSuspended,
    textContent: isPostingSuspended
      ? '新規キャンセル枠の募集停止中'
      : 'キャンセル枠を登録して募集開始',
  });

  const suspendedNotice = isPostingSuspended
    ? renderBanner(
        'warning',
        billingData?.status === 'canceled'
          ? 'ご契約期間が終了しているため、新規キャンセル枠の募集は停止中です。'
          : 'お支払いが確認できていないため、新規キャンセル枠の募集は停止中です。上部バナーからお支払い方法を更新してください。',
      )
    : null;

  main.appendChild(
    el(
      'form',
      {
        className: 'card',
        noValidate: true,
        onSubmit: (e) => {
          e.preventDefault();
          if (isPostingSuspended) {
            clearEl(errorBox);
            errorBox.appendChild(
              renderBanner('error', 'ご契約状態により新規キャンセル枠の募集が停止されています。'),
            );
            return;
          }
          void withSubmitLock(submitBtn, async () => {
            clearEl(errorBox);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(slotFormState.date)) {
              errorBox.appendChild(renderBanner('error', '日付を選択してください。'));
              return;
            }
            if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(slotFormState.time)) {
              errorBox.appendChild(renderBanner('error', '開始時刻を HH:MM 形式で入力してください。'));
              return;
            }
            const durationMinutes = Number(slotFormState.durationMinutes);
            if (!Number.isInteger(durationMinutes) || durationMinutes < MIN_DURATION_MINUTES || durationMinutes > MAX_DURATION_MINUTES) {
              errorBox.appendChild(renderBanner('error', '枠長は 15〜480 分の整数で指定してください。'));
              return;
            }

            try {
              const res = await api.post('/admin/slots', {
                date: slotFormState.date,
                time: slotFormState.time,
                durationMinutes,
                ignoreDurationFilter: Boolean(slotFormState.ignoreDurationFilter),
              });
              await onRegistered(slotFormState.date, res);
            } catch (err) {
              errorBox.appendChild(renderBanner('error', err instanceof Error ? err.message : '枠の登録に失敗しました。'));
            }
          });
        },
      },
      el('h2', { className: 'card-title', textContent: 'キャンセル枠を登録' }),
      el('p', {
        className: 'card-desc',
        textContent: '開始時刻の 1 時間以上先の枠を登録できます。登録すると条件に合う待機中のお客さまへ通知され、開始 1 時間前に自動締切されます。',
      }),
      suspendedNotice,
      errorBox,
      el(
        'div',
        { className: 'form-group' },
        el('label', { className: 'form-label', htmlFor: 'admin-slot-date', textContent: '日付（カレンダー選択）' }),
        dateInput,
      ),
      el(
        'div',
        { className: 'form-group' },
        el('label', { className: 'form-label', htmlFor: 'admin-slot-time', textContent: '開始時刻' }),
        timeInput,
      ),
      el(
        'div',
        { className: 'form-group' },
        el('span', { className: 'form-label', textContent: '枠長（分）' }),
        el('div', { className: 'pill-grid' }, ...durationButtons),
        el('label', { className: 'sr-only', htmlFor: 'admin-slot-duration', textContent: '枠長（分・直接入力）' }),
        customDurationInput,
      ),
      previewBox,
      el('div', { className: 'form-group' }, ignoreDurationLabel),
      submitBtn,
    ),
  );

  schedulePreview({ immediate: true });
}

function renderSummarySection(main, opts) {
  const {
    api,
    summaryDate,
    summaryData,
    onChangeDate,
    onActionCompleted,
    onOpenReview,
    onGoRegister,
  } = opts;

  const dateInput = el('input', {
    id: 'admin-summary-date',
    className: 'input',
    type: 'date',
    value: summaryDate,
    onChange: (e) => {
      if (e.target.value) void onChangeDate(e.target.value);
    },
  });

  main.appendChild(
    el(
      'section',
      { className: 'card' },
      el('label', { className: 'form-label', htmlFor: 'admin-summary-date', textContent: '確認する日付' }),
      el(
        'div',
        { className: 'date-nav' },
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-secondary',
          textContent: '前日',
          onClick: () => void onChangeDate(shiftScheduleDate(summaryDate, -1)),
        }),
        dateInput,
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-secondary',
          textContent: '翌日',
          onClick: () => void onChangeDate(shiftScheduleDate(summaryDate, 1)),
        }),
      ),
      el(
        'div',
        { className: 'btn-row' },
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-secondary',
          textContent: '今日を表示',
          onClick: () => void onChangeDate(todayJst()),
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-secondary',
          textContent: '最新状態に更新',
          onClick: () => void onChangeDate(summaryDate),
        }),
      ),
    ),
  );

  const slotStatuses = normalizeSlotStatuses(summaryData);
  const waitingCount = Number(summaryData?.waitingCount ?? 0);
  const openCount = Number(summaryData?.openCount ?? 0);
  const reservedCount = Number(summaryData?.reservedCount ?? 0);
  const reviewingCount = Number(summaryData?.reviewingApplicationCount ?? 0);

  main.appendChild(
    el(
      'section',
      { className: 'card' },
      el('h2', { className: 'card-title', textContent: `${formatDateJa(summaryDate)} の状況` }),
      el(
        'div',
        { className: 'metrics-grid' },
        el('div', { className: 'metric-box' }, el('div', { className: 'metric-label', textContent: 'キャンセル待ち' }), el('div', { className: 'metric-value', textContent: `${waitingCount}名` })),
        el('div', { className: 'metric-box' }, el('div', { className: 'metric-label', textContent: '募集中の枠' }), el('div', { className: 'metric-value', textContent: `${openCount}枠` })),
        el('div', { className: 'metric-box' }, el('div', { className: 'metric-label', textContent: '確定済み' }), el('div', { className: 'metric-value', textContent: `${reservedCount}枠` })),
        el('div', { className: 'metric-box' }, el('div', { className: 'metric-label', textContent: '確認中の応募' }), el('div', { className: 'metric-value', textContent: `${reviewingCount}件` })),
      ),
    ),
  );

  const slotsCard = el(
    'section',
    { className: 'card' },
    el('h2', { className: 'card-title', textContent: `登録済みの枠（${slotStatuses.length}件）` }),
  );

  if (slotStatuses.length === 0) {
    slotsCard.appendChild(
      el(
        'div',
        { className: 'empty-state' },
        el('p', { textContent: 'この日に登録されているキャンセル枠はありません。' }),
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-full',
          textContent: 'この日にキャンセル枠を登録する',
          onClick: onGoRegister,
        }),
      ),
    );
    main.appendChild(slotsCard);
    return;
  }

  const stack = el('div', { className: 'list-stack' });

  for (const item of slotStatuses) {
    const slot = item.slot || item;
    const applications = Array.isArray(item.applications) ? item.applications : [];
    const duration = slot.durationMinutes ?? 30;
    const timeRange = formatSlotTimeRange(slot, duration);
    const errorBox = el('div');
    const confirmBox = el('div');

    const actionButtons = [];
    if (slot.status === 'open' || slot.status === 'blocked') {
      const nextBlocked = slot.status === 'open';
      const blockBtn = el('button', {
        type: 'button',
        className: 'btn btn-sm btn-secondary',
        textContent: nextBlocked ? '一時停止' : '募集再開',
        onClick: () => {
          void withSubmitLock(blockBtn, async () => {
            clearEl(errorBox);
            try {
              await api.post(`/admin/slots/${encodeURIComponent(slot.id)}/block`, {
                blocked: nextBlocked,
              });
              await onActionCompleted(nextBlocked ? '募集を一時停止しました。' : '募集を再開しました。');
            } catch (err) {
              errorBox.appendChild(renderBanner('error', err instanceof Error ? err.message : '操作に失敗しました。'));
            }
          });
        },
      });
      actionButtons.push(blockBtn);

      const cancelTrigger = el('button', {
        type: 'button',
        className: 'btn btn-sm btn-danger-outline',
        textContent: '募集取り消し',
        onClick: () => {
          clearEl(confirmBox);
          confirmBox.appendChild(
            createInlineConfirm({
              message: `${timeRange} の募集を取り消しますか？応募中のお客さまへ募集終了の通知が送信されます。`,
              confirmLabel: '募集を取り消す',
              onCancel: () => clearEl(confirmBox),
              onConfirm: async () => {
                clearEl(errorBox);
                try {
                  await api.post(`/admin/slots/${encodeURIComponent(slot.id)}/cancel`, {});
                  await onActionCompleted('募集を取り消しました。');
                } catch (err) {
                  errorBox.appendChild(renderBanner('error', err instanceof Error ? err.message : '取り消しに失敗しました。'));
                }
              },
            }),
          );
        },
      });
      actionButtons.push(cancelTrigger);
    }

    const appRows = applications.map((app) => {
      const serviceText = app.menuName || app.freeTextMenu || '';
      const infoText = [
        app.customerName || '応募者',
        visitTypeLabel(app.visitType),
        serviceText,
      ].filter(Boolean).join(' / ');

      return el(
        'div',
        { className: 'sub-app-row' },
        el(
          'div',
          null,
          el('div', { textContent: infoText }),
          el('span', {
            className: `badge badge-${app.status || 'queued'}`,
            textContent: applicationStatusLabel(app.status),
          }),
        ),
        app.status === 'reviewing'
          ? el('button', {
              type: 'button',
              className: 'btn btn-sm btn-primary',
              textContent: '確認する',
              onClick: () => onOpenReview(slot.id, app.id),
            })
          : null,
      );
    });

    stack.appendChild(
      el(
        'article',
        { className: 'list-item' },
        el(
          'div',
          { className: 'list-item-header' },
          el(
            'div',
            null,
            el('h3', { className: 'list-item-title', textContent: timeRange }),
            el('p', { className: 'list-item-sub', textContent: `枠長：${duration}分 / 応募：${applications.length}件` }),
          ),
          el('span', {
            className: `badge badge-${slot.status || 'open'}`,
            textContent: slotStatusLabel(slot.status),
          }),
        ),
        ...appRows,
        actionButtons.length > 0 ? el('div', { className: 'btn-row' }, ...actionButtons) : null,
        errorBox,
        confirmBox,
      ),
    );
  }

  slotsCard.appendChild(stack);
  main.appendChild(slotsCard);
}

function renderMenusSection(main, { api, menusData, menuFormState, onMenusChanged }) {
  const errorBox = el('div');

  const nameInput = el('input', {
    id: 'admin-menu-name',
    className: 'input',
    type: 'text',
    maxLength: MAX_MENU_NAME_LENGTH,
    placeholder: '例：カット',
    value: menuFormState.name,
    onInput: (e) => {
      menuFormState.name = e.target.value;
    },
  });

  const durationInput = el('input', {
    id: 'admin-menu-duration',
    className: 'input',
    type: 'number',
    inputMode: 'numeric',
    min: MIN_DURATION_MINUTES,
    max: MAX_DURATION_MINUTES,
    step: 5,
    value: String(menuFormState.durationMinutes),
    onInput: (e) => {
      const parsed = Number(e.target.value);
      if (Number.isFinite(parsed)) {
        menuFormState.durationMinutes = parsed;
      }
      updatePills();
    },
  });

  const pills = [];
  const updatePills = () => {
    for (const btn of pills) {
      const selected = Number(btn.dataset.minutes) === menuFormState.durationMinutes;
      btn.setAttribute('aria-pressed', String(selected));
      btn.classList.toggle('selected', selected);
    }
  };
  for (const minutes of SLOT_DURATION_OPTIONS) {
    const btn = el('button', {
      type: 'button',
      className: 'pill-btn',
      'data-minutes': String(minutes),
      textContent: `${minutes}分`,
      onClick: () => {
        menuFormState.durationMinutes = minutes;
        durationInput.value = String(minutes);
        updatePills();
      },
    });
    pills.push(btn);
  }
  updatePills();

  const priceInput = el('input', {
    id: 'admin-menu-price',
    className: 'input',
    type: 'number',
    inputMode: 'numeric',
    min: 0,
    max: MAX_PRICE_YEN,
    step: 1,
    placeholder: '例：8800（未入力可）',
    value: menuFormState.priceYen,
    onInput: (e) => {
      menuFormState.priceYen = e.target.value;
    },
  });

  const addBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary btn-full',
    textContent: 'メニューを追加',
  });

  main.appendChild(
    el(
      'form',
      {
        className: 'card',
        noValidate: true,
        onSubmit: (e) => {
          e.preventDefault();
          void withSubmitLock(addBtn, async () => {
            clearEl(errorBox);
            const name = normalizeInlineText(menuFormState.name);
            if (name.length < 1 || name.length > MAX_MENU_NAME_LENGTH) {
              errorBox.appendChild(renderBanner('error', 'メニュー名は 1〜40 文字で入力してください。'));
              return;
            }
            const durationMinutes = Number(menuFormState.durationMinutes);
            if (!Number.isInteger(durationMinutes) || durationMinutes < MIN_DURATION_MINUTES || durationMinutes > MAX_DURATION_MINUTES) {
              errorBox.appendChild(renderBanner('error', '所要時間は 15〜480 分の整数で入力してください。'));
              return;
            }
            const parsedPrice = parseOptionalPriceYen(menuFormState.priceYen);
            if (!parsedPrice.ok) {
              errorBox.appendChild(renderBanner('error', '単価は 0〜1,000,000 円の整数で入力してください。'));
              return;
            }
            try {
              const payload = {
                name,
                durationMinutes,
                ...(parsedPrice.value !== null && { priceYen: parsedPrice.value }),
              };
              await api.post('/admin/menus', payload);
              menuFormState.name = '';
              menuFormState.priceYen = '';
              await onMenusChanged(`メニュー「${name}」を追加しました。`);
            } catch (err) {
              errorBox.appendChild(renderBanner('error', err instanceof Error ? err.message : 'メニューの追加に失敗しました。'));
            }
          });
        },
      },
      el('h2', { className: 'card-title', textContent: 'メニューを追加' }),
      errorBox,
      el(
        'div',
        { className: 'form-group' },
        el('label', { className: 'form-label', htmlFor: 'admin-menu-name', textContent: 'メニュー名（40文字以内）' }),
        nameInput,
      ),
      el(
        'div',
        { className: 'form-group' },
        el('span', { className: 'form-label', textContent: '所要時間（分）' }),
        el('div', { className: 'pill-grid' }, ...pills),
        el('label', { className: 'sr-only', htmlFor: 'admin-menu-duration', textContent: '所要時間（分・直接入力）' }),
        durationInput,
      ),
      el(
        'div',
        { className: 'form-group' },
        el('label', { className: 'form-label', htmlFor: 'admin-menu-price', textContent: '単価（円・任意）' }),
        priceInput,
        el('p', { className: 'form-help', textContent: '税込の金額を設定すると、予約確定時の回復売上に自動反映されます。' }),
      ),
      addBtn,
    ),
  );

  const listCard = el(
    'section',
    { className: 'card' },
    el('h2', { className: 'card-title', textContent: `登録済みメニュー（${menusData.length}件）` }),
  );

  if (menusData.length === 0) {
    listCard.appendChild(
      el(
        'div',
        { className: 'empty-state' },
        el('p', { textContent: '登録されているメニューはありません。メニュー未登録時は、お客さまが希望施術を自由入力する形式になります。' }),
      ),
    );
    main.appendChild(listCard);
    return;
  }

  const stack = el('div', { className: 'list-stack' });
  for (const menu of menusData) {
    const isActive = menu.active !== false;
    const itemError = el('div');
    const editPriceInputId = `admin-menu-price-${menu.id}`;
    const editPriceInput = el('input', {
      id: editPriceInputId,
      className: 'input',
      type: 'number',
      inputMode: 'numeric',
      min: 0,
      max: MAX_PRICE_YEN,
      step: 1,
      placeholder: '単価（円・未設定）',
      value: typeof menu.priceYen === 'number' ? String(menu.priceYen) : '',
    });

    const savePriceBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm btn-secondary',
      textContent: '単価を保存',
      onClick: () => {
        void withSubmitLock(savePriceBtn, async () => {
          clearEl(itemError);
          const parsedPrice = parseOptionalPriceYen(editPriceInput.value);
          if (!parsedPrice.ok) {
            itemError.appendChild(renderBanner('error', '単価は 0〜1,000,000 円の整数で入力してください。'));
            return;
          }
          try {
            await api.patch(`/admin/menus/${encodeURIComponent(menu.id)}`, {
              priceYen: parsedPrice.value,
            });
            await onMenusChanged(
              parsedPrice.value === null
                ? `「${menu.name}」の単価をクリアしました。`
                : `「${menu.name}」の単価を ${parsedPrice.value.toLocaleString('ja-JP')}円 に更新しました。`,
            );
          } catch (err) {
            itemError.appendChild(renderBanner('error', err instanceof Error ? err.message : '単価の更新に失敗しました。'));
          }
        });
      },
    });

    const clearPriceBtn = typeof menu.priceYen === 'number'
      ? el('button', {
          type: 'button',
          className: 'btn btn-sm btn-secondary',
          textContent: 'クリア',
          onClick: () => {
            void withSubmitLock(clearPriceBtn, async () => {
              clearEl(itemError);
              try {
                await api.patch(`/admin/menus/${encodeURIComponent(menu.id)}`, {
                  priceYen: null,
                });
                await onMenusChanged(`「${menu.name}」の単価をクリアしました。`);
              } catch (err) {
                itemError.appendChild(renderBanner('error', err instanceof Error ? err.message : '単価のクリアに失敗しました。'));
              }
            });
          },
        })
      : null;

    const toggleBtn = el('button', {
      type: 'button',
      className: `btn btn-sm ${isActive ? 'btn-secondary' : 'btn-primary'}`,
      textContent: isActive ? '休止にする' : '受付中にする',
      onClick: () => {
        void withSubmitLock(toggleBtn, async () => {
          clearEl(itemError);
          try {
            await api.patch(`/admin/menus/${encodeURIComponent(menu.id)}`, {
              active: !isActive,
            });
            await onMenusChanged(
              !isActive ? `「${menu.name}」を受付中にしました。` : `「${menu.name}」を休止中にしました。`,
            );
          } catch (err) {
            itemError.appendChild(renderBanner('error', err instanceof Error ? err.message : '更新に失敗しました。'));
          }
        });
      },
    });

    stack.appendChild(
      el(
        'article',
        { className: 'list-item' },
        el(
          'div',
          { className: 'list-item-header' },
          el(
            'div',
            null,
            el('h3', { className: 'list-item-title', textContent: menu.name }),
            el('p', {
              className: 'list-item-sub',
              textContent: `所要時間：${menu.durationMinutes}分 / 単価：${formatMenuPrice(menu.priceYen)}`,
            }),
          ),
          el('span', {
            className: `badge ${isActive ? 'badge-active' : 'badge-inactive'}`,
            textContent: isActive ? '受付中' : '休止中',
          }),
        ),
        el(
          'div',
          { className: 'form-group' },
          el('label', { className: 'form-label', htmlFor: editPriceInputId, textContent: '単価（円・任意）' }),
          el('div', { className: 'date-nav' }, editPriceInput, savePriceBtn, clearPriceBtn),
        ),
        toggleBtn,
        itemError,
      ),
    );
  }

  listCard.appendChild(stack);
  main.appendChild(listCard);
}

function renderReportSection(main, opts) {
  const {
    api,
    reportMonth,
    currentMonth,
    reportData,
    recoveriesData,
    reportSettings,
    onSelectMonth,
    onRecoveryUpdated,
    onSettingsUpdated,
    onGoRegister,
  } = opts;

  const report = reportData?.report || {
    month: reportMonth,
    slotsPosted: 0,
    applications: 0,
    filled: 0,
    fillRate: null,
    amountTotalYen: 0,
    unpricedCount: 0,
    newCount: 0,
    returningCount: 0,
    waitlistAdded: 0,
  };
  const history = Array.isArray(reportData?.history) ? reportData.history : [];
  const recoveries = Array.isArray(recoveriesData) ? recoveriesData : [];
  const isCurrentMonth = reportMonth === currentMonth;
  const prevMonth = shiftYearMonthStr(reportMonth, -1);
  const nextMonth = shiftYearMonthStr(reportMonth, 1);
  const canGoNext = reportMonth < currentMonth;

  // 1. Monthly KPI summary card
  const summaryCard = el(
    'section',
    { className: 'card report-summary-card' },
    el(
      'div',
      { className: 'report-section-head' },
      el('h2', {
        className: 'card-title',
        textContent: isCurrentMonth
          ? `今月の回復実績（${formatMonthJa(reportMonth)}）`
          : `${formatMonthJa(reportMonth)}の回復実績`,
      }),
      !isCurrentMonth
        ? el('button', {
            type: 'button',
            className: 'btn btn-link report-reset-btn',
            textContent: '今月へ戻る',
            onClick: () => void onSelectMonth(currentMonth),
          })
        : null,
    ),
    el(
      'div',
      { className: 'report-month-nav', role: 'group', 'aria-label': '表示月の切り替え' },
      el('button', {
        type: 'button',
        className: 'btn btn-secondary report-month-btn',
        textContent: '前月',
        onClick: () => void onSelectMonth(prevMonth),
      }),
      el('div', {
        className: 'report-month-label',
        textContent: formatMonthJa(reportMonth),
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary report-month-btn',
        textContent: '翌月',
        disabled: !canGoNext,
        onClick: () => {
          if (canGoNext) void onSelectMonth(nextMonth);
        },
      }),
    ),
    el(
      'div',
      { className: 'report-hero' },
      el(
        'div',
        { className: 'report-kpi' },
        el('div', { className: 'report-kpi-label', textContent: '回復金額の合計' }),
        el('div', {
          className: 'report-kpi-value report-kpi-amount',
          textContent: formatYen(report.amountTotalYen),
        }),
      ),
      el(
        'div',
        { className: 'report-kpi' },
        el('div', { className: 'report-kpi-label', textContent: '埋まった枠' }),
        el('div', {
          className: 'report-kpi-value',
          textContent: `${Number(report.filled || 0)}件`,
        }),
      ),
    ),
  );

  if (Number(report.unpricedCount || 0) > 0) {
    summaryCard.appendChild(
      el('p', {
        className: 'report-unpriced-note is-warning',
        textContent: `金額未入力：${report.unpricedCount}件（金額未入力の枠も埋まった枠の件数に含まれます）`,
      }),
    );
  }

  if (Number(report.filled || 0) === 0) {
    summaryCard.appendChild(
      el(
        'div',
        { className: 'report-positive-box' },
        el('p', {
          className: 'report-positive-text',
          textContent: buildPositiveZeroMessage(report),
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-full',
          textContent: '空き枠を登録する',
          onClick: onGoRegister,
        }),
      ),
    );
  }

  summaryCard.appendChild(
    el(
      'dl',
      { className: 'report-stats-grid' },
      el(
        'div',
        { className: 'report-stat-cell' },
        el('dt', { className: 'report-stat-label', textContent: '募集した枠' }),
        el('dd', { className: 'report-stat-value', textContent: `${Number(report.slotsPosted || 0)}枠` }),
        el('dd', {
          className: 'report-stat-sub',
          textContent: `埋まり率 ${formatFillRate(report.fillRate)}`,
        }),
      ),
      el(
        'div',
        { className: 'report-stat-cell' },
        el('dt', { className: 'report-stat-label', textContent: '応募数' }),
        el('dd', { className: 'report-stat-value', textContent: `${Number(report.applications || 0)}件` }),
      ),
      el(
        'div',
        { className: 'report-stat-cell' },
        el('dt', { className: 'report-stat-label', textContent: '新規 / 再来' }),
        el('dd', {
          className: 'report-stat-value',
          textContent: `新規 ${Number(report.newCount || 0)}人 / 再来 ${Number(report.returningCount || 0)}人`,
        }),
      ),
      el(
        'div',
        { className: 'report-stat-cell' },
        el('dt', { className: 'report-stat-label', textContent: 'キャンセル待ち登録' }),
        el('dd', {
          className: 'report-stat-value',
          textContent: `＋${Number(report.waitlistAdded || 0)}人`,
        }),
      ),
    ),
  );

  main.appendChild(summaryCard);

  // 2. 6-month trend card (no external chart library)
  const trendCard = el(
    'section',
    { className: 'card' },
    el('h2', { className: 'card-title', textContent: '月別の推移（直近6か月）' }),
    el('p', {
      className: 'card-desc',
      textContent: '月をタップすると、その月の実績と金額を確認・修正できます。',
    }),
  );

  const maxAmount = history.reduce((max, item) => Math.max(max, Number(item?.amountTotalYen || 0)), 0);
  const maxFilled = history.reduce((max, item) => Math.max(max, Number(item?.filled || 0)), 0);
  const trendList = el('div', { className: 'report-trend-list', role: 'list' });

  for (const item of history) {
    const itemMonth = item.month;
    const itemAmount = Number(item.amountTotalYen || 0);
    const itemFilled = Number(item.filled || 0);
    const isSelected = itemMonth === reportMonth;
    const ratio = maxAmount > 0
      ? itemAmount / maxAmount
      : (maxFilled > 0 ? itemFilled / maxFilled : 0);
    const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));

    const fillBar = el('div', {
      className: `report-bar-fill${pct > 0 ? ' has-value' : ''}`,
    });
    if (fillBar.style) {
      fillBar.style.width = `${pct}%`;
    }

    trendList.appendChild(
      el(
        'button',
        {
          type: 'button',
          role: 'listitem',
          className: `report-trend-row${isSelected ? ' active' : ''}`,
          'data-month': itemMonth,
          'aria-current': isSelected ? 'true' : undefined,
          onClick: () => {
            if (!isSelected) void onSelectMonth(itemMonth);
          },
        },
        el(
          'div',
          { className: 'report-trend-top' },
          el('span', { className: 'report-trend-month', textContent: formatMonthJa(itemMonth) }),
          el(
            'span',
            { className: 'report-trend-metrics' },
            `${itemFilled}件 / ${formatYen(itemAmount)}`,
          ),
        ),
        el('div', { className: 'report-bar-track', 'aria-hidden': 'true' }, fillBar),
      ),
    );
  }

  trendCard.appendChild(trendList);
  main.appendChild(trendCard);

  // 3. Confirmed recoveries list with inline amount entry / update / clear
  const recoveriesCard = el(
    'section',
    { className: 'card' },
    el('h2', {
      className: 'card-title',
      textContent: `${formatMonthJa(reportMonth)}の確定済み実績（${recoveries.length}件）`,
    }),
    el(
      'div',
      { className: 'report-unpriced-summary' },
      el('p', {
        className: `report-unpriced-count${Number(report.unpricedCount || 0) > 0 ? ' is-warning' : ''}`,
        textContent: `金額未入力：${Number(report.unpricedCount || 0)}件`,
      }),
      el('p', {
        className: 'card-desc',
        textContent: '金額未入力でも埋まった枠の件数には含まれます。あとから金額を入力・修正できます。',
      }),
    ),
  );

  if (recoveries.length === 0) {
    recoveriesCard.appendChild(
      el('p', {
        className: 'report-empty-inline',
        textContent: `${formatMonthJa(reportMonth)}に確定した予約枠はありません。`,
      }),
    );
  } else {
    const list = el('div', { className: 'report-recovery-list' });
    for (const rec of recoveries) {
      const itemError = el('div');
      const timeRange = rec.timeRange || formatSlotTimeRange(rec, rec.durationMinutes);
      const visitText = rec.visitTypeLabel || shortVisitTypeLabel(rec.visitType);
      const hasAmount = typeof rec.amountYen === 'number';
      const sourceText = formatAmountSourceLabel(rec.amountSource);
      const amountInputId = `report-recovery-amount-${rec.slotId}`;

      const amountInput = el('input', {
        id: amountInputId,
        className: 'input report-amount-input',
        type: 'number',
        inputMode: 'numeric',
        min: 0,
        max: MAX_PRICE_YEN,
        step: 1,
        placeholder: '金額（円）',
        value: hasAmount ? String(rec.amountYen) : '',
      });

      const saveBtn = el('button', {
        type: 'button',
        className: `btn btn-sm report-amount-btn ${hasAmount ? 'btn-secondary' : 'btn-primary'}`,
        textContent: '保存',
        onClick: () => {
          void withSubmitLock(saveBtn, async () => {
            clearEl(itemError);
            const parsed = parseOptionalPriceYen(amountInput.value);
            if (!parsed.ok) {
              itemError.appendChild(renderBanner('error', '金額は 0〜1,000,000 円の整数で入力してください。'));
              return;
            }
            try {
              await api.patch(`/admin/recoveries/${encodeURIComponent(rec.slotId)}`, {
                amountYen: parsed.value,
              });
              await onRecoveryUpdated(
                parsed.value === null
                  ? `${timeRange} の金額をクリアしました。`
                  : `${timeRange} の金額を ${formatYen(parsed.value)} に保存しました。`,
              );
            } catch (err) {
              itemError.appendChild(
                renderBanner('error', err instanceof Error ? err.message : '金額の保存に失敗しました。'),
              );
            }
          });
        },
      });

      const clearBtn = hasAmount
        ? el('button', {
            type: 'button',
            className: 'btn btn-sm btn-secondary report-amount-btn',
            textContent: 'クリア',
            onClick: () => {
              void withSubmitLock(clearBtn, async () => {
                clearEl(itemError);
                try {
                  await api.patch(`/admin/recoveries/${encodeURIComponent(rec.slotId)}`, {
                    amountYen: null,
                  });
                  await onRecoveryUpdated(`${timeRange} の金額をクリアしました。`);
                } catch (err) {
                  itemError.appendChild(
                    renderBanner('error', err instanceof Error ? err.message : '金額のクリアに失敗しました。'),
                  );
                }
              });
            },
          })
        : null;

      list.appendChild(
        el(
          'article',
          { className: 'report-recovery-item', 'data-slot-id': rec.slotId },
          el(
            'div',
            { className: 'report-recovery-head' },
            el(
              'div',
              { className: 'report-recovery-info' },
              el('h3', { className: 'report-recovery-time', textContent: timeRange }),
              el('p', {
                className: 'report-recovery-meta',
                textContent: `${rec.menuLabel || 'メニュー未設定'} ・ ${visitText}`,
              }),
            ),
            el(
              'div',
              { className: 'report-recovery-price' },
              el('div', {
                className: `report-recovery-amount${hasAmount ? '' : ' is-unpriced'}`,
                textContent: hasAmount ? formatYen(rec.amountYen) : '金額未入力',
              }),
              sourceText
                ? el('div', { className: 'report-recovery-source', textContent: sourceText })
                : null,
            ),
          ),
          el(
            'div',
            { className: 'report-amount-row' },
            el('label', { className: 'sr-only', htmlFor: amountInputId, textContent: `${timeRange}の金額（円）` }),
            amountInput,
            saveBtn,
            clearBtn,
          ),
          itemError,
        ),
      );
    }
    recoveriesCard.appendChild(list);
  }

  main.appendChild(recoveriesCard);

  // 4. Monthly report Push setting card (ON/OFF switch)
  const settingsError = el('div');
  const isPushEnabled = reportSettings?.monthlyPushEnabled !== false;
  let savingSetting = false;

  const pushCheckbox = el('input', {
    id: 'admin-report-push-toggle',
    className: 'report-switch-input',
    type: 'checkbox',
    role: 'switch',
    checked: isPushEnabled,
    'aria-checked': String(isPushEnabled),
    onChange: async (e) => {
      if (savingSetting) return;
      savingSetting = true;
      clearEl(settingsError);
      const nextEnabled = Boolean(e.target.checked);
      pushCheckbox.disabled = true;
      pushCheckbox.setAttribute('aria-busy', 'true');
      try {
        const res = await api.put('/admin/report-settings', {
          monthlyPushEnabled: nextEnabled,
        });
        const saved = res?.settings || { monthlyPushEnabled: nextEnabled };
        onSettingsUpdated(
          saved,
          nextEnabled
            ? '毎月1日の月次レポート通知を ON にしました。'
            : '毎月1日の月次レポート通知を OFF にしました。',
        );
      } catch (err) {
        pushCheckbox.checked = !nextEnabled;
        pushCheckbox.setAttribute('aria-checked', String(!nextEnabled));
        settingsError.appendChild(
          renderBanner('error', err instanceof Error ? err.message : '通知設定の保存に失敗しました。'),
        );
      } finally {
        savingSetting = false;
        pushCheckbox.disabled = false;
        pushCheckbox.removeAttribute('aria-busy');
      }
    },
  });

  main.appendChild(
    el(
      'section',
      { className: 'card' },
      el('h2', { className: 'card-title', textContent: '月次レポート通知の設定' }),
      el(
        'div',
        { className: 'report-switch-row' },
        el(
          'div',
          { className: 'report-switch-copy' },
          el('label', {
            className: 'report-switch-label',
            htmlFor: 'admin-report-push-toggle',
            textContent: '毎月1日のレポート通知',
          }),
          el('p', {
            className: 'card-desc',
            textContent: 'OFF にすると毎月1日のレポート通知が届かなくなります。レポート画面はいつでも見られます。',
          }),
        ),
        el(
          'label',
          { className: 'report-switch', htmlFor: 'admin-report-push-toggle' },
          pushCheckbox,
          el('span', { className: 'report-switch-track', 'aria-hidden': 'true' }),
          el('span', {
            className: 'report-switch-state',
            textContent: isPushEnabled ? 'ON' : 'OFF',
          }),
        ),
      ),
      settingsError,
    ),
  );
}

async function mountAdminReviewView(ctx) {
  const { root, api, route, navigate, isActive = () => true } = ctx;
  const { slotId, applicationId } = route;

  if (!slotId || !applicationId) {
    clearEl(root);
    renderAdminHeader(root, { title: '応募内容の確認' });
    root.appendChild(
      el(
        'main',
        { className: 'container' },
        el(
          'section',
          { className: 'card' },
          renderBanner('error', '対象の応募情報（slotId / applicationId）が指定されていません。'),
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-full',
            textContent: 'スタッフ管理メニューへ戻る',
            onClick: () => navigate({ mode: 'admin', view: 'admin', section: 'summary' }),
          }),
        ),
      ),
    );
    return;
  }

  let detail = await api.get(
    `/admin/slots/${encodeURIComponent(slotId)}/applications/${encodeURIComponent(applicationId)}`,
  );
  let bannerState = null;

  const reloadDetail = async () => {
    detail = await api.get(
      `/admin/slots/${encodeURIComponent(slotId)}/applications/${encodeURIComponent(applicationId)}`,
    );
  };

  const render = () => {
    if (!isActive()) return;
    if (typeof disposeCurrentSection === 'function') {
      disposeCurrentSection();
      disposeCurrentSection = null;
    }
    clearEl(root);
    renderAdminHeader(root, {
      title: '応募内容の確認',
      subtitle: '予約台帳をご確認のうえ OK または見送りを選んでください',
    });

    const main = el('main', { className: 'container' });
    if (bannerState) {
      main.appendChild(renderBanner(bannerState.type, bannerState.message));
    }

    const app = detail?.application || detail;
    const slot = detail?.slot;
    const durationMinutes = detail?.durationMinutes ?? slot?.durationMinutes ?? 30;
    const timeRange = detail?.timeRange || formatSlotTimeRange(slot, durationMinutes);
    const serviceLabel = app?.menuName ? 'メニュー' : '希望施術';
    const serviceValue = app?.menuName || app?.freeTextMenu || '未指定';
    const deadlineText = formatDateTimeJst(app?.reviewDeadlineAt);

    const card = el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'list-item-header' },
        el('h2', { className: 'card-title', textContent: '応募詳細' }),
        el('span', {
          className: `badge badge-${app?.status || 'reviewing'}`,
          textContent: applicationStatusLabel(app?.status),
        }),
      ),
      el(
        'dl',
        { className: 'summary-dl' },
        el('dt', { textContent: '対象枠' }),
        el('dd', { textContent: `${timeRange}（${durationMinutes}分）` }),
        el('dt', { textContent: 'お名前' }),
        el('dd', { textContent: app?.customerName || '未設定' }),
        el('dt', { textContent: 'ご来店区分' }),
        el('dd', { textContent: visitTypeLabel(app?.visitType) }),
        el('dt', { textContent: serviceLabel }),
        el('dd', { textContent: serviceValue }),
        deadlineText ? el('dt', { textContent: '確認期限' }) : null,
        deadlineText ? el('dd', { textContent: deadlineText }) : null,
      ),
    );

    const errorBox = el('div');
    const confirmBox = el('div');

    if (app?.status === 'reviewing') {
      const approveBtn = el('button', {
        type: 'button',
        className: 'btn btn-primary btn-full',
        textContent: 'OK（予約を確定する）',
        onClick: () => {
          clearEl(confirmBox);
          confirmBox.appendChild(
            createInlineConfirm({
              message: 'この応募を OK 確定しますか？お客さまへ予約確定の LINE 通知が送信されます。',
              confirmLabel: 'OK で確定する',
              confirmClass: 'btn-primary',
              onCancel: () => clearEl(confirmBox),
              onConfirm: async () => {
                clearEl(errorBox);
                try {
                  await api.post(
                    `/admin/slots/${encodeURIComponent(slotId)}/applications/${encodeURIComponent(applicationId)}/approve`,
                    {},
                  );
                  await reloadDetail();
                  bannerState = {
                    type: 'success',
                    message: '予約を確定しました。お客さまへ確定通知を送信しました。',
                  };
                  render();
                } catch (err) {
                  errorBox.appendChild(renderBanner('error', err instanceof Error ? err.message : '確定処理に失敗しました。'));
                }
              },
            }),
          );
        },
      });

      const rejectBtn = el('button', {
        type: 'button',
        className: 'btn btn-danger-outline btn-full',
        textContent: '見送り（次の候補へ）',
        onClick: () => {
          clearEl(confirmBox);
          confirmBox.appendChild(
            createInlineConfirm({
              message: 'この応募を見送りますか？次の応募者がいれば自動で繰り上がります。',
              confirmLabel: '見送りを確定',
              confirmClass: 'btn-danger',
              onCancel: () => clearEl(confirmBox),
              onConfirm: async () => {
                clearEl(errorBox);
                try {
                  const res = await api.post(
                    `/admin/slots/${encodeURIComponent(slotId)}/applications/${encodeURIComponent(applicationId)}/reject`,
                    {},
                  );
                  await reloadDetail();
                  const promotedMsg = res?.status === 'promoted'
                    ? '見送り処理が完了し、次の応募者へ繰り上げました。'
                    : '見送り処理が完了しました。';
                  bannerState = { type: 'info', message: promotedMsg };
                  render();
                } catch (err) {
                  errorBox.appendChild(renderBanner('error', err instanceof Error ? err.message : '見送り処理に失敗しました。'));
                }
              },
            }),
          );
        },
      });

      card.appendChild(errorBox);
      card.appendChild(confirmBox);
      card.appendChild(approveBtn);
      card.appendChild(rejectBtn);
    } else {
      card.appendChild(
        renderBanner('info', `この応募は現在「${applicationStatusLabel(app?.status)}」のため、OK / 見送り操作は行えません。`),
      );
    }

    main.appendChild(card);
    main.appendChild(
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-full',
        textContent: 'スタッフ管理メニューへ戻る',
        onClick: () => navigate({ mode: 'admin', view: 'admin', section: 'summary' }),
      }),
    );

    root.appendChild(main);
  };

  render();
}

export async function mountAdminView(ctx) {
  if (ctx.isActive?.() === false) return;
  const me = await ctx.api.get('/me');
  if (ctx.isActive?.() === false) return;
  if (!me?.isStaff) {
    renderNonStaffIdView(ctx, me?.userId);
    return;
  }

  if (ctx.route.view === 'admin-review') {
    await mountAdminReviewView(ctx);
    return;
  }

  await mountAdminDashboard(ctx);
}

registerView('admin', mountAdminView);
