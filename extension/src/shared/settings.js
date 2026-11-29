(function (globalScope) {
  'use strict';

  const STORAGE_KEY = 'ytDanmakuSettings';

  const SETTINGS_LIMITS = Object.freeze({
    fontSize: Object.freeze({ min: 16, max: 48, step: 2 }),
    speed: Object.freeze({ min: 0.5, max: 2.5, step: 0.1 }),
    opacity: Object.freeze({ min: 0.2, max: 1.0, step: 0.05 }),
    maxComments: Object.freeze({ min: 5, max: 80, step: 5 }),
  });

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    fontSize: 26,
    speed: 1.0,
    opacity: 0.9,
    maxComments: 60,
    color: '#FFFFFF',
  });

  const COLOR_PRESETS = Object.freeze([
    { label: '白', value: '#FFFFFF' },
    { label: '黄', value: '#FFF176' },
    { label: '水色', value: '#80DEEA' },
    { label: 'ピンク', value: '#F48FB1' },
    { label: '緑', value: '#A5D6A7' },
    { label: 'オレンジ', value: '#FFCC80' },
  ]);

  const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

  function clampNumber(value, min, max, fallback, decimals) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
      return fallback;
    }
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num)) {
      return fallback;
    }
    const clamped = Math.min(max, Math.max(min, num));
    if (typeof decimals === 'number') {
      const factor = Math.pow(10, decimals);
      return Math.round(clamped * factor) / factor;
    }
    return Math.round(clamped);
  }

  function sanitizeColor(color, fallback) {
    if (typeof color === 'string') {
      const trimmed = color.trim();
      if (HEX_COLOR_RE.test(trimmed)) {
        return trimmed.toUpperCase();
      }
    }
    return fallback;
  }

  function sanitizeSettings(raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_SETTINGS.enabled,
      fontSize: clampNumber(
        input.fontSize,
        SETTINGS_LIMITS.fontSize.min,
        SETTINGS_LIMITS.fontSize.max,
        DEFAULT_SETTINGS.fontSize
      ),
      speed: clampNumber(
        input.speed,
        SETTINGS_LIMITS.speed.min,
        SETTINGS_LIMITS.speed.max,
        DEFAULT_SETTINGS.speed,
        2
      ),
      opacity: clampNumber(
        input.opacity,
        SETTINGS_LIMITS.opacity.min,
        SETTINGS_LIMITS.opacity.max,
        DEFAULT_SETTINGS.opacity,
        2
      ),
      maxComments: clampNumber(
        input.maxComments,
        SETTINGS_LIMITS.maxComments.min,
        SETTINGS_LIMITS.maxComments.max,
        DEFAULT_SETTINGS.maxComments
      ),
      color: sanitizeColor(input.color, DEFAULT_SETTINGS.color),
    };
  }

  function getChromeStorage(storageOverride) {
    if (storageOverride) {
      return storageOverride;
    }
    if (typeof chrome !== 'undefined' && chrome && chrome.storage && chrome.storage.local) {
      return chrome.storage;
    }
    return null;
  }

  function loadSettings(storageOverride) {
    const storage = getChromeStorage(storageOverride);
    if (!storage || !storage.local) {
      return Promise.resolve(sanitizeSettings(DEFAULT_SETTINGS));
    }

    return new Promise((resolve) => {
      try {
        storage.local.get([STORAGE_KEY], (result) => {
          if (typeof chrome !== 'undefined' && chrome && chrome.runtime && chrome.runtime.lastError) {
            resolve(sanitizeSettings(DEFAULT_SETTINGS));
            return;
          }
          const stored = result && typeof result === 'object' ? result[STORAGE_KEY] : null;
          resolve(sanitizeSettings(stored));
        });
      } catch (_err) {
        resolve(sanitizeSettings(DEFAULT_SETTINGS));
      }
    });
  }

  function saveSettings(partialOrFull, storageOverride) {
    const sanitized = sanitizeSettings(partialOrFull);
    const storage = getChromeStorage(storageOverride);
    if (!storage || !storage.local) {
      return Promise.resolve(sanitized);
    }

    return new Promise((resolve) => {
      try {
        storage.local.set({ [STORAGE_KEY]: sanitized }, () => {
          resolve(sanitized);
        });
      } catch (_err) {
        resolve(sanitized);
      }
    });
  }

  function subscribeSettings(onChange, storageOverride) {
    if (typeof onChange !== 'function') {
      return function noop() {};
    }
    const storage = getChromeStorage(storageOverride);
    if (!storage || !storage.onChanged || typeof storage.onChanged.addListener !== 'function') {
      return function noop() {};
    }

    const listener = (changes, areaName) => {
      if (areaName !== 'local') {
        return;
      }
      if (!changes || !Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY)) {
        return;
      }
      const next = sanitizeSettings(changes[STORAGE_KEY].newValue);
      onChange(next);
    };

    storage.onChanged.addListener(listener);
    return function unsubscribe() {
      if (typeof storage.onChanged.removeListener === 'function') {
        storage.onChanged.removeListener(listener);
      }
    };
  }

  const api = {
    STORAGE_KEY,
    SETTINGS_LIMITS,
    DEFAULT_SETTINGS,
    COLOR_PRESETS,
    sanitizeSettings,
    sanitizeColor,
    loadSettings,
    saveSettings,
    subscribeSettings,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  globalScope.YTDanmaku = globalScope.YTDanmaku || {};
  globalScope.YTDanmaku.Settings = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
