(() => {
  'use strict';

  const ga4Id = document.currentScript?.dataset.ga4Id;
  if (!ga4Id || !/^G-[A-Z0-9]{6,20}$/.test(ga4Id)) return;

  const planKey = 'lp:checkout-plan';
  const planTtl = 2 * 60 * 60 * 1000;
  // Never pass query strings, fragments or same-origin referrer paths to the tag.
  const page = {
    page_location: location.origin + location.pathname,
    page_referrer: document.referrer ? new URL(document.referrer).origin : '',
  };

  window.dataLayer = window.dataLayer || [];
  function gtag() {
    window.dataLayer.push(arguments);
  }
  window.gtag = gtag;
  gtag('js', new Date());
  gtag('config', ga4Id, page);

  function trackEvent(name, params) {
    gtag('event', name, { ...params, ...page });
  }

  function planFields(plan) {
    return { plan, value: plan === 'monthly' ? 2980 : 29800, currency: 'JPY' };
  }

  window.__akiumeAnalytics = {
    trackTrial(plan) {
      trackEvent('trial_click', planFields(plan));
    },
    rememberPlan(plan) {
      try {
        sessionStorage.setItem(planKey, JSON.stringify({ plan, ts: Date.now() }));
      } catch {
        // Storage restrictions must never block Checkout.
      }
    },
  };

  // Sub-CTAs and fallback CTAs already carry their placement. Exclude pricing scroll links.
  for (const link of document.querySelectorAll('a[data-sub-cta], a[data-cta][target="_blank"]')) {
    link.addEventListener('click', () => {
      trackEvent('consult_click', {
        cta_location: link.dataset.subCta || link.dataset.cta,
        transport_type: 'beacon',
      });
    });
  }

  function takePlan() {
    try {
      const raw = sessionStorage.getItem(planKey);
      sessionStorage.removeItem(planKey);
      if (!raw) return {};
      const { plan, ts } = JSON.parse(raw);
      const age = Date.now() - ts;
      if ((plan === 'monthly' || plan === 'yearly') && Number.isFinite(ts) && age >= 0 && age < planTtl) {
        return planFields(plan);
      }
    } catch {
      // Missing or malformed attribution does not invalidate a conversion.
    }
    return {};
  }

  async function trackSignup() {
    const variant = document.querySelector('[data-thanks-variant]')?.dataset.thanksVariant;
    if (location.pathname !== '/signup/thanks' || !['trial', 'no_trial'].includes(variant)) return;
    const ids = new URLSearchParams(location.search).getAll('session_id');
    if (ids.length !== 1 || !/^cs_(?:test|live)_[A-Za-z0-9_]{8,128}$/.test(ids[0])) return;

    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ids[0]));
    const key = 'lp:signup:' + btoa(String.fromCharCode(...new Uint8Array(digest)));
    let seen = false;
    for (const storage of ['sessionStorage', 'localStorage']) {
      try {
        if (window[storage].getItem(key)) seen = true;
        else window[storage].setItem(key, '1');
      } catch {
        // Either store may be unavailable independently.
      }
    }
    if (!seen) trackEvent('signup_complete', { thanks_variant: variant, ...takePlan() });
  }

  // Fail closed if the browser cannot derive a private deduplication key.
  void trackSignup().catch(() => {});
})();
