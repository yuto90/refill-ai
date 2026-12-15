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
  const { root, api, route, navigate } = ctx;
  let activeSection = route.section === 'summary' || route.section === 'menus' ? route.section : 'register';
  const defaultTiming = defaultAdminTimeJst();
  let summaryDate = todayJst();
  let summaryData = null;
  let menusData = null;
  let bannerState = null;

  const slotFormState = {
    date: defaultTiming.date,
    time: defaultTiming.time,
    durationMinutes: 60,
  };

  const menuFormState = {
    name: '',
    durationMinutes: 60,
    priceYen: '',
  };

  const loadSummary = async (date) => {
    summaryDate = date;
    summaryData = await api.get(`/admin/summary?date=${encodeURIComponent(date)}`);
  };

  const loadMenus = async () => {
    const res = await api.get('/admin/menus');
    menusData = normalizeMenusList(res);
  };

  const switchSection = async (nextSection, { preserveBanner = false } = {}) => {
    activeSection = nextSection;
    if (!preserveBanner) bannerState = null;
    if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
      const qs = nextSection === 'register' ? '?view=admin' : `?view=admin&section=${encodeURIComponent(nextSection)}`;
      history.replaceState(null, '', qs);
    }
    try {
      if (nextSection === 'summary') {
        await loadSummary(summaryDate);
      } else if (nextSection === 'menus') {
        await loadMenus();
      }
    } catch (err) {
      bannerState = { type: 'error', message: err instanceof Error ? err.message : 'データの読み込みに失敗しました。' };
    }
    render();
  };

  const render = () => {
    clearEl(root);
    renderAdminHeader(root, {
      title: 'スタッフ管理メニュー',
      subtitle: 'キャンセル枠の登録・状況確認・メニュー管理',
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
      { className: 'tabs tabs-3', role: 'tablist', 'aria-label': 'スタッフ管理メニュー' },
      ...[
        ['register', '枠登録'],
        ['summary', '日別状況'],
        ['menus', 'メニュー管理'],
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

    if (bannerState) {
      main.appendChild(renderBanner(bannerState.type, bannerState.message));
    }

    if (activeSection === 'register') {
      renderSlotRegisterSection(main, {
        api,
        slotFormState,
        onRegistered: async (registeredDate, res) => {
          const exists = res?.status === 'exists';
          bannerState = {
            type: exists ? 'info' : 'success',
            message: exists
              ? '指定された日時のキャンセル枠はすでに登録済みです。'
              : `${formatDateJa(registeredDate)} ${slotFormState.time}（${slotFormState.durationMinutes}分）のキャンセル枠を登録し、募集を開始しました。`,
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

    root.appendChild(main);
  };

  if (activeSection === 'summary') {
    await loadSummary(summaryDate);
  } else if (activeSection === 'menus') {
    await loadMenus();
  }
  render();
}

function renderSlotRegisterSection(main, { api, slotFormState, onRegistered }) {
  const minDate = todayJst();
  const maxDate = shiftScheduleDate(minDate, 365);
  const errorBox = el('div');

  const dateInput = el('input', {
    id: 'admin-slot-date',
    className: 'input',
    type: 'date',
    min: minDate,
    max: maxDate,
    value: slotFormState.date,
    onChange: (e) => {
      slotFormState.date = e.target.value;
    },
  });

  const timeInput = el('input', {
    id: 'admin-slot-time',
    className: 'input',
    type: 'time',
    value: slotFormState.time,
    onChange: (e) => {
      slotFormState.time = e.target.value;
    },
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
      const parsed = Number(e.target.value);
      if (Number.isFinite(parsed)) {
        slotFormState.durationMinutes = parsed;
      }
      updateDurationButtons();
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
      },
    });
    durationButtons.push(btn);
  }
  updateDurationButtons();

  const submitBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary btn-full',
    textContent: 'キャンセル枠を登録して募集開始',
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
      submitBtn,
    ),
  );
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

async function mountAdminReviewView(ctx) {
  const { root, api, route, navigate } = ctx;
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
  const me = await ctx.api.get('/me');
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
