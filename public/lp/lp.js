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
    if (!header || !header.classList.contains('lp-header-overlay')) {
      return;
    }

    const update = () => {
      header.classList.toggle('is-scrolled', window.scrollY > 24);
    };

    update();
    window.addEventListener('scroll', update, { passive: true });
  }

  function initFlowSteps() {
    const triggers = Array.from(document.querySelectorAll('[data-flow-step-trigger]'));
    if (triggers.length === 0) {
      return;
    }

    const steps = Array.from(document.querySelectorAll('[data-flow-step]'));
    const panels = Array.from(document.querySelectorAll('[data-flow-panel]'));
    const captionEl = document.querySelector('[data-flow-stage-caption]');

    const activate = (targetIndex) => {
      for (const step of steps) {
        const idx = step.getAttribute('data-flow-step');
        step.classList.toggle('is-active', idx === targetIndex);
      }
      for (const trigger of triggers) {
        const idx = trigger.getAttribute('data-flow-step-trigger');
        const active = idx === targetIndex;
        trigger.setAttribute('aria-selected', active ? 'true' : 'false');
        if (active && captionEl) {
          const nextCaption = trigger.getAttribute('data-flow-caption');
          if (nextCaption) {
            captionEl.textContent = nextCaption;
          }
        }
      }
      for (const panel of panels) {
        const idx = panel.getAttribute('data-flow-panel');
        const active = idx === targetIndex;
        panel.classList.toggle('is-active', active);
        if (active) {
          panel.removeAttribute('hidden');
        } else {
          panel.setAttribute('hidden', '');
        }
      }
    };

    for (let i = 0; i < triggers.length; i += 1) {
      const trigger = triggers[i];
      trigger.addEventListener('click', () => {
        const targetIndex = trigger.getAttribute('data-flow-step-trigger');
        if (targetIndex !== null) {
          activate(targetIndex);
        }
      });

      trigger.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
          return;
        }
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const nextIdx = (i + delta + triggers.length) % triggers.length;
        const nextTrigger = triggers[nextIdx];
        const targetIndex = nextTrigger.getAttribute('data-flow-step-trigger');
        if (targetIndex !== null) {
          activate(targetIndex);
          nextTrigger.focus();
        }
      });
    }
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

  function initAll() {
    initHeaderScroll();
    initFlowSteps();
    initDemoZoom();
    initFaqAccessibility();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAll);
  } else {
    initAll();
  }
})();
