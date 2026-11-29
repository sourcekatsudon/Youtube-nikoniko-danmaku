(function (globalScope) {
  'use strict';

  const Settings = (globalScope.YTDanmaku && globalScope.YTDanmaku.Settings)
    || (typeof require === 'function' ? require('../shared/settings.js') : null);

  function formatSpeed(speed) {
    return `${Number(speed).toFixed(1)}倍`;
  }

  function formatOpacity(opacity) {
    return `${Math.round(Number(opacity) * 100)}%`;
  }

  function initPopup(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const doc = opts.document || (typeof document !== 'undefined' ? document : null);
    const storageOverride = opts.storage || null;

    if (!doc || !Settings) {
      return null;
    }

    const enabledEl = doc.getElementById('enabled');
    const fontSizeEl = doc.getElementById('fontSize');
    const fontSizeValueEl = doc.getElementById('fontSizeValue');
    const speedEl = doc.getElementById('speed');
    const speedValueEl = doc.getElementById('speedValue');
    const opacityEl = doc.getElementById('opacity');
    const opacityValueEl = doc.getElementById('opacityValue');
    const maxCommentsEl = doc.getElementById('maxComments');
    const maxCommentsValueEl = doc.getElementById('maxCommentsValue');
    const colorEl = doc.getElementById('color');
    const colorValueEl = doc.getElementById('colorValue');
    const previewTextEl = doc.getElementById('previewText');
    const previewBoxEl = previewTextEl ? previewTextEl.parentNode : null;
    const resetButtonEl = doc.getElementById('resetButton');
    const saveStatusEl = doc.getElementById('saveStatus');
    const swatchEls = typeof doc.querySelectorAll === 'function'
      ? Array.from(doc.querySelectorAll('.color-swatch'))
      : [];

    let currentSettings = Settings.sanitizeSettings(Settings.DEFAULT_SETTINGS);
    let statusTimer = null;

    function showSavedNotice(text) {
      if (!saveStatusEl) {
        return;
      }
      saveStatusEl.textContent = text;
      if (statusTimer !== null) {
        clearTimeout(statusTimer);
      }
      statusTimer = setTimeout(() => {
        saveStatusEl.textContent = '';
        statusTimer = null;
      }, 1500);
    }

    function renderUi(nextSettings) {
      currentSettings = Settings.sanitizeSettings(nextSettings);

      if (enabledEl) {
        enabledEl.checked = currentSettings.enabled;
      }
      if (fontSizeEl) {
        fontSizeEl.value = String(currentSettings.fontSize);
      }
      if (fontSizeValueEl) {
        fontSizeValueEl.textContent = `${currentSettings.fontSize}px`;
      }
      if (speedEl) {
        speedEl.value = String(currentSettings.speed);
      }
      if (speedValueEl) {
        speedValueEl.textContent = formatSpeed(currentSettings.speed);
      }
      if (opacityEl) {
        opacityEl.value = String(currentSettings.opacity);
      }
      if (opacityValueEl) {
        opacityValueEl.textContent = formatOpacity(currentSettings.opacity);
      }
      if (maxCommentsEl) {
        maxCommentsEl.value = String(currentSettings.maxComments);
      }
      if (maxCommentsValueEl) {
        maxCommentsValueEl.textContent = `${currentSettings.maxComments}件`;
      }
      if (colorEl) {
        colorEl.value = currentSettings.color.toLowerCase();
      }
      if (colorValueEl) {
        colorValueEl.textContent = currentSettings.color;
      }

      for (let i = 0; i < swatchEls.length; i += 1) {
        const swatch = swatchEls[i];
        const swatchColor = (swatch.getAttribute('data-color') || '').toUpperCase();
        if (swatch.style) {
          swatch.style.backgroundColor = swatchColor;
        }
        if (swatch.classList) {
          if (swatchColor === currentSettings.color) {
            swatch.classList.add('is-selected');
          } else {
            swatch.classList.remove('is-selected');
          }
        }
      }

      if (previewTextEl && previewTextEl.style) {
        const previewSize = Math.min(26, Math.max(14, Math.round(currentSettings.fontSize * 0.72)));
        previewTextEl.style.fontSize = `${previewSize}px`;
        previewTextEl.style.opacity = String(currentSettings.opacity);
        previewTextEl.style.color = currentSettings.color;
      }
      if (previewBoxEl && previewBoxEl.classList) {
        if (currentSettings.enabled) {
          previewBoxEl.classList.remove('is-disabled');
        } else {
          previewBoxEl.classList.add('is-disabled');
        }
      }
    }

    function readSettingsFromControls() {
      return Settings.sanitizeSettings({
        enabled: enabledEl ? Boolean(enabledEl.checked) : currentSettings.enabled,
        fontSize: fontSizeEl ? Number(fontSizeEl.value) : currentSettings.fontSize,
        speed: speedEl ? Number(speedEl.value) : currentSettings.speed,
        opacity: opacityEl ? Number(opacityEl.value) : currentSettings.opacity,
        maxComments: maxCommentsEl ? Number(maxCommentsEl.value) : currentSettings.maxComments,
        color: colorEl ? colorEl.value : currentSettings.color,
      });
    }

    function persistCurrentControls(noticeText) {
      const next = readSettingsFromControls();
      renderUi(next);
      return Settings.saveSettings(next, storageOverride).then((saved) => {
        showSavedNotice(noticeText || '反映しました');
        return saved;
      });
    }

    if (enabledEl) {
      enabledEl.addEventListener('change', () => persistCurrentControls(enabledEl.checked ? 'オンにしました' : 'オフにしました'));
    }
    if (fontSizeEl) {
      fontSizeEl.addEventListener('input', () => persistCurrentControls('反映しました'));
    }
    if (speedEl) {
      speedEl.addEventListener('input', () => persistCurrentControls('反映しました'));
    }
    if (opacityEl) {
      opacityEl.addEventListener('input', () => persistCurrentControls('反映しました'));
    }
    if (maxCommentsEl) {
      maxCommentsEl.addEventListener('input', () => persistCurrentControls('反映しました'));
    }
    if (colorEl) {
      colorEl.addEventListener('input', () => persistCurrentControls('反映しました'));
    }

    for (let i = 0; i < swatchEls.length; i += 1) {
      const swatch = swatchEls[i];
      swatch.addEventListener('click', () => {
        const swatchColor = swatch.getAttribute('data-color');
        if (colorEl && swatchColor) {
          colorEl.value = swatchColor.toLowerCase();
        }
        persistCurrentControls('色を変更しました');
      });
    }

    if (resetButtonEl) {
      resetButtonEl.addEventListener('click', () => {
        const defaults = Settings.sanitizeSettings(Settings.DEFAULT_SETTINGS);
        renderUi(defaults);
        Settings.saveSettings(defaults, storageOverride).then(() => {
          showSavedNotice('初期化しました');
        });
      });
    }

    const readyPromise = Settings.loadSettings(storageOverride).then((loaded) => {
      renderUi(loaded);
      return loaded;
    });

    const unsubscribe = Settings.subscribeSettings((updated) => {
      renderUi(updated);
    }, storageOverride);

    return {
      readyPromise,
      renderUi,
      readSettingsFromControls,
      persistCurrentControls,
      getCurrentSettings: () => ({ ...currentSettings }),
      destroy: () => {
        if (statusTimer !== null) {
          clearTimeout(statusTimer);
          statusTimer = null;
        }
        unsubscribe();
      },
    };
  }

  const api = {
    formatSpeed,
    formatOpacity,
    initPopup,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  globalScope.YTDanmaku = globalScope.YTDanmaku || {};
  globalScope.YTDanmaku.Popup = api;

  if ((typeof module === 'undefined' || !module.exports) && typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => initPopup());
    } else {
      initPopup();
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
