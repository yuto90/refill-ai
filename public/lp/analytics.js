(() => {
  'use strict';

  const ga4Id = document.currentScript?.dataset.ga4Id;
  if (!ga4Id || !/^G-[A-Z0-9]{6,20}$/.test(ga4Id)) return;

  const planKey = 'lp:checkout-plan';
  const planTtl = 2 * 60 * 60 * 1000;
  const sessionPattern = /^cs_(?:test|live)_[A-Za-z0-9_]{8,128}$/;
  const maxPlans = 16;

  // Web Crypto is asynchronous. Checkout must store attribution synchronously
  // before navigating. SHA-256 (FIPS 180-4) here only accepts short ASCII IDs.
  function sessionDigest(id) {
    if (typeof id !== 'string' || !sessionPattern.test(id)) return null;
    const constants = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    const state = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const data = new DataView(new ArrayBuffer(Math.ceil((id.length + 9) / 64) * 64));
    for (let i = 0; i < id.length; i++) data.setUint8(i, id.charCodeAt(i));
    data.setUint8(id.length, 0x80);
    data.setUint32(data.byteLength - 4, id.length * 8);
    const rotate = (x, n) => (x >>> n) | (x << (32 - n));
    const words = new Uint32Array(64);
    for (let offset = 0; offset < data.byteLength; offset += 64) {
      for (let i = 0; i < 16; i++) words[i] = data.getUint32(offset + 4 * i);
      for (let i = 16; i < 64; i++) {
        const x = words[i - 15];
        const y = words[i - 2];
        const s0 = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3);
        const s1 = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10);
        words[i] = words[i - 16] + s0 + words[i - 7] + s1;
      }
      let [a, b, c, d, e, f, g, h] = state;
      for (let i = 0; i < 64; i++) {
        const sum1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
        const sum0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
        const t1 = h + sum1 + ((e & f) ^ (~e & g)) + constants[i] + words[i];
        const t2 = sum0 + ((a & b) ^ (a & c) ^ (b & c));
        [a, b, c, d, e, f, g, h] = [(t1 + t2) >>> 0, a, b, c, (d + t1) >>> 0, e, f, g];
      }
      [a, b, c, d, e, f, g, h].forEach((word, i) => { state[i] += word; });
    }
    state.forEach((word, i) => data.setUint32(i * 4, word));
    return btoa(String.fromCharCode(...new Uint8Array(data.buffer, 0, 32)));
  }

  // Never pass query strings, fragments or same-origin referrer paths to the tag.
  const page = {
    page_location: location.origin + location.pathname,
    page_referrer: document.referrer ? new URL(document.referrer).origin : '',
  };

  function gtag() {
    try {
      window.dataLayer = window.dataLayer || [];
      window.dataLayer.push(arguments);
    } catch {
      // A broken third-party queue must not interfere with user actions.
    }
  }
  try {
    window.gtag = gtag;
  } catch {
    // The tag may already have installed a read-only global.
  }
  gtag('js', new Date());
  gtag('config', ga4Id, page);

  function trackEvent(name, params) {
    gtag('event', name, { ...params, ...page });
  }

  function planFields(plan) {
    return { plan, value: plan === 'monthly' ? 2980 : 29800, currency: 'JPY' };
  }

  function validPlan(plan) {
    return plan === 'monthly' || plan === 'yearly';
  }

  // Keep only recent, well-formed entries. Rebuild from allowed fields so
  // legacy single-plan records and arbitrary stored properties cannot propagate.
  function readPlans(now) {
    let records;
    try {
      records = JSON.parse(sessionStorage.getItem(planKey));
    } catch {
      return new Map();
    }
    const entries = Object.entries(records || {})
      .filter(([key, entry]) => /^[A-Za-z0-9+/]{43}=$/.test(key)
        && validPlan(entry?.plan) && Number.isSafeInteger(entry.ts)
        && entry.ts <= now && now - entry.ts < planTtl)
      .sort(([, a], [, b]) => a.ts - b.ts)
      .slice(-maxPlans);
    return new Map(entries.map(([key, { plan, ts }]) => [key, { plan, ts }]));
  }

  function writePlans(plans) {
    if (!plans.size) sessionStorage.removeItem(planKey);
    else sessionStorage.setItem(planKey, JSON.stringify(Object.fromEntries(plans)));
  }

  function takePlan(digest) {
    try {
      const plans = readPlans(Date.now());
      const entry = plans.get(digest);
      plans.delete(digest);
      writePlans(plans);
      if (entry) return planFields(entry.plan);
    } catch {
      // Missing or malformed attribution does not invalidate a conversion.
    }
    return {};
  }

  window.__akiumeAnalytics = {
    trackTrial(plan) {
      try {
        if (validPlan(plan)) trackEvent('trial_click', planFields(plan));
      } catch {
        // Analytics must never block a Checkout request.
      }
    },
    rememberCheckoutPlan(plan, sessionId) {
      try {
        const digest = sessionDigest(sessionId);
        const now = Date.now();
        const plans = readPlans(now);
        if (digest && validPlan(plan)) {
          plans.delete(digest);
          plans.set(digest, { plan, ts: now });
          if (plans.size > maxPlans) plans.delete(plans.keys().next().value);
        }
        writePlans(plans);
      } catch {
        // Storage restrictions must never block navigation.
      }
    },
  };

  // Sub-CTAs and fallback CTAs already carry their placement. Exclude pricing scroll links.
  for (const link of document.querySelectorAll('a[data-sub-cta], a[data-cta][target="_blank"]')) {
    const onConsult = (event) => {
      if (event.button !== (event.type === 'auxclick' ? 1 : 0)) return;
      trackEvent('consult_click', {
        cta_location: link.dataset.subCta || link.dataset.cta,
        transport_type: 'beacon',
      });
    };
    link.addEventListener('click', onConsult);
    link.addEventListener('auxclick', onConsult);
  }

  function trackSignup() {
    const variant = document.querySelector('[data-thanks-variant]')?.dataset.thanksVariant;
    if (location.pathname !== '/signup/thanks' || !['trial', 'no_trial'].includes(variant)) return;
    const ids = new URLSearchParams(location.search).getAll('session_id');
    const digest = ids.length === 1 ? sessionDigest(ids[0]) : null;
    if (!digest) return;
    const key = 'lp:signup:' + digest;
    let seen = false;
    for (const storage of ['sessionStorage', 'localStorage']) {
      try {
        if (window[storage].getItem(key)) seen = true;
        else window[storage].setItem(key, '1');
      } catch {
        // Either store may be unavailable independently.
      }
    }
    if (!seen) trackEvent('signup_complete', { thanks_variant: variant, ...takePlan(digest) });
  }

  try {
    trackSignup();
  } catch {
    // No conversion without a valid key.
  }
})();
