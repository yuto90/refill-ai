const JST_TIMEZONE = 'Asia/Tokyo';
const MAX_WAITLIST_OFFSET_DAYS = 30;
const DAY_MS = 86_400_000;

const viewRegistry = new Map();
const appSessions = new WeakMap();

export function registerView(name, handler) {
  viewRegistry.set(name, handler);
}

export class ApiError extends Error {
  constructor(status, code, message, payload = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs && typeof attrs === 'object') {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'className') {
        node.className = String(value);
      } else if (key === 'textContent') {
        node.textContent = String(value);
      } else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === 'value' && ('value' in node)) {
        node.value = String(value);
      } else if (key === 'checked' && ('checked' in node)) {
        node.checked = Boolean(value);
      } else if (key === 'disabled' && ('disabled' in node)) {
        node.disabled = Boolean(value);
      } else if (key === 'readOnly' && ('readOnly' in node)) {
        node.readOnly = Boolean(value);
      } else if (key === 'required' && ('required' in node)) {
        node.required = Boolean(value);
      } else if (key === 'htmlFor') {
        node.setAttribute('for', String(value));
      } else if (value === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

export function clearEl(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function parseLiffState(params) {
  const rawState = params.get('liff.state') || '';
  const queryPart = rawState.includes('?') ? rawState.slice(rawState.indexOf('?') + 1) : rawState.replace(/^\/+/, '');
  return new URLSearchParams(queryPart);
}

export function parseRoute(search = '') {
  const params = new URLSearchParams(search || '');
  let view = params.get('view') || '';
  let tab = params.get('tab') || '';
  let slotId = params.get('slotId') || '';
  let applicationId = params.get('applicationId') || '';
  let section = params.get('section') || '';

  // Support LIFF redirect liff.state fallback when primary params are not yet unwrapped.
  if (!view && !tab && params.has('liff.state')) {
    const stateParams = parseLiffState(params);
    view = stateParams.get('view') || '';
    tab = stateParams.get('tab') || '';
    slotId = slotId || stateParams.get('slotId') || '';
    applicationId = applicationId || stateParams.get('applicationId') || '';
    section = section || stateParams.get('section') || '';
  }

  if (view === 'apply') {
    return { mode: 'customer', view: 'apply', slotId: slotId.trim() };
  }
  if (view === 'admin-review') {
    return {
      mode: 'admin',
      view: 'admin-review',
      slotId: slotId.trim(),
      applicationId: applicationId.trim(),
    };
  }
  if (view === 'admin') {
    section ||= parseLiffState(params).get('section');
    const normalizedSection = ['summary', 'menus', 'report'].includes(section) ? section : 'register';
    return { mode: 'admin', view: 'admin', section: normalizedSection };
  }
  if (tab === 'manage') {
    return { mode: 'customer', view: 'manage', tab: 'manage' };
  }
  return { mode: 'customer', view: 'register', tab: 'register' };
}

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
    const stateParams = parseLiffState(params);
    flex = stateParams.get('flex') || '';
    modeParam = stateParams.get('mode') || '';
  }

  return {
    flexStop: flex === 'stop',
    registerMode: modeParam === 'flex' ? 'flex' : 'date',
  };
}

function getRouteKey(route, search) {
  const flex = route.mode === 'customer' && route.view !== 'apply' ? parseFlexQueryOptions(search, route) : null;
  return JSON.stringify([buildQueryForRoute(route), flex]);
}

export function buildQueryForRoute(route) {
  const params = new URLSearchParams();
  if (route.view === 'manage') {
    params.set('tab', 'manage');
  } else if (route.view === 'register') {
    params.set('tab', 'register');
  } else if (route.view === 'apply') {
    params.set('view', 'apply');
    if (route.slotId) params.set('slotId', route.slotId);
  } else if (route.view === 'admin') {
    params.set('view', 'admin');
    if (route.section && route.section !== 'register') params.set('section', route.section);
  } else if (route.view === 'admin-review') {
    params.set('view', 'admin-review');
    if (route.slotId) params.set('slotId', route.slotId);
    if (route.applicationId) params.set('applicationId', route.applicationId);
  }
  return `?${params.toString()}`;
}

export function buildApiPath(tenantId, subPath) {
  const normalizedSubPath = subPath.startsWith('/') ? subPath : `/${subPath}`;
  return `/api/liff/${encodeURIComponent(tenantId)}${normalizedSubPath}`;
}

export function todayJst(now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {
    dateStyle: 'short',
    timeZone: JST_TIMEZONE,
  }).format(now);
}

export function shiftScheduleDate(dateStr, days) {
  const parsed = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return dateStr;
  return new Date(parsed + days * DAY_MS).toISOString().slice(0, 10);
}

export function getWaitlistDateBounds(now = new Date()) {
  const min = todayJst(now);
  const max = shiftScheduleDate(min, MAX_WAITLIST_OFFSET_DAYS);
  return { min, max };
}

export function defaultAdminTimeJst(now = new Date()) {
  // Default to ~2 hours ahead, rounded up to the next 30-minute boundary in JST.
  const target = new Date(now.getTime() + 120 * 60_000);
  const parts = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: JST_TIMEZONE,
  }).formatToParts(target);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  let hour = Number(map.hour);
  let minute = Number(map.minute);
  if (minute === 0) {
    minute = 0;
  } else if (minute <= 30) {
    minute = 30;
  } else {
    minute = 0;
    hour += 1;
  }
  let date = `${map.year}-${map.month}-${map.day}`;
  if (hour >= 24) {
    hour = 10;
    date = shiftScheduleDate(date, 1);
  }
  return {
    date,
    time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

const jaDateWithWeekdayFmt = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
  timeZone: JST_TIMEZONE,
});

const jstPartsFmt = new Intl.DateTimeFormat('en-US', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: JST_TIMEZONE,
});

export function formatDateJa(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return dateStr || '日程未設定';
  }
  const dt = new Date(`${dateStr}T00:00:00+09:00`);
  if (!Number.isFinite(dt.getTime())) return dateStr;
  return jaDateWithWeekdayFmt.format(dt);
}

export function formatDateTimeJst(value) {
  if (!value) return '';
  const dt = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(dt.getTime())) return '';
  const parts = Object.fromEntries(jstPartsFmt.formatToParts(dt).map((p) => [p.type, p.value]));
  return `${parts.month}/${parts.day} ${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

export function formatSlotTimeRange(slot, fallbackDuration = 30) {
  if (!slot) return '日時未設定';
  if (typeof slot.timeRange === 'string' && slot.timeRange.trim()) {
    return slot.timeRange.trim();
  }
  const rawStart = slot.startAt;
  if (!rawStart) return slot.label || '日時未設定';
  const startAt = rawStart instanceof Date ? rawStart : new Date(rawStart);
  if (!Number.isFinite(startAt.getTime())) return slot.label || '日時未設定';
  const duration = Number.isInteger(slot.durationMinutes) && slot.durationMinutes > 0
    ? slot.durationMinutes
    : fallbackDuration;
  const endAt = new Date(startAt.getTime() + duration * 60_000);
  const s = Object.fromEntries(jstPartsFmt.formatToParts(startAt).map((p) => [p.type, p.value]));
  const e = Object.fromEntries(jstPartsFmt.formatToParts(endAt).map((p) => [p.type, p.value]));
  return `${s.month}/${s.day} ${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}〜${String(e.hour).padStart(2, '0')}:${String(e.minute).padStart(2, '0')}`;
}

export function visitTypeLabel(visitType) {
  if (visitType === 'new') return '新規（はじめて）';
  if (visitType === 'returning') return '再来（2回目以降）';
  return '未設定';
}

export function slotStatusLabel(status) {
  switch (status) {
    case 'open':
      return '募集中';
    case 'reserved':
      return '予約確定';
    case 'blocked':
      return '一時停止';
    case 'closed':
      return '募集終了';
    default:
      return status || '不明';
  }
}

export function applicationStatusLabel(status) {
  switch (status) {
    case 'reviewing':
      return '確認中';
    case 'queued':
      return '順番待ち';
    case 'approved':
      return '予約確定';
    case 'rejected':
      return '見送り';
    case 'timed_out':
      return '期限切れ';
    case 'closed':
      return '募集終了';
    default:
      return status || '不明';
  }
}

export function normalizeInlineText(value) {
  return typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').trim() : '';
}

export function mapErrorMessage(status, code, serverMessage) {
  if (typeof serverMessage === 'string' && serverMessage.trim().length > 0 && status < 500) {
    return serverMessage.trim();
  }
  switch (code) {
    case 'unauthorized':
      return 'LINE ログインの認証が必要です。再度ログインしてください。';
    case 'forbidden':
      return 'この操作を行う権限がありません。';
    case 'invalid_customer_name':
      return 'お名前は 1〜100 文字で入力してください。';
    case 'invalid_visit_type':
      return '新規または再来を選択してください。';
    case 'menu_required':
    case 'invalid_menu':
      return '有効なメニューを選択してください。';
    case 'free_text_required':
    case 'invalid_free_text_menu':
      return 'ご希望の施術内容は 1〜200 文字で入力してください。';
    case 'invalid_date':
      return '日付は本日から 30 日以内で選択してください。';
    case 'already_waiting':
      return 'この希望日はすでにキャンセル待ち登録済みです。';
    case 'slot_too_close':
    case 'too_close':
      return '開始時刻の1時間前を過ぎているため操作できません。';
    case 'slot_closed':
      return 'このキャンセル枠は募集を終了しました。';
    case 'already_applied':
      return 'このキャンセル枠には応募済みです。';
    case 'profile_required':
      return '先にプロフィールを登録してください。';
    case 'not_found':
      return '対象のデータが見つかりませんでした。';
    case 'invalid_menu_name':
      return 'メニュー名は 1〜40 文字で入力してください。';
    case 'invalid_duration':
      return '所要時間は 15〜480 分の整数で指定してください。';
    default:
      if (status === 401) return 'LINE ログインの有効期限が切れました。再度ログインしてください。';
      if (status === 403) return 'アクセス権限がありません。';
      if (status === 404) return '対象のデータが見つかりませんでした。';
      if (status === 409) return 'すでに処理済みか重複しています。最新状態をご確認ください。';
      return '通信エラーが発生しました。時間をおいて再度お試しください。';
  }
}

export function createApiClient({ tenantId, getIdToken, fetchFn = globalThis.fetch, checkActive = () => {} }) {
  async function request(method, subPath, options = {}) {
    checkActive();
    const { body, auth = true } = options;
    const headers = { Accept: 'application/json' };

    if (auth) {
      const token = getIdToken ? getIdToken() : null;
      if (!token) {
        throw new ApiError(401, 'unauthorized', mapErrorMessage(401, 'unauthorized'));
      }
      headers.Authorization = `Bearer ${token}`;
    }

    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    let response;
    try {
      response = await fetchFn(buildApiPath(tenantId, subPath), init);
    } catch {
      throw new ApiError(0, 'network_error', 'ネットワークに接続できませんでした。電波状況をご確認のうえ再試行してください。');
    }

    let payload = null;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
    }

    checkActive();
    if (!response.ok) {
      const code = typeof payload?.error === 'string'
        ? payload.error
        : (typeof payload?.code === 'string' ? payload.code : 'request_failed');
      const message = mapErrorMessage(response.status, code, payload?.message);
      throw new ApiError(response.status, code, message, payload);
    }

    return payload;
  }

  return {
    get: (subPath, options) => request('GET', subPath, options),
    post: (subPath, body, options) => request('POST', subPath, { ...options, body }),
    put: (subPath, body, options) => request('PUT', subPath, { ...options, body }),
    patch: (subPath, body, options) => request('PATCH', subPath, { ...options, body }),
    delete: (subPath, options) => request('DELETE', subPath, options),
  };
}

export async function withSubmitLock(button, fn) {
  if (button && button.disabled) return;
  const originalText = button ? button.textContent : '';
  if (button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  }
  try {
    return await fn();
  } finally {
    if (button) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      if (originalText && button.textContent === originalText) {
        button.textContent = originalText;
      }
    }
  }
}

export function renderBanner(type, message) {
  return el('div', {
    className: `banner banner-${type}`,
    role: type === 'error' ? 'alert' : 'status',
    textContent: message,
  });
}

export async function copyTextToClipboard(text, fallbackInput = null) {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return { copied: true, method: 'clipboard' };
    } catch {
      // Fall through to input selection fallback.
    }
  }
  if (fallbackInput && typeof fallbackInput.focus === 'function' && typeof fallbackInput.select === 'function') {
    fallbackInput.focus();
    fallbackInput.select();
    if (typeof fallbackInput.setSelectionRange === 'function') {
      fallbackInput.setSelectionRange(0, text.length);
    }
    try {
      if (typeof document.execCommand === 'function' && document.execCommand('copy')) {
        return { copied: true, method: 'execCommand' };
      }
    } catch {
      // Manual selection fallback remains active.
    }
  }
  return { copied: false, method: 'manual' };
}

export function createInlineConfirm({ message, confirmLabel, confirmClass = 'btn-danger', onConfirm, onCancel }) {
  const confirmBtn = el('button', {
    type: 'button',
    className: `btn btn-sm ${confirmClass}`,
    textContent: confirmLabel,
    onClick: () => withSubmitLock(confirmBtn, onConfirm),
  });
  const cancelBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-secondary',
    textContent: 'やめる',
    onClick: onCancel,
  });
  return el(
    'div',
    { className: 'inline-confirm', role: 'region', 'aria-label': '確認' },
    el('p', { className: 'inline-confirm-text', textContent: message }),
    el('div', { className: 'btn-row' }, cancelBtn, confirmBtn),
  );
}

export function renderFatalError(root, { title, message, showRelogin = false, onRelogin, onRetry }) {
  clearEl(root);
  const actions = [];
  if (showRelogin && onRelogin) {
    actions.push(
      el('button', {
        type: 'button',
        className: 'btn btn-primary btn-full',
        textContent: 'LINE で再ログイン',
        onClick: onRelogin,
      }),
    );
  }
  if (onRetry) {
    actions.push(
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-full',
        textContent: '再読み込み',
        onClick: onRetry,
      }),
    );
  }
  root.appendChild(
    el(
      'main',
      { className: 'container' },
      el(
        'section',
        { className: 'card' },
        el('h1', { className: 'card-title', textContent: title }),
        renderBanner('error', message),
        ...actions,
      ),
    ),
  );
}

export function generateRequestKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export async function startLiffApp() {
  const appWindow = window;
  const appDocument = document;
  const root = appDocument.getElementById('liff-app');
  if (!root) return;

  appSessions.get(appWindow)?.abort();
  const session = new AbortController();
  appSessions.set(appWindow, session);

  const tenantId = (root.dataset.tenantId || '').trim();
  const liffId = (root.dataset.liffId || '').trim();
  if (!tenantId || !liffId) {
    renderFatalError(root, {
      title: '設定エラー',
      message: '店舗設定の読み込みに失敗しました。URL をご確認のうえ再度お試しください。',
    });
    return;
  }

  const liff = appWindow.liff;
  if (!liff || typeof liff.init !== 'function') {
    renderFatalError(root, {
      title: 'LINE SDK 読み込みエラー',
      message: 'LIFF SDK の読み込みに失敗しました。通信環境をご確認のうえ再読み込みしてください。',
      onRetry: () => window.location.reload(),
    });
    return;
  }

  try {
    await liff.init({ liffId });
  } catch {
    if (session.signal.aborted) return;
    renderFatalError(root, {
      title: '初期化エラー',
      message: 'LIFF の初期化に失敗しました。LINE アプリから開き直してください。',
      onRetry: () => window.location.reload(),
    });
    return;
  }
  if (session.signal.aborted) return;

  if (!liff.isLoggedIn()) {
    liff.login({ redirectUri: window.location.href });
    return;
  }

  const getIdToken = () => {
    try {
      return liff.getIDToken();
    } catch {
      return null;
    }
  };

  if (!getIdToken()) {
    renderFatalError(root, {
      title: 'ログインの確認が必要です',
      message: 'LINE ログインの認証情報を取得できませんでした。再ログインしてください。',
      showRelogin: true,
      onRelogin: () => liff.login({ redirectUri: window.location.href }),
    });
    return;
  }

  const loading = root.querySelector?.(':scope > main > .loading-card')?.parentElement;
  let currentRouteKey;
  let activeMount;
  session.signal.addEventListener('abort', () => activeMount?.abort(), { once: true });

  const renderCurrentRoute = async (route, search) => {
    if (session.signal.aborted) return;
    activeMount?.abort();
    const mount = new AbortController();
    activeMount = mount;
    const isActive = () => !mount.signal.aborted;
    const mountEl = appDocument.createElement('div');
    mountEl.style.display = 'contents';
    if (loading) mountEl.appendChild(loading.cloneNode(true));
    root.replaceChildren(mountEl);
    currentRouteKey = getRouteKey(route, search);
    appDocument.title = route.mode === 'admin'
      ? 'キャンセル待ち | refill-ai'
      : 'キャンセル待ち | アキウメ';

    const handler = viewRegistry.get(route.mode);
    if (!handler) {
      renderFatalError(mountEl, {
        title: '画面の読み込みに失敗しました',
        message: '画面モジュールの初期化が完了していません。再読み込みしてください。',
        onRetry: () => window.location.reload(),
      });
      return;
    }

    const replaceRouteUrl = (query, nextRoute = parseRoute(query)) => {
      if (!isActive()) return false;
      if (typeof appWindow.history?.replaceState === 'function') {
        appWindow.history.replaceState(null, '', query);
      }
      currentRouteKey = getRouteKey(nextRoute, query);
      return true;
    };

    const context = {
      root: mountEl,
      tenantId,
      liffId,
      liff,
      api: createApiClient({
        tenantId,
        getIdToken,
        checkActive: () => mount.signal.throwIfAborted(),
      }),
      route,
      search,
      isActive,
      signal: mount.signal,
      replaceRouteUrl,
      navigate(targetRoute) {
        const query = buildQueryForRoute(targetRoute);
        if (replaceRouteUrl(query, targetRoute)) {
          return renderCurrentRoute(targetRoute, query);
        }
      },
      relogin() {
        if (isActive()) liff.login({ redirectUri: appWindow.location.href });
      },
      closeWindow() {
        if (isActive() && typeof liff.isInClient === 'function' && liff.isInClient() && typeof liff.closeWindow === 'function') {
          liff.closeWindow();
        }
      },
    };

    try {
      await handler(context);
    } catch (err) {
      if (!isActive()) return;
      if (err instanceof ApiError && err.status === 401) {
        renderFatalError(mountEl, {
          title: '再ログインが必要です',
          message: err.message,
          showRelogin: true,
          onRelogin: context.relogin,
        });
        return;
      }
      renderFatalError(mountEl, {
        title: '読み込みエラー',
        message: err instanceof Error ? err.message : '画面の表示中にエラーが発生しました。',
        onRetry: () => {
          if (isActive()) void renderCurrentRoute(parseRoute(appWindow.location.search), appWindow.location.search);
        },
      });
    }
  };

  appWindow.addEventListener('popstate', () => {
    const { search } = appWindow.location;
    const route = parseRoute(search);
    if (getRouteKey(route, search) !== currentRouteKey) void renderCurrentRoute(route, search);
  }, { signal: session.signal });

  const { search } = appWindow.location;
  await renderCurrentRoute(parseRoute(search), search);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'complete') {
    queueMicrotask(() => {
      void startLiffApp();
    });
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      void startLiffApp();
    });
  }
}
