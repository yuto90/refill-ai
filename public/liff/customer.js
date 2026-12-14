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

function buildOpenSlotsGuidance(openSlots, { targetDate, navigate, compact = false } = {}) {
  const validSlots = normalizeOpenSlots(openSlots);
  if (validSlots.length === 0) return null;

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
      { className: 'open-slots-panel', role: 'region', 'aria-label': 'この日に募集中の空き枠' },
      el('p', { className: 'open-slots-heading', textContent: 'この日に募集中の空き枠があります' }),
      el('div', { className: 'open-slots-list' }, ...slotItems),
    );
  }

  return el(
    'section',
    { className: 'card open-slots-card', role: 'region', 'aria-label': 'この日に募集中の空き枠' },
    el('h2', { className: 'card-title open-slots-title', textContent: 'この日に募集中の空き枠があります' }),
    el('p', {
      className: 'card-desc',
      textContent: targetDate
        ? `${formatDateJa(targetDate)} にすぐ応募できるキャンセル枠があります。`
        : 'すぐ応募できるキャンセル枠があります。',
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

async function mountCustomerTabs(ctx, activeTab) {
  const { root, api, navigate } = ctx;
  const [config, me] = await Promise.all([
    api.get('/config', { auth: false }),
    api.get('/me'),
  ]);

  const activeMenus = extractActiveMenus(config);
  const storeHasMenus = hasAnyRegisteredMenus(config, activeMenus);

  let currentTab = activeTab === 'manage' ? 'manage' : 'register';
  let currentProfile = me?.profile || null;
  let currentWaitlists = Array.isArray(me?.waitlists) ? me.waitlists : [];
  let editingProfile = false;
  let bannerState = null;
  let recentRegistration = null;

  const refreshMe = async () => {
    const latest = await api.get('/me');
    currentProfile = latest?.profile || null;
    currentWaitlists = Array.isArray(latest?.waitlists) ? latest.waitlists : [];
  };

  const render = () => {
    clearEl(root);

    const activeWaitlists = currentWaitlists
      .filter((w) => !w.status || w.status === 'waiting')
      .slice()
      .sort((a, b) => String(a.targetDate || '').localeCompare(String(b.targetDate || '')));

    renderHeader(root, {
      title: 'キャンセル待ち',
      subtitle: '空きが出たら LINE でお知らせします',
    });

    const main = el('main', { className: 'container' });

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
          currentTab = 'register';
          bannerState = null;
          recentRegistration = null;
          editingProfile = false;
          if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
            history.replaceState(null, '', '?tab=register');
          }
          render();
        },
      }),
      el(
        'button',
        {
          type: 'button',
          role: 'tab',
          className: `tab-btn${currentTab === 'manage' ? ' active' : ''}`,
          'aria-selected': String(currentTab === 'manage'),
          onClick: () => {
            currentTab = 'manage';
            bannerState = null;
            recentRegistration = null;
            editingProfile = false;
            if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
              history.replaceState(null, '', '?tab=manage');
            }
            render();
          },
        },
        '確認・解除',
        activeWaitlists.length > 0 ? el('span', { className: 'tab-count', textContent: String(activeWaitlists.length) }) : null,
      ),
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
        currentProfile,
        editingProfile,
        recentRegistration,
        setEditingProfile: (val) => {
          editingProfile = val;
          if (val) recentRegistration = null;
          render();
        },
        setBanner: (next) => {
          bannerState = next;
          recentRegistration = null;
          render();
        },
        onProfileSaved: (saved) => {
          currentProfile = saved;
          editingProfile = false;
        },
        onWaitlistRegistered: async (targetDate, registeredOpenSlots) => {
          await refreshMe();
          const normalizedOpenSlots = normalizeOpenSlots(registeredOpenSlots);
          recentRegistration = normalizedOpenSlots.length > 0
            ? { targetDate, openSlots: normalizedOpenSlots }
            : null;
          bannerState = {
            type: 'success',
            message: `${formatDateJa(targetDate)} のキャンセル待ちを登録しました。空きが出たら LINE でお知らせします。`,
          };
          render();
        },
        onOpenManage: () => {
          currentTab = 'manage';
          bannerState = null;
          recentRegistration = null;
          if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
            history.replaceState(null, '', '?tab=manage');
          }
          render();
        },
      });
    } else {
      renderManageTab(main, {
        api,
        navigate,
        activeMenus,
        storeHasMenus,
        currentProfile,
        activeWaitlists,
        editingProfile,
        setEditingProfile: (val) => {
          editingProfile = val;
          render();
        },
        setBanner: (next) => {
          bannerState = next;
          render();
        },
        onProfileSaved: (saved) => {
          currentProfile = saved;
          editingProfile = false;
          bannerState = { type: 'success', message: 'プロフィールを更新しました。' };
          render();
        },
        onWaitlistCancelled: async () => {
          await refreshMe();
          bannerState = { type: 'success', message: 'キャンセル待ちを解除しました。' };
          render();
        },
        onOpenRegister: () => {
          currentTab = 'register';
          bannerState = null;
          if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
            history.replaceState(null, '', '?tab=register');
          }
          render();
        },
      });
    }

    root.appendChild(main);
  };

  render();
}

function renderRegisterTab(main, opts) {
  const {
    api,
    navigate,
    activeMenus,
    storeHasMenus,
    currentProfile,
    editingProfile,
    recentRegistration,
    setEditingProfile,
    setBanner,
    onProfileSaved,
    onWaitlistRegistered,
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

  if (showProfileForm) {
    const profileForm = buildProfileFields({
      initialProfile: currentProfile,
      activeMenus,
      storeHasMenus,
    });
    const isFirstTime = !currentProfile;
    const dateSelector = isFirstTime ? buildDateSelector({ initialDate: bounds.min, bounds }) : null;
    const errorBox = el('div');

    const submitBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary btn-full',
      textContent: isFirstTime ? 'この内容でキャンセル待ちを登録' : 'プロフィールを保存する',
    });

    const form = el(
      'form',
      {
        className: 'card',
        noValidate: true,
        onSubmit: (e) => {
          e.preventDefault();
          void withSubmitLock(submitBtn, async () => {
            clearEl(errorBox);
            const validatedProfile = profileForm.validateAndBuildPayload();
            if (!validatedProfile.ok) {
              errorBox.appendChild(renderBanner('error', validatedProfile.message));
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

            try {
              const savedRes = await api.put('/profile', validatedProfile.payload);
              const savedProfile = savedRes?.profile || savedRes || validatedProfile.payload;
              onProfileSaved(savedProfile);

              if (isFirstTime && targetDate) {
                const regRes = await api.post('/waitlists', { targetDate });
                await onWaitlistRegistered(targetDate, regRes?.openSlots);
              } else {
                setBanner({ type: 'success', message: 'プロフィールを保存しました。ご希望日を選択して登録できます。' });
              }
            } catch (err) {
              errorBox.appendChild(renderBanner('error', err instanceof Error ? err.message : '保存に失敗しました。'));
            }
          });
        },
      },
      el('h2', {
        className: 'card-title',
        textContent: isFirstTime ? '初回登録（プロフィール＆ご希望日）' : 'プロフィールを変更',
      }),
      needsProfileRepair
        ? renderBanner('warning', '店舗のメニュー設定が更新されました。お手数ですが内容を再確認して保存してください。')
        : null,
      errorBox,
      profileForm.container,
      dateSelector ? el('hr', { className: 'divider' }) : null,
      dateSelector ? dateSelector.node : null,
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

  // Returning user with valid saved profile: show open slots card (if just registered), summary + quick date registration.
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
              const res = await api.post('/waitlists', { targetDate: validated.targetDate });
              if (res?.status === 'already_waiting') {
                setBanner({ type: 'info', message: `${formatDateJa(validated.targetDate)} はすでにキャンセル待ち登録済みです。` });
                return;
              }
              await onWaitlistRegistered(validated.targetDate, res?.openSlots);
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
    activeWaitlists,
    editingProfile,
    setEditingProfile,
    onProfileSaved,
    onWaitlistCancelled,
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
                const res = await api.put('/profile', validated.payload);
                onProfileSaved(res?.profile || res || validated.payload);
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
        el('p', { textContent: '現在登録中のキャンセル待ちはありません。' }),
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-full',
          textContent: 'キャンセル待ちを登録する',
          onClick: onOpenRegister,
        }),
      ),
    );
    main.appendChild(listCard);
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
                await api.delete(`/waitlists/${encodeURIComponent(entry.id)}`);
                await onWaitlistCancelled();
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
  main.appendChild(listCard);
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
  await mountCustomerTabs(ctx, ctx.route.tab);
}

registerView('customer', mountCustomerView);
