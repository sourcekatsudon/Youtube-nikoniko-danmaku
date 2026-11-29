(function (globalScope) {
  'use strict';

  const Settings = (globalScope.YTDanmaku && globalScope.YTDanmaku.Settings)
    || (typeof require === 'function' ? require('../shared/settings.js') : null);
  const Message = (globalScope.YTDanmaku && globalScope.YTDanmaku.Message)
    || (typeof require === 'function' ? require('../shared/message.js') : null);
  const Engine = (globalScope.YTDanmaku && globalScope.YTDanmaku.Engine)
    || (typeof require === 'function' ? require('../shared/danmaku-engine.js') : null);
  const Navigation = (globalScope.YTDanmaku && globalScope.YTDanmaku.Navigation)
    || (typeof require === 'function' ? require('../shared/navigation.js') : null);

  const OVERLAY_CLASS = 'ytd-danmaku-overlay';
  const ITEM_CLASS = 'ytd-danmaku-item';
  const STATUS_CLASS = 'ytd-danmaku-status';
  const PAUSED_CLASS = 'ytd-danmaku-paused';
  const HIDDEN_CLASS = 'ytd-danmaku-hidden';

  const PLAYER_SELECTORS = [
    '#movie_player',
    '.html5-video-player',
  ];

  const CHAT_IFRAME_SELECTORS = [
    'ytd-live-chat-frame iframe#chatframe',
    'iframe#chatframe',
    'ytd-live-chat-frame iframe',
  ];

  const TICK_INTERVAL_MS = 120;
  const WATCHDOG_INTERVAL_MS = 1000;
  const STATUS_TOAST_MS = 3500;

  function findPlayerElement(doc) {
    if (!doc || typeof doc.querySelector !== 'function') {
      return null;
    }
    for (let i = 0; i < PLAYER_SELECTORS.length; i += 1) {
      const el = doc.querySelector(PLAYER_SELECTORS[i]);
      if (el) {
        return el;
      }
    }
    return null;
  }

  function findChatIframe(doc) {
    if (!doc || typeof doc.querySelector !== 'function') {
      return null;
    }
    for (let i = 0; i < CHAT_IFRAME_SELECTORS.length; i += 1) {
      const el = doc.querySelector(CHAT_IFRAME_SELECTORS[i]);
      if (el) {
        return el;
      }
    }
    return null;
  }

  function isElementHiddenOrCollapsed(el) {
    if (!el) {
      return true;
    }
    if (el.hidden) {
      return true;
    }
    if (typeof el.getAttribute === 'function' && el.getAttribute('collapsed') !== null) {
      return true;
    }
    const parentFrame = typeof el.closest === 'function' ? el.closest('ytd-live-chat-frame') : null;
    if (parentFrame) {
      if (parentFrame.hidden) {
        return true;
      }
      if (typeof parentFrame.hasAttribute === 'function' && parentFrame.hasAttribute('collapsed')) {
        return true;
      }
    }
    return false;
  }

  function measureControlsReserve(playerEl) {
    if (!playerEl || typeof playerEl.querySelector !== 'function') {
      return Engine.DEFAULT_BOTTOM_RESERVE;
    }
    const chromeBottom = playerEl.querySelector('.ytp-chrome-bottom');
    if (chromeBottom && typeof chromeBottom.getBoundingClientRect === 'function') {
      const rect = chromeBottom.getBoundingClientRect();
      if (rect && rect.height > 0) {
        return Math.max(Engine.DEFAULT_BOTTOM_RESERVE, Math.ceil(rect.height + 24));
      }
    }
    return Engine.DEFAULT_BOTTOM_RESERVE;
  }

  function createOverlayController(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const win = opts.window || (typeof window !== 'undefined' ? window : null);
    const doc = opts.document || (win && win.document) || (typeof document !== 'undefined' ? document : null);
    const ResizeObserverCtor = opts.ResizeObserver || (win && win.ResizeObserver) || (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null);
    const MutationObserverCtor = opts.MutationObserver || (win && win.MutationObserver) || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const expectedOrigin = typeof opts.expectedOrigin === 'string'
      ? opts.expectedOrigin
      : (win && win.location ? win.location.origin : '');
    const storageOverride = opts.storage || null;
    const fixtureMode = Boolean(opts.fixtureMode);

    let settings = Settings.sanitizeSettings(opts.initialSettings || Settings.DEFAULT_SETTINGS);
    const engine = Engine.createDanmakuEngine({ settings });
    const deduper = Message.createIdDeduper({ capacity: opts.dedupCapacity || Message.DEFAULT_DEDUP_CAPACITY });
    const navTracker = Navigation.createNavigationTracker(
      opts.initialHref || (win && win.location ? win.location.href : '')
    );

    let playerEl = null;
    let videoEl = null;
    let overlayEl = null;
    let statusEl = null;
    let statusHideTimer = null;
    let activeIframe = null;
    let activeSessionToken = null;
    let chatStatus = Navigation.CHAT_STATUS.UNAVAILABLE;

    let resizeObserver = null;
    let domObserver = null;
    let tickTimer = null;
    let watchdogTimer = null;
    let unsubscribeStorage = null;
    let hasSettingsOverride = false;
    let destroyed = false;

    const activeDomNodes = new Map();
    const vod = !fixtureMode && globalScope.YTDanmaku?.Vod ? globalScope.YTDanmaku.Vod.createSource({window:win,document:doc}) : null;
    let wasVod = false;
    let vodNavigating = false;
    const playerToggle = globalScope.YTDanmaku?.PlayerToggle?.createPlayerToggle({
      document: doc,
      onToggle(enabled) {
        if (destroyed) return;
        applySettings({...settings, enabled});
        Settings.saveSettings(settings, storageOverride);
      }
    });

    function getViewportSize(el) {
      if (!el) {
        return { width: 1280, height: 720 };
      }
      if (typeof el.getBoundingClientRect === 'function') {
        const rect = el.getBoundingClientRect();
        if (rect && rect.width > 0 && rect.height > 0) {
          return { width: Math.round(rect.width), height: Math.round(rect.height) };
        }
      }
      const width = el.clientWidth || 1280;
      const height = el.clientHeight || 720;
      return { width, height };
    }

    function updateViewport() {
      if (!playerEl) {
        return;
      }
      const size = getViewportSize(playerEl);
      const bottomReserve = measureControlsReserve(playerEl);
      engine.setViewport(size.width, size.height, bottomReserve);
    }

    function setChatStatus(nextStatus, notifyUnavailable) {
      const prevStatus = chatStatus;
      chatStatus = nextStatus;
      if (overlayEl && typeof overlayEl.setAttribute === 'function') {
        overlayEl.setAttribute('data-chat-status', nextStatus);
      }

      if (
        notifyUnavailable &&
        nextStatus === Navigation.CHAT_STATUS.UNAVAILABLE &&
        prevStatus !== Navigation.CHAT_STATUS.UNAVAILABLE
      ) {
        showStatusNotice('ライブチャットが利用できません');
      } else if (nextStatus === Navigation.CHAT_STATUS.LIVE || nextStatus === Navigation.CHAT_STATUS.REPLAY) {
        hideStatusNotice();
      }
    }

    function showStatusNotice(messageText) {
      if (!statusEl || !settings.enabled) {
        return;
      }
      statusEl.textContent = messageText;
      statusEl.classList.add('ytd-danmaku-status-visible');
      if (statusHideTimer !== null) {
        clearTimeout(statusHideTimer);
      }
      statusHideTimer = setTimeout(() => {
        hideStatusNotice();
      }, STATUS_TOAST_MS);
    }

    function hideStatusNotice() {
      if (statusHideTimer !== null) {
        clearTimeout(statusHideTimer);
        statusHideTimer = null;
      }
      if (statusEl && statusEl.classList) {
        statusEl.classList.remove('ytd-danmaku-status-visible');
      }
    }

    function clearRenderedComments() {
      for (const entry of activeDomNodes.values()) {
        if (entry.fallbackTimer !== null) {
          clearTimeout(entry.fallbackTimer);
        }
        if (entry.el && entry.el.parentNode) {
          entry.el.parentNode.removeChild(entry.el);
        }
      }
      activeDomNodes.clear();
      engine.clear();
    }

    function removeRenderedComment(seqId) {
      const entry = activeDomNodes.get(seqId);
      if (!entry) {
        return;
      }
      if (entry.fallbackTimer !== null) {
        clearTimeout(entry.fallbackTimer);
      }
      if (entry.el && entry.el.parentNode) {
        entry.el.parentNode.removeChild(entry.el);
      }
      activeDomNodes.delete(seqId);
      engine.completeItem(seqId);
    }

    function applySettingsToExistingDom() {
      playerToggle?.sync(settings.enabled);
      if (!overlayEl) {
        return;
      }
      if (settings.enabled) {
        overlayEl.classList.remove(HIDDEN_CLASS);
      } else {
        overlayEl.classList.add(HIDDEN_CLASS);
        clearRenderedComments();
        hideStatusNotice();
        return;
      }

      for (const entry of activeDomNodes.values()) {
        if (entry.el && entry.el.style) {
          entry.el.style.opacity = String(settings.opacity);
          entry.el.style.color = settings.color;
        }
      }
    }

    function applySettings(nextRaw, isInitialLoad) {
      if (!isInitialLoad) {
        hasSettingsOverride = true;
      }
      settings = Settings.sanitizeSettings(nextRaw);
      engine.setSettings(settings);
      applySettingsToExistingDom();
    }

    function measureTextWidth(text, fontSize) {
      return Engine.estimateTextWidth(text, fontSize);
    }

    function renderPlacement(placement) {
      if (!overlayEl || !doc || typeof doc.createElement !== 'function') {
        return;
      }
      const el = doc.createElement('div');
      el.className = ITEM_CLASS;
      // Strict plain text assignment: never parse or execute HTML.
      el.textContent = placement.text;

      el.style.top = `${placement.top}px`;
      el.style.fontSize = `${placement.fontSize}px`;
      el.style.opacity = String(placement.opacity);
      el.style.color = placement.color;
      if (typeof el.style.setProperty === 'function') {
        el.style.setProperty('--ytd-start-x', `${placement.startX}px`);
        el.style.setProperty('--ytd-end-x', `${placement.endX}px`);
        el.style.setProperty('--ytd-duration', `${placement.durationMs}ms`);
      }

      if (typeof el.addEventListener === 'function') {
        el.addEventListener('animationend', () => {
          removeRenderedComment(placement.seqId);
        });
      }

      overlayEl.appendChild(el);

      const fallbackTimer = setTimeout(() => {
        const stats = engine.getStats();
        if (!stats.paused) {
          removeRenderedComment(placement.seqId);
        }
      }, placement.durationMs + 350);

      activeDomNodes.set(placement.seqId, {
        el,
        placement,
        fallbackTimer,
      });
    }

    function drainEngine() {
      if (destroyed) {
        return;
      }
      if (vod && !vodNavigating) {
        const nav=navTracker.getCurrent();
        const live=Boolean(activeIframe || playerEl?.classList?.contains('ytp-live') || doc?.querySelector?.('ytd-watch-flexy[is-live-now]'));
        const result=vod.poll({videoId:nav.isWatchPage?nav.videoId:null,video:videoEl,player:playerEl,enabled:settings.enabled,live,wall:nowFn(),density:settings.maxComments,budget:Math.max(0,8-engine.getStats().queueLength)});
        if(result.reset || (wasVod&&!result.active))clearRenderedComments();
        wasVod=result.active;
        if(overlayEl&&result.active){
          overlayEl.setAttribute('data-chat-status','video-comments');
          overlayEl.setAttribute('data-comment-count',String(result.count));
          hideStatusNotice();
        }
        for(const item of result.items)engine.enqueue({text:item.text,messageKind:'text'},nowFn());
      }
      const result = engine.tick(nowFn(), measureTextWidth);
      for (let i = 0; i < result.expiredIds.length; i += 1) {
        removeRenderedComment(result.expiredIds[i]);
      }
      for (let i = 0; i < result.spawned.length; i += 1) {
        renderPlacement(result.spawned[i]);
      }
    }

    function handleVideoPause() {
      engine.pause(nowFn());
      if (overlayEl && overlayEl.classList) {
        overlayEl.classList.add(PAUSED_CLASS);
      }
    }

    function handleVideoPlay() {
      engine.resume(nowFn());
      if (overlayEl && overlayEl.classList) {
        overlayEl.classList.remove(PAUSED_CLASS);
      }
      drainEngine();
    }

    function detachVideoListeners() {
      if (videoEl && typeof videoEl.removeEventListener === 'function') {
        videoEl.removeEventListener('pause', handleVideoPause);
        videoEl.removeEventListener('play', handleVideoPlay);
      }
      videoEl = null;
    }

    function attachVideoListeners(nextVideo) {
      if (nextVideo === videoEl) {
        return;
      }
      detachVideoListeners();
      videoEl = nextVideo;
      if (!videoEl) {
        return;
      }
      if (typeof videoEl.addEventListener === 'function') {
        videoEl.addEventListener('pause', handleVideoPause);
        videoEl.addEventListener('play', handleVideoPlay);
      }
      if (videoEl.paused) {
        handleVideoPause();
      } else {
        handleVideoPlay();
      }
    }

    function ensureOverlayMounted() {
      if (!doc) {
        return false;
      }
      const nextPlayer = findPlayerElement(doc);
      if (!nextPlayer) {
        playerToggle?.remove();
        return false;
      }
      if (fixtureMode || (navTracker.getCurrent().isWatchPage && !vodNavigating)) {
        playerToggle?.mount(nextPlayer, settings.enabled);
      } else {
        playerToggle?.remove();
      }

      if (nextPlayer !== playerEl || !overlayEl || overlayEl.parentNode !== nextPlayer) {
        if (resizeObserver) {
          resizeObserver.disconnect();
          resizeObserver = null;
        }
        if (overlayEl && overlayEl.parentNode) {
          overlayEl.parentNode.removeChild(overlayEl);
        }

        playerEl = nextPlayer;
        overlayEl = doc.createElement('div');
        overlayEl.className = OVERLAY_CLASS;
        overlayEl.setAttribute('aria-hidden', 'true');
        overlayEl.setAttribute('data-chat-status', chatStatus);

        statusEl = doc.createElement('div');
        statusEl.className = STATUS_CLASS;
        overlayEl.appendChild(statusEl);

        playerEl.appendChild(overlayEl);

        if (ResizeObserverCtor) {
          resizeObserver = new ResizeObserverCtor(() => {
            updateViewport();
          });
          resizeObserver.observe(playerEl);
        }

        updateViewport();
        applySettingsToExistingDom();
      }

      const foundVideo = typeof playerEl.querySelector === 'function'
        ? (playerEl.querySelector('video.html5-main-video') || playerEl.querySelector('video'))
        : null;
      attachVideoListeners(foundVideo);
      return true;
    }

    function sendHandshakeToIframe(iframe) {
      if (!iframe || !iframe.contentWindow || typeof iframe.contentWindow.postMessage !== 'function') {
        return false;
      }
      if (!Message.isAllowedOrigin(expectedOrigin, expectedOrigin)) {
        return false;
      }
      if (!activeSessionToken) {
        activeSessionToken = Message.createSessionToken();
      }
      const handshake = Message.buildProtocolMessage(Message.MESSAGE_TYPES.HOST_HANDSHAKE, {
        sessionToken: activeSessionToken,
      });
      if (!handshake) {
        return false;
      }
      try {
        iframe.contentWindow.postMessage(handshake, expectedOrigin);
        return true;
      } catch (_err) {
        return false;
      }
    }

    function handleIframeLoad() {
      if (destroyed || !activeIframe) {
        return;
      }
      activeSessionToken = Message.createSessionToken();
      sendHandshakeToIframe(activeIframe);
    }

    function detachIframe() {
      if (activeIframe && typeof activeIframe.removeEventListener === 'function') {
        activeIframe.removeEventListener('load', handleIframeLoad);
      }
      activeIframe = null;
      activeSessionToken = null;
    }

    function syncChatIframe() {
      if (!doc) {
        return;
      }
      const currentNav = navTracker.getCurrent();
      if (!fixtureMode && !currentNav.isWatchPage) {
        detachIframe();
        setChatStatus(Navigation.CHAT_STATUS.UNAVAILABLE, false);
        return;
      }

      const foundIframe = findChatIframe(doc);
      if (!foundIframe || isElementHiddenOrCollapsed(foundIframe)) {
        const hadIframe = Boolean(activeIframe);
        detachIframe();
        setChatStatus(Navigation.CHAT_STATUS.UNAVAILABLE, hadIframe);
        return;
      }

      if (foundIframe !== activeIframe) {
        detachIframe();
        activeIframe = foundIframe;
        activeSessionToken = Message.createSessionToken();
        if (typeof activeIframe.addEventListener === 'function') {
          activeIframe.addEventListener('load', handleIframeLoad);
        }
        setChatStatus(Navigation.CHAT_STATUS.CONNECTING, false);
        sendHandshakeToIframe(activeIframe);
      }
    }

    function handleIncomingMessage(event) {
      if (destroyed || !event) {
        return false;
      }
      if (!Message.isAllowedOrigin(event.origin, expectedOrigin)) {
        return false;
      }

      // Re-check iframe binding in case the chat iframe mounted before DOM observer ran.
      if (!activeIframe) {
        syncChatIframe();
      }

      if (!activeIframe || !activeIframe.contentWindow || event.source !== activeIframe.contentWindow) {
        return false;
      }

      const validated = Message.validateProtocolMessage(event.data, {
        expectedSessionToken: activeSessionToken,
      });
      if (!validated) {
        return false;
      }

      if (validated.type === Message.MESSAGE_TYPES.CHAT_READY) {
        if (!activeSessionToken) {
          activeSessionToken = Message.createSessionToken();
        }
        sendHandshakeToIframe(activeIframe);
        setChatStatus(
          validated.chatMode === 'replay'
            ? Navigation.CHAT_STATUS.REPLAY
            : Navigation.CHAT_STATUS.LIVE,
          false
        );
        return true;
      }

      if (validated.type === Message.MESSAGE_TYPES.CHAT_UNAVAILABLE) {
        setChatStatus(Navigation.CHAT_STATUS.UNAVAILABLE, true);
        return true;
      }

      if (validated.type === Message.MESSAGE_TYPES.CHAT_DISCONNECT) {
        activeSessionToken = null;
        setChatStatus(Navigation.CHAT_STATUS.UNAVAILABLE, false);
        return true;
      }

      if (validated.type === Message.MESSAGE_TYPES.CHAT_MESSAGE) {
        setChatStatus(
          validated.chatMode === 'replay'
            ? Navigation.CHAT_STATUS.REPLAY
            : Navigation.CHAT_STATUS.LIVE,
          false
        );

        if (!settings.enabled) {
          return false;
        }
        if (doc && doc.hidden) {
          return false;
        }
        if (validated.id && !deduper.add(validated.id)) {
          return false;
        }

        ensureOverlayMounted();
        if(wasVod){clearRenderedComments();wasVod=false;}
        engine.enqueue(
          {
            id: validated.id,
            text: validated.text,
            messageKind: validated.messageKind,
          },
          nowFn()
        );
        drainEngine();
        return true;
      }

      return false;
    }

    function handleNavigation(nextHref) {
      const href = typeof nextHref === 'string'
        ? nextHref
        : (win && win.location ? win.location.href : '');
      const transition = navTracker.update(href);
      if (!transition.changed) {
        return false;
      }

      clearRenderedComments();
      if(vod)vod.reset();
      wasVod=false;
      vodNavigating=false;
      deduper.clear();
      detachIframe();
      hideStatusNotice();
      setChatStatus(Navigation.CHAT_STATUS.UNAVAILABLE, false);

      if (!transition.current.isWatchPage && !fixtureMode) playerToggle?.remove();
      if (transition.current.isWatchPage || fixtureMode) {
        ensureOverlayMounted();
        updateViewport();
        syncChatIframe();
      }
      return true;
    }

    function handleResizeOrFullscreen() {
      ensureOverlayMounted();
      updateViewport();
    }

    function handleVisibilityChange() {
      if (doc && doc.hidden) {
        // Clear pending queue so hidden tab never replays stale backlog on return.
        engine.clear();
      }
    }

    function handleNavigateFinish() {
      vodNavigating=false;
      handleNavigation();
    }

    function handleNavigateStart() {
      vodNavigating=true;
      playerToggle?.remove();
      if(vod)vod.reset();
      wasVod=false;
      clearRenderedComments();
      deduper.clear();
    }

    function handlePopState() {
      handleNavigation();
    }

    function start() {
      if (destroyed || !win || !doc) {
        return false;
      }

      Settings.loadSettings(storageOverride).then((loaded) => {
        if (!destroyed && !hasSettingsOverride) {
          applySettings(loaded, true);
        }
      });

      unsubscribeStorage = Settings.subscribeSettings((nextSettings) => {
        if (!destroyed) {
          applySettings(nextSettings);
        }
      }, storageOverride);

      if (typeof win.addEventListener === 'function') {
        win.addEventListener('message', handleIncomingMessage);
        win.addEventListener('resize', handleResizeOrFullscreen);
        win.addEventListener('yt-navigate-finish', handleNavigateFinish);
        win.addEventListener('yt-navigate-start', handleNavigateStart);
        win.addEventListener('popstate', handlePopState);
      }

      if (typeof doc.addEventListener === 'function') {
        doc.addEventListener('fullscreenchange', handleResizeOrFullscreen);
        doc.addEventListener('visibilitychange', handleVisibilityChange);
      }

      ensureOverlayMounted();
      syncChatIframe();

      if (MutationObserverCtor && (doc.body || doc.documentElement)) {
        domObserver = new MutationObserverCtor(() => {
          ensureOverlayMounted();
          syncChatIframe();
        });
        domObserver.observe(doc.body || doc.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['collapsed', 'hidden', 'src'],
        });
      }

      tickTimer = setInterval(drainEngine, TICK_INTERVAL_MS);
      watchdogTimer = setInterval(() => {
        handleNavigation();
        ensureOverlayMounted();
        syncChatIframe();
      }, WATCHDOG_INTERVAL_MS);

      return true;
    }

    function destroy() {
      if (destroyed) {
        return;
      }
      destroyed = true;
      playerToggle?.remove();
      if(vod)vod.reset();
      clearRenderedComments();
      hideStatusNotice();
      detachVideoListeners();
      detachIframe();
      deduper.clear();

      if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
      if (watchdogTimer !== null) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      if (domObserver) {
        domObserver.disconnect();
        domObserver = null;
      }
      if (unsubscribeStorage) {
        unsubscribeStorage();
        unsubscribeStorage = null;
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('message', handleIncomingMessage);
        win.removeEventListener('resize', handleResizeOrFullscreen);
        win.removeEventListener('yt-navigate-finish', handleNavigateFinish);
        win.removeEventListener('yt-navigate-start', handleNavigateStart);
        win.removeEventListener('popstate', handlePopState);
      }
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('fullscreenchange', handleResizeOrFullscreen);
        doc.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (overlayEl && overlayEl.parentNode) {
        overlayEl.parentNode.removeChild(overlayEl);
      }
      overlayEl = null;
      statusEl = null;
      playerEl = null;
    }

    function getState() {
      return {
        destroyed,
        chatStatus,
        hasOverlay: Boolean(overlayEl),
        hasActiveIframe: Boolean(activeIframe),
        hasSessionToken: Boolean(activeSessionToken),
        activeSessionToken,
        renderedCount: activeDomNodes.size,
        settings: { ...settings },
        engineStats: engine.getStats(),
      };
    }

    return {
      start,
      destroy,
      applySettings,
      handleIncomingMessage,
      handleNavigation,
      handleResizeOrFullscreen,
      syncChatIframe,
      ensureOverlayMounted,
      drainEngine,
      clearRenderedComments,
      getState,
    };
  }

  function autoBoot() {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    if (window.top !== window) {
      return;
    }
    if (window.__ytDanmakuOverlayStarted) {
      return;
    }
    const isFixtureMode = Boolean(
      document.documentElement && document.documentElement.dataset && document.documentElement.dataset.ytDanmakuFixtureHost === 'true'
    );
    window.__ytDanmakuOverlayStarted = true;
    const controller = createOverlayController({
      window,
      document,
      fixtureMode: isFixtureMode,
    });
    controller.start();
    globalScope.YTDanmaku = globalScope.YTDanmaku || {};
    globalScope.YTDanmaku._activeOverlayController = controller;
  }

  const api = {
    OVERLAY_CLASS,
    ITEM_CLASS,
    STATUS_CLASS,
    PAUSED_CLASS,
    HIDDEN_CLASS,
    findPlayerElement,
    findChatIframe,
    measureControlsReserve,
    createOverlayController,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  globalScope.YTDanmaku = globalScope.YTDanmaku || {};
  globalScope.YTDanmaku.Overlay = api;

  if (typeof module === 'undefined' || !module.exports) {
    autoBoot();
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
