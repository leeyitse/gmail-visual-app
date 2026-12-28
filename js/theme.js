/**
 * Theme Controller — Default Light, Remember User Selection
 * First visit always starts in Light mode without writing to localStorage;
 * preference is saved only when the user explicitly switches themes.
 */

import { APP_CONFIG } from './config.js?v=20261228c';

const VALID_MODES = new Set(['light', 'dark', 'system']);
let mediaQuery = null;
const listeners = new Set();

export function getThemeMode() {
  try {
    const saved = localStorage.getItem(APP_CONFIG.STORAGE_KEY_THEME);
    if (VALID_MODES.has(saved)) return saved;
  } catch {
    // Fallback to light
  }
  return 'light';
}

export function resolveEffectiveTheme(mode = getThemeMode()) {
  if (mode === 'light' || mode === 'dark') return mode;
  const prefersDark =
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  return prefersDark ? 'dark' : 'light';
}

function renderThemeDom(mode) {
  const normalized = VALID_MODES.has(mode) ? mode : 'light';
  const effective = resolveEffectiveTheme(normalized);
  document.documentElement.dataset.theme = effective;
  document.documentElement.dataset.themeMode = normalized;

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', effective === 'dark' ? '#101828' : '#1d5bbf');
  }

  listeners.forEach((fn) => fn({ mode: normalized, effective }));
  return { mode: normalized, effective };
}

export function applyTheme(mode = 'light') {
  const normalized = VALID_MODES.has(mode) ? mode : 'light';
  try {
    localStorage.setItem(APP_CONFIG.STORAGE_KEY_THEME, normalized);
  } catch {
    // Ignore storage quota errors
  }
  return renderThemeDom(normalized);
}

export function cycleThemeMode() {
  const order = ['light', 'dark', 'system'];
  const current = getThemeMode();
  const next = order[(order.indexOf(current) + 1) % order.length];
  return applyTheme(next);
}

export function initTheme(onChange) {
  if (typeof onChange === 'function') {
    listeners.add(onChange);
  }

  if (!mediaQuery && typeof window !== 'undefined' && window.matchMedia) {
    mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    mediaQuery.addEventListener('change', () => {
      if (getThemeMode() === 'system') {
        renderThemeDom('system');
      }
    });
  }

  return renderThemeDom(getThemeMode());
}
