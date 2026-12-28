(() => {
  'use strict';

  function clearNode(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function closeDialog(dialog, bodyEl) {
    if (!dialog) return;
    const video = bodyEl ? bodyEl.querySelector('video') : null;
    if (video && typeof video.pause === 'function') {
      video.pause();
    }
    if (typeof dialog.close === 'function' && dialog.open) {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
    }
    if (bodyEl) {
      clearNode(bodyEl);
    }
  }

  function initHeaderScroll() {
    const header = document.querySelector('[data-lp-header]');
    if (!header) {
      return;
    }

    const update = () => {
      header.classList.toggle('is-scrolled', window.scrollY > 12);
    };

    update();
    window.addEventListener('scroll', update, { passive: true });
  }

  function initDemoZoom() {
    const dialog = document.getElementById('lp-demo-dialog');
    const bodyEl = dialog ? dialog.querySelector('[data-demo-dialog-body]') : null;
    const closeBtn = dialog ? dialog.querySelector('[data-demo-dialog-close]') : null;
    const triggers = document.querySelectorAll('[data-demo-zoom]');

    if (!dialog || !bodyEl || triggers.length === 0) {
      return;
    }

    for (const trigger of triggers) {
      trigger.addEventListener('click', () => {
        const mode = trigger.getAttribute('data-demo-zoom');
        const src = trigger.getAttribute('data-demo-src') || '';
        const alt = trigger.getAttribute('data-demo-alt') || '';
        clearNode(bodyEl);

        if (mode === 'video' && src) {
          const video = document.createElement('video');
          video.className = 'lp-dialog-media';
          video.src = src;
          video.autoplay = true;
          video.muted = true;
          video.loop = true;
          video.playsInline = true;
          video.controls = true;
          if (alt) {
            video.setAttribute('aria-label', alt);
          }
          bodyEl.appendChild(video);
        } else if (mode === 'gif' && src) {
          const img = document.createElement('img');
          img.className = 'lp-dialog-media';
          img.src = src;
          img.alt = alt;
          bodyEl.appendChild(img);
        }

        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      });
    }

    if (closeBtn) {
      closeBtn.addEventListener('click', () => closeDialog(dialog, bodyEl));
    }

    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) {
        closeDialog(dialog, bodyEl);
      }
    });

    dialog.addEventListener('cancel', () => {
      closeDialog(dialog, bodyEl);
    });
  }

  function initFaqAccessibility() {
    const items = document.querySelectorAll('.lp-faq-item');
    for (const item of items) {
      const summary = item.querySelector('summary');
      if (!summary) continue;
      summary.setAttribute('aria-expanded', item.hasAttribute('open') ? 'true' : 'false');
      item.addEventListener('toggle', () => {
        summary.setAttribute('aria-expanded', item.hasAttribute('open') ? 'true' : 'false');
      });
    }
  }

  function prefersReducedMotion() {
    return Boolean(
      window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    );
  }

  function initSmoothScroll() {
    const links = document.querySelectorAll('a[data-smooth-scroll]');
    if (links.length === 0) {
      return;
    }

    for (const link of links) {
      link.addEventListener('click', (event) => {
        if (
          event.defaultPrevented
          || event.button !== 0
          || event.metaKey
          || event.ctrlKey
          || event.shiftKey
          || event.altKey
        ) {
          return;
        }

        const href = link.getAttribute('href') || '';
        if (!href.startsWith('#') || href.length <= 1) {
          return;
        }

        const targetId = href.slice(1);
        const target = document.getElementById(targetId);
        if (!target) {
          return;
        }

        event.preventDefault();
        const behavior = prefersReducedMotion() ? 'auto' : 'smooth';
        target.scrollIntoView({ behavior, block: 'start' });

        if (window.history && typeof window.history.pushState === 'function') {
          try {
            window.history.pushState(null, '', '#' + targetId);
          } catch {
            // Ignore history restrictions
          }
        }

        const focusTarget = target.querySelector('[data-pricing-heading]') || target;
        if (focusTarget && typeof focusTarget.focus === 'function') {
          try {
            focusTarget.focus({ preventScroll: true });
          } catch {
            // Ignore focus failures
          }
        }
      });
    }
  }

  function parseTrustedStripeCheckoutUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
      return null;
    }
    if (/[\u0000-\u001f\u007f\s\\]/.test(rawUrl)) {
      return null;
    }
    if (/^https:\/\/[^/?#]*@/i.test(rawUrl)) {
      return null;
    }
    if (!/^https:\/\/checkout\.stripe\.com(?:\/|\?|#|$)/i.test(rawUrl)) {
      return null;
    }
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return null;
    }
    if (
      parsed.protocol !== 'https:'
      || parsed.hostname.toLowerCase() !== 'checkout.stripe.com'
      || parsed.port !== ''
      || parsed.username !== ''
      || parsed.password !== ''
    ) {
      return null;
    }
    return parsed.toString();
  }

  function initBillingCheckout() {
    const group = document.querySelector('[data-billing-checkout-group]');
    if (!group) {
      return;
    }

    const buttons = Array.from(
      group.querySelectorAll('button[data-billing-checkout="true"][data-billing-plan]'),
    );
    if (buttons.length === 0) {
      return;
    }

    const card = group.closest('[data-pricing-plan]') || document;
    const errorEl = card.querySelector('[data-billing-error]');

    const loadingLabel = group.getAttribute('data-loading-label') || '決済画面へ移動中...';
    const errorGeneric =
      group.getAttribute('data-error-generic')
      || '決済画面の作成に失敗しました。時間をおいて再度お試しください。';
    const errorNetwork =
      group.getAttribute('data-error-network')
      || '通信エラーが発生しました。通信環境をご確認のうえ再度お試しください。';
    const errorInvalidUrl =
      group.getAttribute('data-error-invalid-url')
      || '決済画面のURL確認に失敗しました。時間をおいて再度お試しください。';
    const errorUnavailable =
      group.getAttribute('data-error-unavailable')
      || '現在オンライン申込の準備中です。';

    const originalLabels = new Map();
    for (const btn of buttons) {
      const labelEl = btn.querySelector('[data-billing-btn-label]');
      originalLabels.set(btn, labelEl ? labelEl.textContent || '' : btn.textContent || '');
    }

    let inFlight = false;
    let requestSeq = 0;
    let activeController = null;
    let activeTimerId = null;
    let hasLeftPage = false;

    function clearError() {
      if (!errorEl) return;
      errorEl.textContent = '';
      errorEl.hidden = true;
    }

    function showError(message) {
      if (!errorEl) return;
      errorEl.textContent = message;
      errorEl.hidden = false;
    }

    function clearRequestTimer(timerId) {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        if (activeTimerId === timerId) {
          activeTimerId = null;
        }
      }
    }

    function restoreButtons() {
      for (const btn of buttons) {
        btn.disabled = false;
        btn.removeAttribute('aria-disabled');
        btn.setAttribute('aria-busy', 'false');
        btn.classList.remove('is-loading');
        const labelEl = btn.querySelector('[data-billing-btn-label]');
        const original = originalLabels.get(btn);
        if (labelEl && typeof original === 'string') {
          labelEl.textContent = original;
        }
      }
    }

    function setLoadingState(activeButton) {
      inFlight = true;
      for (const btn of buttons) {
        const isActive = btn === activeButton;
        btn.disabled = true;
        btn.setAttribute('aria-disabled', 'true');
        btn.setAttribute('aria-busy', isActive ? 'true' : 'false');
        btn.classList.add('is-loading');
        if (isActive) {
          const labelEl = btn.querySelector('[data-billing-btn-label]');
          if (labelEl) {
            labelEl.textContent = loadingLabel;
          }
        }
      }
    }

    function resetForCurrentRequest(mySeq, myController, myTimerId) {
      clearRequestTimer(myTimerId);
      if (mySeq !== requestSeq) {
        return false;
      }
      inFlight = false;
      if (activeController === myController) {
        activeController = null;
      }
      restoreButtons();
      return true;
    }

    function cancelAndReset(shouldClearError) {
      requestSeq += 1;
      inFlight = false;
      if (activeTimerId !== null) {
        window.clearTimeout(activeTimerId);
        activeTimerId = null;
      }
      if (activeController) {
        const controllerToAbort = activeController;
        activeController = null;
        try {
          controllerToAbort.abort();
        } catch {
          // Ignore abort failures
        }
      }
      restoreButtons();
      if (shouldClearError) {
        clearError();
      }
    }

    window.addEventListener('pagehide', () => {
      hasLeftPage = true;
      if (inFlight || activeController) {
        cancelAndReset(false);
      }
    });

    window.addEventListener('pageshow', (event) => {
      if (!event.persisted && !hasLeftPage) {
        return;
      }
      hasLeftPage = false;
      cancelAndReset(Boolean(event.persisted));
    });

    async function handleCheckoutClick(button) {
      if (inFlight) {
        return;
      }
      const plan = button.getAttribute('data-billing-plan');
      if (plan !== 'monthly' && plan !== 'yearly') {
        return;
      }

      const mySeq = requestSeq + 1;
      requestSeq = mySeq;

      clearError();
      setLoadingState(button);
      try {
        window.__akiumeAnalytics?.trackTrial(plan);
      } catch {
        // A failing analytics hook must not prevent the POST.
      }

      let myController = null;
      let myTimerId = null;
      if (typeof AbortController === 'function') {
        myController = new AbortController();
        activeController = myController;
        myTimerId = window.setTimeout(() => {
          if (mySeq !== requestSeq) {
            return;
          }
          myController.abort();
        }, 20000);
        activeTimerId = myTimerId;
      }

      let response;
      try {
        const fetchOptions = {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          credentials: 'same-origin',
          body: JSON.stringify({ plan }),
        };
        if (myController) {
          fetchOptions.signal = myController.signal;
        }
        response = await window.fetch('/api/billing/checkout', fetchOptions);
      } catch {
        if (!resetForCurrentRequest(mySeq, myController, myTimerId)) {
          return;
        }
        showError(errorNetwork);
        return;
      }

      if (mySeq !== requestSeq) {
        clearRequestTimer(myTimerId);
        return;
      }

      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      } finally {
        clearRequestTimer(myTimerId);
      }

      if (mySeq !== requestSeq) {
        return;
      }

      if (!response.ok) {
        if (!resetForCurrentRequest(mySeq, myController, myTimerId)) {
          return;
        }
        if (
          response.status === 503
          && data
          && typeof data === 'object'
          && data.error === 'billing_not_configured'
        ) {
          showError(errorUnavailable);
          return;
        }
        showError(errorGeneric);
        return;
      }

      const rawUrl = data && typeof data === 'object' ? data.url : null;
      const safeUrl = parseTrustedStripeCheckoutUrl(rawUrl);
      if (!safeUrl) {
        if (!resetForCurrentRequest(mySeq, myController, myTimerId)) {
          return;
        }
        showError(errorInvalidUrl);
        return;
      }

      if (mySeq !== requestSeq) {
        return;
      }
      if (activeController === myController) {
        activeController = null;
      }
      try {
        window.__akiumeAnalytics?.rememberCheckoutPlan(plan, data.sessionId);
      } catch {
        // Attribution is optional, even when the hook itself fails.
      }
      window.location.assign(safeUrl);
    }

    for (const btn of buttons) {
      btn.addEventListener('click', () => {
        void handleCheckoutClick(btn);
      });
    }
  }

  function initAll() {
    initHeaderScroll();
    initDemoZoom();
    initFaqAccessibility();
    initSmoothScroll();
    initBillingCheckout();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAll);
  } else {
    initAll();
  }
})();
