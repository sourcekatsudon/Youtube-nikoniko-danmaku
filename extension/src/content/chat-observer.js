(function (globalScope) {
  'use strict';

  const Message = (globalScope.YTDanmaku && globalScope.YTDanmaku.Message)
    || (typeof require === 'function' ? require('../shared/message.js') : null);

  const ITEMS_SELECTORS = [
    'yt-live-chat-item-list-renderer #items',
    '#items.yt-live-chat-item-list-renderer',
    '#chat-messages #items',
  ];

  const UNAVAILABLE_SELECTORS = [
    'yt-live-chat-unavailable-message-renderer',
    'yt-live-chat-restricted-participation-renderer[is-disabled]',
  ];

  const RENDERER_TAGS = new Set([
    'YT-LIVE-CHAT-TEXT-MESSAGE-RENDERER',
    'YT-LIVE-CHAT-PAID-MESSAGE-RENDERER',
    'YT-LIVE-CHAT-MEMBERSHIP-ITEM-RENDERER',
  ]);

  const DEFAULT_INITIAL_GRACE_MS = 800;
  const HANDSHAKE_RETRY_MS = 500;
  const MAX_HANDSHAKE_RETRIES = 12;

  function detectChatMode(href) {
    if (typeof href === 'string' && href.includes('live_chat_replay')) {
      return 'replay';
    }
    return 'live';
  }

  function findItemsContainer(doc) {
    if (!doc || typeof doc.querySelector !== 'function') {
      return null;
    }
    for (let i = 0; i < ITEMS_SELECTORS.length; i += 1) {
      const el = doc.querySelector(ITEMS_SELECTORS[i]);
      if (el) {
        return el;
      }
    }
    return null;
  }

  function isChatUnavailableDom(doc) {
    if (!doc || typeof doc.querySelector !== 'function') {
      return false;
    }
    for (let i = 0; i < UNAVAILABLE_SELECTORS.length; i += 1) {
      const el = doc.querySelector(UNAVAILABLE_SELECTORS[i]);
      if (el) {
        return true;
      }
    }
    return false;
  }

  function createChatObserver(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const win = opts.window || (typeof window !== 'undefined' ? window : null);
    const doc = opts.document || (win && win.document) || (typeof document !== 'undefined' ? document : null);
    const MutationObserverCtor = opts.MutationObserver || (win && win.MutationObserver) || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const initialGraceMs = typeof opts.initialGraceMs === 'number' && opts.initialGraceMs >= 0
      ? opts.initialGraceMs
      : DEFAULT_INITIAL_GRACE_MS;

    const href = typeof opts.href === 'string' ? opts.href : (win && win.location ? win.location.href : '');
    const chatMode = opts.chatMode || detectChatMode(href);
    const targetOrigin = typeof opts.targetOrigin === 'string'
      ? opts.targetOrigin
      : (win && win.location ? win.location.origin : '');
    const allowedOrigin = opts.allowedOrigin || targetOrigin;

    const deduper = Message.createIdDeduper({ capacity: opts.dedupCapacity || Message.DEFAULT_DEDUP_CAPACITY });
    const seenNodes = new WeakSet();

    let sessionToken = null;
    let currentItemsEl = null;
    let itemsMountedAt = 0;
    let itemsObserver = null;
    let rootObserver = null;
    let handshakeTimer = null;
    let handshakeAttempts = 0;
    let destroyed = false;
    let lastUnavailableSent = false;

    function canPostToParent() {
      if (!win || !win.parent || win.parent === win) {
        return false;
      }
      if (!Message.isAllowedOrigin(targetOrigin, allowedOrigin)) {
        return false;
      }
      return typeof win.parent.postMessage === 'function';
    }

    function postToParent(payload) {
      if (!payload || !canPostToParent()) {
        return false;
      }
      try {
        win.parent.postMessage(payload, targetOrigin);
        return true;
      } catch (_err) {
        return false;
      }
    }

    function sendReady() {
      const msg = Message.buildProtocolMessage(Message.MESSAGE_TYPES.CHAT_READY, {
        chatMode,
      });
      postToParent(msg);
    }

    function sendUnavailable(reason) {
      if (lastUnavailableSent) {
        return;
      }
      lastUnavailableSent = true;
      const msg = Message.buildProtocolMessage(Message.MESSAGE_TYPES.CHAT_UNAVAILABLE, {
        sessionToken,
        reason: reason || 'chat-unavailable',
      });
      postToParent(msg);
    }

    function stopHandshakeTimer() {
      if (handshakeTimer !== null) {
        clearInterval(handshakeTimer);
        handshakeTimer = null;
      }
    }

    function startHandshake() {
      sendReady();
      handshakeAttempts = 1;
      stopHandshakeTimer();
      handshakeTimer = setInterval(() => {
        if (destroyed || sessionToken || handshakeAttempts >= MAX_HANDSHAKE_RETRIES) {
          stopHandshakeTimer();
          return;
        }
        handshakeAttempts += 1;
        sendReady();
      }, HANDSHAKE_RETRY_MS);
    }

    function recordWithoutEmitting(node) {
      if (!node || node.nodeType !== 1) {
        return;
      }
      seenNodes.add(node);
      const rawId = (typeof node.getAttribute === 'function' && node.getAttribute('id')) || node.id || null;
      if (rawId) {
        deduper.add(rawId);
      }
    }

    function seedExistingHistory(itemsEl) {
      if (!itemsEl || !itemsEl.children) {
        return;
      }
      const children = itemsEl.children;
      for (let i = 0; i < children.length; i += 1) {
        recordWithoutEmitting(children[i]);
      }
    }

    function collectRendererNodes(node, out) {
      if (!node || node.nodeType !== 1) {
        return;
      }
      const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
      if (RENDERER_TAGS.has(tag)) {
        out.push(node);
        return;
      }
      if (typeof node.querySelectorAll === 'function') {
        const nested = node.querySelectorAll(
          'yt-live-chat-text-message-renderer, yt-live-chat-paid-message-renderer, yt-live-chat-membership-item-renderer'
        );
        for (let i = 0; i < nested.length; i += 1) {
          out.push(nested[i]);
        }
      }
    }

    function processIncomingRenderer(rendererEl) {
      if (!rendererEl || seenNodes.has(rendererEl)) {
        return false;
      }

      const elapsed = nowFn() - itemsMountedAt;
      if (elapsed < initialGraceMs) {
        recordWithoutEmitting(rendererEl);
        return false;
      }

      const extracted = Message.extractChatMessageFromRenderer(rendererEl, { chatMode });
      if (!extracted) {
        return false;
      }

      seenNodes.add(rendererEl);
      if (extracted.id && !deduper.add(extracted.id)) {
        return false;
      }

      if (!sessionToken) {
        return false;
      }

      const protocolMsg = Message.buildProtocolMessage(Message.MESSAGE_TYPES.CHAT_MESSAGE, {
        sessionToken,
        text: extracted.text,
        id: extracted.id,
        chatMode: extracted.chatMode,
        messageKind: extracted.messageKind,
      });

      return postToParent(protocolMsg);
    }

    function handleItemsMutations(mutations) {
      if (destroyed || !Array.isArray(mutations)) {
        return;
      }
      const candidates = [];
      for (let i = 0; i < mutations.length; i += 1) {
        const record = mutations[i];
        if (!record || !record.addedNodes) {
          continue;
        }
        for (let j = 0; j < record.addedNodes.length; j += 1) {
          collectRendererNodes(record.addedNodes[j], candidates);
        }
      }
      for (let i = 0; i < candidates.length; i += 1) {
        processIncomingRenderer(candidates[i]);
      }
    }

    function bindItemsContainer(itemsEl) {
      if (itemsEl === currentItemsEl) {
        return;
      }
      if (itemsObserver) {
        itemsObserver.disconnect();
        itemsObserver = null;
      }

      currentItemsEl = itemsEl;
      if (!itemsEl) {
        return;
      }

      lastUnavailableSent = false;
      itemsMountedAt = nowFn();
      seedExistingHistory(itemsEl);

      if (MutationObserverCtor) {
        itemsObserver = new MutationObserverCtor(handleItemsMutations);
        itemsObserver.observe(itemsEl, { childList: true, subtree: false });
      }
    }

    function checkStructure() {
      if (destroyed || !doc) {
        return;
      }
      const itemsEl = findItemsContainer(doc);
      if (itemsEl) {
        if (itemsEl !== currentItemsEl) {
          bindItemsContainer(itemsEl);
        }
        return;
      }

      if (currentItemsEl) {
        bindItemsContainer(null);
      }

      if (isChatUnavailableDom(doc)) {
        sendUnavailable('live-chat-disabled');
      }
    }

    function handleWindowMessage(event) {
      if (destroyed || !event) {
        return;
      }
      if (!win || event.source !== win.parent) {
        return;
      }
      if (!Message.isAllowedOrigin(event.origin, allowedOrigin)) {
        return;
      }
      const validated = Message.validateProtocolMessage(event.data);
      if (!validated || validated.type !== Message.MESSAGE_TYPES.HOST_HANDSHAKE) {
        return;
      }
      sessionToken = validated.sessionToken;
      stopHandshakeTimer();
      if (lastUnavailableSent) {
        lastUnavailableSent = false;
        checkStructure();
      }
    }

    function handlePageHide() {
      if (destroyed) {
        return;
      }
      const msg = Message.buildProtocolMessage(Message.MESSAGE_TYPES.CHAT_DISCONNECT, {
        sessionToken,
        reason: 'frame-unload',
      });
      postToParent(msg);
      destroy();
    }

    function start() {
      if (destroyed || !win || !doc) {
        return false;
      }
      if (!canPostToParent()) {
        return false;
      }

      if (typeof win.addEventListener === 'function') {
        win.addEventListener('message', handleWindowMessage);
        win.addEventListener('pagehide', handlePageHide);
      }

      startHandshake();
      checkStructure();

      if (MutationObserverCtor && (doc.body || doc.documentElement)) {
        rootObserver = new MutationObserverCtor(() => {
          checkStructure();
        });
        rootObserver.observe(doc.body || doc.documentElement, {
          childList: true,
          subtree: true,
        });
      }

      return true;
    }

    function destroy() {
      if (destroyed) {
        return;
      }
      destroyed = true;
      stopHandshakeTimer();
      if (itemsObserver) {
        itemsObserver.disconnect();
        itemsObserver = null;
      }
      if (rootObserver) {
        rootObserver.disconnect();
        rootObserver = null;
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('message', handleWindowMessage);
        win.removeEventListener('pagehide', handlePageHide);
      }
      currentItemsEl = null;
      sessionToken = null;
      deduper.clear();
    }

    function getState() {
      return {
        destroyed,
        chatMode,
        hasSessionToken: Boolean(sessionToken),
        hasItemsContainer: Boolean(currentItemsEl),
        dedupSize: deduper.size(),
      };
    }

    return {
      start,
      destroy,
      checkStructure,
      handleItemsMutations,
      handleWindowMessage,
      getState,
    };
  }

  function autoBoot() {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    if (window.parent === window) {
      return;
    }
    if (window.__ytDanmakuChatObserverStarted) {
      return;
    }
    const pathname = window.location && window.location.pathname ? window.location.pathname : '';
    const isYouTubeChatPath = pathname.startsWith('/live_chat') || pathname.startsWith('/live_chat_replay');
    const isFixtureMode = Boolean(
      document.documentElement && document.documentElement.dataset && document.documentElement.dataset.ytDanmakuFixtureChat === 'true'
    );
    if (!isYouTubeChatPath && !isFixtureMode) {
      return;
    }

    window.__ytDanmakuChatObserverStarted = true;
    const observer = createChatObserver({
      window,
      document,
      allowedOrigin: isFixtureMode ? window.location.origin : undefined,
      initialGraceMs: isFixtureMode ? 150 : DEFAULT_INITIAL_GRACE_MS,
    });
    observer.start();
    globalScope.YTDanmaku = globalScope.YTDanmaku || {};
    globalScope.YTDanmaku._activeChatObserver = observer;
  }

  const api = {
    DEFAULT_INITIAL_GRACE_MS,
    detectChatMode,
    findItemsContainer,
    isChatUnavailableDom,
    createChatObserver,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  globalScope.YTDanmaku = globalScope.YTDanmaku || {};
  globalScope.YTDanmaku.ChatObserver = api;

  if (typeof module === 'undefined' || !module.exports) {
    autoBoot();
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
