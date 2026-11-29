(function (globalScope) {
  'use strict';

  const CHANNEL = 'yt-danmaku-v1';
  const MAX_TEXT_CODEPOINTS = 160;
  const MAX_ID_LENGTH = 128;
  const MAX_TOKEN_LENGTH = 96;
  const DEFAULT_DEDUP_CAPACITY = 2000;
  const MAX_DOM_WALK_DEPTH = 8;

  const MESSAGE_TYPES = Object.freeze({
    HOST_HANDSHAKE: 'host-handshake',
    CHAT_READY: 'chat-ready',
    CHAT_MESSAGE: 'chat-message',
    CHAT_UNAVAILABLE: 'chat-unavailable',
    CHAT_DISCONNECT: 'chat-disconnect',
  });

  const VALID_CHAT_MODES = Object.freeze(['live', 'replay']);
  const VALID_MESSAGE_KINDS = Object.freeze(['text', 'paid', 'membership']);
  const IGNORED_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEMPLATE',
    'IFRAME',
    'OBJECT',
    'EMBED',
    'SVG',
  ]);

  const ALLOWED_YOUTUBE_ORIGINS = new Set([
    'https://www.youtube.com',
    'https://youtube.com',
  ]);

  // Strips ASCII control characters including NUL, bidi overrides, and collapses whitespace.
  const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
  const WHITESPACE_RE = /\s+/g;

  function normalizeText(raw, maxCodePoints) {
    if (typeof raw !== 'string') {
      return '';
    }
    const limit = typeof maxCodePoints === 'number' && maxCodePoints > 0
      ? Math.floor(maxCodePoints)
      : MAX_TEXT_CODEPOINTS;

    const cleaned = raw
      .replace(CONTROL_CHARS_RE, ' ')
      .replace(WHITESPACE_RE, ' ')
      .trim();

    if (!cleaned) {
      return '';
    }

    // Slice by Unicode code points so surrogate-pair emoji are never split.
    const codePoints = Array.from(cleaned);
    if (codePoints.length > limit) {
      return codePoints.slice(0, limit).join('').trim();
    }
    return cleaned;
  }

  function sanitizeId(rawId) {
    if (typeof rawId !== 'string') {
      return null;
    }
    const trimmed = rawId.replace(CONTROL_CHARS_RE, '').trim();
    if (!trimmed) {
      return null;
    }
    return trimmed.slice(0, MAX_ID_LENGTH);
  }

  function sanitizeToken(rawToken) {
    if (typeof rawToken !== 'string') {
      return null;
    }
    const trimmed = rawToken.trim();
    if (!trimmed || trimmed.length > MAX_TOKEN_LENGTH || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
      return null;
    }
    return trimmed;
  }

  function extractTextFromMessageNode(rootNode, depth) {
    if (!rootNode) {
      return '';
    }
    const currentDepth = typeof depth === 'number' ? depth : 0;
    if (currentDepth > MAX_DOM_WALK_DEPTH) {
      return '';
    }

    // Node.TEXT_NODE === 3, Node.ELEMENT_NODE === 1
    if (rootNode.nodeType === 3) {
      return typeof rootNode.nodeValue === 'string' ? rootNode.nodeValue : '';
    }

    if (rootNode.nodeType !== 1) {
      return '';
    }

    const tagName = typeof rootNode.tagName === 'string' ? rootNode.tagName.toUpperCase() : '';
    if (IGNORED_TAGS.has(tagName)) {
      return '';
    }

    if (tagName === 'BR') {
      return ' ';
    }

    if (tagName === 'IMG') {
      const alt = typeof rootNode.getAttribute === 'function'
        ? (rootNode.getAttribute('alt') || rootNode.getAttribute('shared-tooltip-text') || rootNode.getAttribute('aria-label') || '')
        : (rootNode.alt || '');
      return typeof alt === 'string' ? alt : '';
    }

    const children = rootNode.childNodes;
    if (!children || typeof children.length !== 'number') {
      return typeof rootNode.textContent === 'string' ? rootNode.textContent : '';
    }

    const parts = [];
    for (let i = 0; i < children.length; i += 1) {
      const piece = extractTextFromMessageNode(children[i], currentDepth + 1);
      if (piece) {
        parts.push(piece);
      }
    }
    return parts.join('');
  }

  function extractChatMessageFromRenderer(rendererEl, options) {
    if (!rendererEl || rendererEl.nodeType !== 1) {
      return null;
    }
    const opts = options && typeof options === 'object' ? options : {};
    const tagName = typeof rendererEl.tagName === 'string' ? rendererEl.tagName.toUpperCase() : '';

    let messageKind = 'text';
    if (tagName === 'YT-LIVE-CHAT-PAID-MESSAGE-RENDERER') {
      messageKind = 'paid';
    } else if (tagName === 'YT-LIVE-CHAT-MEMBERSHIP-ITEM-RENDERER') {
      messageKind = 'membership';
    } else if (tagName !== 'YT-LIVE-CHAT-TEXT-MESSAGE-RENDERER') {
      return null;
    }

    const messageNode = typeof rendererEl.querySelector === 'function'
      ? rendererEl.querySelector('#message')
      : null;

    if (!messageNode) {
      return null;
    }

    const rawText = extractTextFromMessageNode(messageNode, 0);
    const text = normalizeText(rawText, opts.maxCodePoints);
    if (!text) {
      return null;
    }

    const rawId = (typeof rendererEl.getAttribute === 'function' && rendererEl.getAttribute('id'))
      || rendererEl.id
      || null;
    const id = sanitizeId(rawId);

    const chatMode = VALID_CHAT_MODES.includes(opts.chatMode) ? opts.chatMode : 'live';
    return {
      id,
      text,
      chatMode,
      messageKind,
    };
  }

  function createIdDeduper(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const capacity = typeof opts.capacity === 'number' && opts.capacity > 0
      ? Math.floor(opts.capacity)
      : DEFAULT_DEDUP_CAPACITY;

    const seenSet = new Set();
    const orderQueue = [];
    let headIndex = 0;

    function compactIfNeeded() {
      if (headIndex > 256 && headIndex * 2 >= orderQueue.length) {
        orderQueue.splice(0, headIndex);
        headIndex = 0;
      }
    }

    function add(id) {
      const cleanId = sanitizeId(id);
      if (!cleanId) {
        return false;
      }
      if (seenSet.has(cleanId)) {
        return false;
      }
      seenSet.add(cleanId);
      orderQueue.push(cleanId);

      while (seenSet.size > capacity && headIndex < orderQueue.length) {
        const oldest = orderQueue[headIndex];
        headIndex += 1;
        seenSet.delete(oldest);
      }
      compactIfNeeded();
      return true;
    }

    function has(id) {
      const cleanId = sanitizeId(id);
      return cleanId ? seenSet.has(cleanId) : false;
    }

    function clear() {
      seenSet.clear();
      orderQueue.length = 0;
      headIndex = 0;
    }

    function size() {
      return seenSet.size;
    }

    return { add, has, clear, size };
  }

  function isAllowedOrigin(origin, expectedOrigin) {
    if (typeof origin !== 'string' || !origin || origin === 'null') {
      return false;
    }
    if (typeof expectedOrigin === 'string' && expectedOrigin && expectedOrigin !== 'null') {
      return origin === expectedOrigin;
    }
    return ALLOWED_YOUTUBE_ORIGINS.has(origin);
  }

  function createSessionToken() {
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      let hex = '';
      for (let i = 0; i < bytes.length; i += 1) {
        hex += bytes[i].toString(16).padStart(2, '0');
      }
      return hex;
    }
    return (
      Math.random().toString(36).slice(2) +
      Math.random().toString(36).slice(2) +
      Date.now().toString(36)
    ).replace(/[^A-Za-z0-9_-]/g, '');
  }

  function buildProtocolMessage(type, payload) {
    const base = { channel: CHANNEL, type };
    if (type === MESSAGE_TYPES.HOST_HANDSHAKE) {
      const sessionToken = sanitizeToken(payload && payload.sessionToken);
      if (!sessionToken) {
        return null;
      }
      return { ...base, sessionToken };
    }

    if (type === MESSAGE_TYPES.CHAT_READY) {
      const chatMode = VALID_CHAT_MODES.includes(payload && payload.chatMode) ? payload.chatMode : 'live';
      return { ...base, chatMode };
    }

    if (type === MESSAGE_TYPES.CHAT_MESSAGE) {
      const text = normalizeText(payload && payload.text);
      const sessionToken = sanitizeToken(payload && payload.sessionToken);
      if (!text || !sessionToken) {
        return null;
      }
      const id = sanitizeId(payload && payload.id);
      const chatMode = VALID_CHAT_MODES.includes(payload && payload.chatMode) ? payload.chatMode : 'live';
      const messageKind = VALID_MESSAGE_KINDS.includes(payload && payload.messageKind)
        ? payload.messageKind
        : 'text';
      return {
        ...base,
        sessionToken,
        text,
        id,
        chatMode,
        messageKind,
      };
    }

    if (type === MESSAGE_TYPES.CHAT_UNAVAILABLE || type === MESSAGE_TYPES.CHAT_DISCONNECT) {
      const sessionToken = sanitizeToken(payload && payload.sessionToken);
      const reason = normalizeText(payload && payload.reason, 80) || 'unavailable';
      return { ...base, sessionToken, reason };
    }

    return null;
  }

  function validateProtocolMessage(raw, options) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    if (raw.channel !== CHANNEL) {
      return null;
    }
    const opts = options && typeof options === 'object' ? options : {};
    const expectedToken = opts.expectedSessionToken ? sanitizeToken(opts.expectedSessionToken) : null;

    switch (raw.type) {
      case MESSAGE_TYPES.HOST_HANDSHAKE: {
        const sessionToken = sanitizeToken(raw.sessionToken);
        if (!sessionToken) {
          return null;
        }
        return { channel: CHANNEL, type: MESSAGE_TYPES.HOST_HANDSHAKE, sessionToken };
      }
      case MESSAGE_TYPES.CHAT_READY: {
        const chatMode = VALID_CHAT_MODES.includes(raw.chatMode) ? raw.chatMode : 'live';
        return { channel: CHANNEL, type: MESSAGE_TYPES.CHAT_READY, chatMode };
      }
      case MESSAGE_TYPES.CHAT_MESSAGE: {
        const sessionToken = sanitizeToken(raw.sessionToken);
        if (!sessionToken) {
          return null;
        }
        if (expectedToken && sessionToken !== expectedToken) {
          return null;
        }
        const text = normalizeText(raw.text);
        if (!text) {
          return null;
        }
        const id = sanitizeId(raw.id);
        const chatMode = VALID_CHAT_MODES.includes(raw.chatMode) ? raw.chatMode : 'live';
        const messageKind = VALID_MESSAGE_KINDS.includes(raw.messageKind)
          ? raw.messageKind
          : 'text';
        return {
          channel: CHANNEL,
          type: MESSAGE_TYPES.CHAT_MESSAGE,
          sessionToken,
          text,
          id,
          chatMode,
          messageKind,
        };
      }
      case MESSAGE_TYPES.CHAT_UNAVAILABLE:
      case MESSAGE_TYPES.CHAT_DISCONNECT: {
        const sessionToken = sanitizeToken(raw.sessionToken);
        if (expectedToken && sessionToken && sessionToken !== expectedToken) {
          return null;
        }
        const reason = normalizeText(raw.reason, 80) || 'unavailable';
        return {
          channel: CHANNEL,
          type: raw.type,
          sessionToken,
          reason,
        };
      }
      default:
        return null;
    }
  }

  const api = {
    CHANNEL,
    MAX_TEXT_CODEPOINTS,
    MAX_ID_LENGTH,
    DEFAULT_DEDUP_CAPACITY,
    MESSAGE_TYPES,
    ALLOWED_YOUTUBE_ORIGINS,
    normalizeText,
    sanitizeId,
    sanitizeToken,
    extractTextFromMessageNode,
    extractChatMessageFromRenderer,
    createIdDeduper,
    isAllowedOrigin,
    createSessionToken,
    buildProtocolMessage,
    validateProtocolMessage,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  globalScope.YTDanmaku = globalScope.YTDanmaku || {};
  globalScope.YTDanmaku.Message = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
