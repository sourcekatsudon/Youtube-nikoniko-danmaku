'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Settings = require('../extension/src/shared/settings.js');
const Message = require('../extension/src/shared/message.js');
const Engine = require('../extension/src/shared/danmaku-engine.js');
const Navigation = require('../extension/src/shared/navigation.js');
const ChatObserver = require('../extension/src/content/chat-observer.js');
const Overlay = require('../extension/src/content/overlay-renderer.js');
const Popup = require('../extension/src/popup/popup.js');

const ROOT_DIR = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT_DIR, 'extension');

// ---------- Lightweight DOM & Chrome Storage Test Harness ----------

function createMockStorage(initial) {
  const data = { ...(initial || {}) };
  const listeners = new Set();

  return {
    local: {
      get(keys, cb) {
        const result = {};
        for (const key of keys) {
          if (Object.prototype.hasOwnProperty.call(data, key)) {
            result[key] = data[key];
          }
        }
        cb(result);
      },
      set(items, cb) {
        const changes = {};
        for (const [k, v] of Object.entries(items)) {
          changes[k] = { oldValue: data[k], newValue: v };
          data[k] = v;
        }
        for (const fn of listeners) {
          fn(changes, 'local');
        }
        if (cb) cb();
      },
    },
    onChanged: {
      addListener(fn) {
        listeners.add(fn);
      },
      removeListener(fn) {
        listeners.delete(fn);
      },
    },
    _data: data,
    _listeners: listeners,
  };
}

class FakeClassList {
  constructor(owner) {
    this._owner = owner;
    this._set = new Set();
  }
  add(...names) {
    for (const n of names) {
      if (n) this._set.add(n);
    }
    this._sync();
  }
  remove(...names) {
    for (const n of names) {
      this._set.delete(n);
    }
    this._sync();
  }
  contains(name) {
    return this._set.has(name);
  }
  _setFromString(str) {
    this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
  }
  _sync() {
    this._owner._className = Array.from(this._set).join(' ');
  }
}

class FakeNode {
  constructor(nodeType, tagName, nodeValue) {
    this.nodeType = nodeType;
    this.tagName = tagName ? tagName.toUpperCase() : undefined;
    this.nodeValue = nodeValue;
    this.parentNode = null;
    this.childNodes = [];
    this.attributes = new Map();
    this._className = '';
    this.classList = new FakeClassList(this);
    this.style = {
      _props: new Map(),
      setProperty(k, v) {
        this._props.set(k, v);
      },
      getPropertyValue(k) {
        return this._props.get(k) || '';
      },
    };
    this._listeners = new Map();
    this.hidden = false;
    this.paused = false;
    this._rect = { width: 1280, height: 720 };
    this._textContent = '';
  }

  get id() {
    return this.attributes.get('id') || '';
  }
  set id(val) {
    this.attributes.set('id', String(val));
  }

  get className() {
    return this._className;
  }
  set className(val) {
    this._className = String(val || '');
    this.classList._setFromString(this._className);
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get textContent() {
    if (this.nodeType === 3) {
      return this.nodeValue || '';
    }
    if (this.childNodes.length === 0) {
      return this._textContent;
    }
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(val) {
    this.childNodes = [];
    this._textContent = String(val);
  }

  setAttribute(name, val) {
    this.attributes.set(name, String(val));
    if (name === 'class') {
      this.className = String(val);
    }
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  hasAttribute(name) {
    return this.attributes.has(name);
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }

  appendChild(child) {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) {
      this._listeners.set(type, new Set());
    }
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    if (this._listeners.has(type)) {
      this._listeners.get(type).delete(fn);
    }
  }

  dispatchEvent(type, eventObj) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const fn of Array.from(set)) {
      fn(eventObj || { type, target: this });
    }
  }

  getBoundingClientRect() {
    return { ...this._rect };
  }

  matchesSingleSelector(sel) {
    const trimmed = sel.trim();
    if (!trimmed) return false;
    if (trimmed.includes(' ')) {
      const parts = trimmed.split(/\s+/);
      const last = parts[parts.length - 1];
      if (!this.matchesSingleSelector(last)) return false;
      let ancestor = this.parentNode;
      for (let i = parts.length - 2; i >= 0; i -= 1) {
        let matched = false;
        while (ancestor) {
          if (ancestor.matchesSingleSelector(parts[i])) {
            matched = true;
            ancestor = ancestor.parentNode;
            break;
          }
          ancestor = ancestor.parentNode;
        }
        if (!matched) return false;
      }
      return true;
    }

    // Handle tag#id.class[attr]
    let rest = trimmed;
    const attrMatch = rest.match(/\[([^\]]+)\]/);
    if (attrMatch) {
      const attrName = attrMatch[1];
      if (!this.hasAttribute(attrName)) return false;
      rest = rest.replace(attrMatch[0], '');
    }

    const parts = rest.split(/(?=[#.])/);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith('#')) {
        if (this.id !== part.slice(1)) return false;
      } else if (part.startsWith('.')) {
        if (!this.classList.contains(part.slice(1))) return false;
      } else {
        if (this.tagName !== part.toUpperCase()) return false;
      }
    }
    return true;
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.nodeType === 1 && cur.matchesSingleSelector(selector)) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selectorList) {
    const selectors = selectorList.split(',').map((s) => s.trim()).filter(Boolean);
    const matches = [];
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (selectors.some((sel) => child.matchesSingleSelector(sel))) {
            matches.push(child);
          }
          visit(child);
        }
      }
    };
    visit(this);
    return matches;
  }

  querySelector(selectorList) {
    const all = this.querySelectorAll(selectorList);
    return all.length > 0 ? all[0] : null;
  }
}

function createFakeDocument() {
  const root = new FakeNode(1, 'HTML');
  const body = new FakeNode(1, 'BODY');
  root.appendChild(body);
  const listeners = new Map();

  return {
    documentElement: root,
    body,
    hidden: false,
    createElement(tag) {
      return new FakeNode(1, tag);
    },
    createTextNode(text) {
      return new FakeNode(3, null, String(text));
    },
    querySelector(sel) {
      return root.querySelector(sel);
    },
    querySelectorAll(sel) {
      return root.querySelectorAll(sel);
    },
    getElementById(id) {
      return root.querySelector('#' + id);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    },
    dispatchEvent(type, eventObj) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of Array.from(set)) {
        fn(eventObj || { type });
      }
    },
  };
}

function createFakeWindow(href, doc) {
  const url = new URL(href);
  const listeners = new Map();
  const win = {
    location: {
      href: url.href,
      origin: url.origin,
      pathname: url.pathname,
    },
    document: doc,
    parent: null,
    top: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    },
    dispatchEvent(type, eventObj) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of Array.from(set)) {
        fn(eventObj || { type });
      }
    },
    postMessage(data, targetOrigin) {
      win._lastPost = { data, targetOrigin };
      if (typeof win._onPostMessage === 'function') {
        win._onPostMessage(data, targetOrigin);
      }
    },
    _listeners: listeners,
  };
  win.parent = win;
  win.top = win;
  return win;
}

class FakeMutationObserver {
  constructor(cb) {
    this.cb = cb;
    this.target = null;
    this.disconnected = false;
    FakeMutationObserver.instances.push(this);
  }
  observe(target) {
    this.target = target;
    this.disconnected = false;
  }
  disconnect() {
    this.disconnected = true;
    this.target = null;
  }
  trigger(records) {
    if (!this.disconnected) {
      this.cb(records);
    }
  }
}
FakeMutationObserver.instances = [];

class FakeResizeObserver {
  constructor(cb) {
    this.cb = cb;
    this.target = null;
    this.disconnected = false;
    FakeResizeObserver.instances.push(this);
  }
  observe(target) {
    this.target = target;
  }
  disconnect() {
    this.disconnected = true;
    this.target = null;
  }
  trigger() {
    if (!this.disconnected) {
      this.cb([]);
    }
  }
}
FakeResizeObserver.instances = [];

function buildRendererElement(doc, { tag = 'yt-live-chat-text-message-renderer', id = '', text = '', emojis = [], extraChild = null }) {
  const renderer = doc.createElement(tag);
  if (id) renderer.id = id;
  const msg = doc.createElement('span');
  msg.id = 'message';
  if (text) {
    msg.appendChild(doc.createTextNode(text));
  }
  for (const alt of emojis) {
    const img = doc.createElement('img');
    img.className = 'emoji';
    img.setAttribute('alt', alt);
    msg.appendChild(img);
  }
  if (extraChild) {
    msg.appendChild(extraChild);
  }
  renderer.appendChild(msg);
  return renderer;
}

// ---------- 1. Settings Tests ----------

test('Settings: defaults, clamping, sanitization, and color safety', () => {
  const defaults = Settings.sanitizeSettings(undefined);
  assert.deepEqual(defaults, {
    enabled: true,
    fontSize: 26,
    speed: 1.0,
    opacity: 0.9,
    maxComments: 60,
    color: '#FFFFFF',
  });

  const clamped = Settings.sanitizeSettings({
    enabled: false,
    fontSize: 999,
    speed: 0.01,
    opacity: 5,
    maxComments: -10,
    color: '#80deea',
  });
  assert.deepEqual(clamped, {
    enabled: false,
    fontSize: 48,
    speed: 0.5,
    opacity: 1.0,
    maxComments: 5,
    color: '#80DEEA',
  });

  const invalid = Settings.sanitizeSettings({
    enabled: 'yes',
    fontSize: 'NaN',
    speed: Infinity,
    opacity: null,
    maxComments: 'invalid',
    color: 'red; background:url(javascript:alert(1))',
  });
  assert.deepEqual(invalid, defaults);
});

test('Settings: chrome.storage persistence and live subscription', async () => {
  const storage = createMockStorage();
  const initial = await Settings.loadSettings(storage);
  assert.equal(initial.fontSize, 26);

  const observed = [];
  const unsubscribe = Settings.subscribeSettings((next) => observed.push(next), storage);

  await Settings.saveSettings({
    enabled: true,
    fontSize: 34,
    speed: 1.4,
    opacity: 0.75,
    maxComments: 45,
    color: '#fff176',
  }, storage);

  const reloaded = await Settings.loadSettings(storage);
  assert.deepEqual(reloaded, {
    enabled: true,
    fontSize: 34,
    speed: 1.4,
    opacity: 0.75,
    maxComments: 45,
    color: '#FFF176',
  });
  assert.equal(observed.length, 1);
  assert.equal(observed[0].color, '#FFF176');

  unsubscribe();
  await Settings.saveSettings({ ...reloaded, enabled: false }, storage);
  assert.equal(observed.length, 1);
});

// ---------- 2. Message Normalization, Emoji, XSS, Deduplication, Protocol Tests ----------

test('Message: normalizeText strips control/bidi chars and preserves surrogate-pair emoji', () => {
  assert.equal(Message.normalizeText('  こんにちは\n\t世界\u0000\u202E  '), 'こんにちは 世界');
  assert.equal(Message.normalizeText('   \n\t  '), '');

  const emojis = '😂'.repeat(20);
  const truncated = Message.normalizeText(emojis, 5);
  assert.equal(Array.from(truncated).length, 5);
  assert.equal(truncated, '😂😂😂😂😂');
});

test('Message: extracts text, emoji img alt, paid/membership renderers, and ignores script/style tags', () => {
  const doc = createFakeDocument();
  const scriptEl = doc.createElement('script');
  scriptEl.textContent = 'alert(1)';
  const renderer = buildRendererElement(doc, {
    id: 'msg-emoji-1',
    text: 'すごい ',
    emojis: ['🎉', ':_yt_star:'],
    extraChild: scriptEl,
  });

  const extracted = Message.extractChatMessageFromRenderer(renderer, { chatMode: 'live' });
  assert.deepEqual(extracted, {
    id: 'msg-emoji-1',
    text: 'すごい 🎉:_yt_star:',
    chatMode: 'live',
    messageKind: 'text',
  });

  const paid = buildRendererElement(doc, {
    tag: 'yt-live-chat-paid-message-renderer',
    id: 'paid-1',
    text: 'ナイススパチャ！',
  });
  const extractedPaid = Message.extractChatMessageFromRenderer(paid, { chatMode: 'replay' });
  assert.equal(extractedPaid.messageKind, 'paid');
  assert.equal(extractedPaid.chatMode, 'replay');
  assert.equal(extractedPaid.text, 'ナイススパチャ！');

  const unrelated = doc.createElement('ytd-comment-thread-renderer');
  assert.equal(Message.extractChatMessageFromRenderer(unrelated), null);
});

test('Message: deduper deduplicates IDs within bounded capacity while allowing repeated text', () => {
  const deduper = Message.createIdDeduper({ capacity: 3 });
  assert.equal(deduper.add('id-1'), true);
  assert.equal(deduper.add('id-1'), false);
  assert.equal(deduper.add('id-2'), true);
  assert.equal(deduper.add('id-3'), true);
  assert.equal(deduper.size(), 3);

  // Adding 4th evicts id-1
  assert.equal(deduper.add('id-4'), true);
  assert.equal(deduper.size(), 3);
  assert.equal(deduper.has('id-1'), false);
  assert.equal(deduper.has('id-4'), true);
});

test('Message: origin & protocol validation rejects spoofed/malformed messages', () => {
  assert.equal(Message.isAllowedOrigin('https://www.youtube.com'), true);
  assert.equal(Message.isAllowedOrigin('https://youtube.com'), true);
  assert.equal(Message.isAllowedOrigin('https://evil.example'), false);
  assert.equal(Message.isAllowedOrigin('http://www.youtube.com'), false);
  assert.equal(Message.isAllowedOrigin('null'), false);
  assert.equal(Message.isAllowedOrigin('*'), false);

  const token = Message.createSessionToken();
  const valid = Message.buildProtocolMessage(Message.MESSAGE_TYPES.CHAT_MESSAGE, {
    sessionToken: token,
    text: '<script>alert(1)</script>',
    id: 'xss-1',
    chatMode: 'live',
  });
  assert.ok(valid);

  const parsed = Message.validateProtocolMessage(valid, { expectedSessionToken: token });
  assert.equal(parsed.text, '<script>alert(1)</script>');

  assert.equal(Message.validateProtocolMessage(valid, { expectedSessionToken: 'wrong-token' }), null);
  assert.equal(Message.validateProtocolMessage({ channel: 'other', type: 'chat-message' }), null);
  assert.equal(Message.validateProtocolMessage({ channel: Message.CHANNEL, type: 'chat-message', sessionToken: token, text: '   ' }), null);
});

// ---------- 3. Danmaku Engine Tests ----------

test('Engine: collision-free lane allocation, bottom controls reserve, and catch-up prevention', () => {
  const engine = Engine.createDanmakuEngine({
    width: 1000,
    height: 400,
    bottomReserve: 80,
    settings: { fontSize: 24, speed: 1.0, maxComments: 20, enabled: true, opacity: 0.9, color: '#FFFFFF' },
  });

  // Lane count must stay above bottomReserve (400 - 12 - 80 = 308px usable)
  const laneCount = engine.getLaneCount();
  assert.ok(laneCount >= 5 && laneCount <= 12);

  // Two messages at t=1000 must go to distinct lanes (0 and 1)
  engine.enqueue({ id: 'a', text: 'コメントA', width: 200 }, 1000);
  engine.enqueue({ id: 'b', text: 'コメントB', width: 200 }, 1000);
  const res1 = engine.tick(1000);
  assert.equal(res1.spawned.length, 2);
  assert.equal(res1.spawned[0].lane, 0);
  assert.equal(res1.spawned[1].lane, 1);

  // Every comment top + lineHeight stays strictly above bottom controls bar
  for (const item of res1.spawned) {
    assert.ok(item.top + 24 <= 400 - 80);
  }

  // Catch-up check: a much wider (faster) comment shortly after a short comment on lane 0 must NOT enter lane 0
  engine.clear();
  engine.enqueue({ id: 'short', text: '草', width: 40 }, 2000);
  const s1 = engine.tick(2000);
  assert.equal(s1.spawned[0].lane, 0);

  // At t=3500, short comment has entered screen, but a 600px comment would catch up before short exits!
  engine.enqueue({ id: 'long', text: 'とても長いコメントですとても長いコメントです', width: 600 }, 3500);
  const s2 = engine.tick(3500);
  assert.equal(s2.spawned[0].lane, 1);
});

test('Engine: bounded queue, maxComments concurrency cap, stale expiration, pause/resume, resize', () => {
  const engine = Engine.createDanmakuEngine({
    width: 1280,
    height: 720,
    maxQueueSize: 10,
    maxQueueAgeMs: 2000,
    settings: { fontSize: 26, speed: 1.0, maxComments: 4, enabled: true, opacity: 0.9, color: '#FFFFFF' },
  });

  // Enqueue 25 comments in a burst -> queue caps at 10 (15 oldest dropped)
  for (let i = 1; i <= 25; i += 1) {
    engine.enqueue({ id: 'b-' + i, text: 'バースト ' + i, width: 140 }, 1000);
  }
  assert.equal(engine.getStats().queueLength, 10);
  assert.equal(engine.getStats().droppedCount, 15);

  // Tick spawns at most maxComments (4)
  const spawned = engine.tick(1000);
  assert.equal(spawned.spawned.length, 4);
  assert.equal(engine.getStats().activeCount, 4);
  assert.equal(engine.getStats().queueLength, 6);

  // Pause freezes clock; advancing wall time during pause must not expire items
  engine.pause(1500);
  const duringPause = engine.tick(15000);
  assert.equal(duringPause.spawned.length, 0);
  assert.equal(duringPause.expiredIds.length, 0);
  assert.equal(engine.getStats().activeCount, 4);

  // Resume shifts effective clock cleanly
  engine.resume(15000);
  assert.equal(engine.getStats().paused, false);

  // Resize to fullscreen increases lane count
  const lanesBefore = engine.getLaneCount();
  engine.setViewport(1920, 1080, 80);
  assert.ok(engine.getLaneCount() > lanesBefore);

  // Disabling clears active and pending items
  engine.setSettings({ enabled: false });
  assert.equal(engine.getStats().activeCount, 0);
  assert.equal(engine.getStats().queueLength, 0);
  assert.equal(engine.enqueue({ id: 'x', text: '無視される' }, 16000).accepted, false);
});

// ---------- 4. Navigation Tests ----------

test('Navigation: parses YouTube watch, live, live_chat, live_chat_replay and tracks SPA transitions', () => {
  assert.deepEqual(Navigation.parseYouTubeUrl('https://www.youtube.com/watch?v=abc123XYZ'), {
    isWatchPage: true,
    isChatFrame: false,
    chatMode: null,
    videoId: 'abc123XYZ',
    pathname: '/watch',
  });
  assert.equal(Navigation.parseYouTubeUrl('https://www.youtube.com/live/LiveId999').isWatchPage, true);
  assert.equal(Navigation.parseYouTubeUrl('https://www.youtube.com/live/LiveId999').videoId, 'LiveId999');
  assert.equal(Navigation.parseYouTubeUrl('https://www.youtube.com/live_chat?v=abc').chatMode, 'live');
  assert.equal(Navigation.parseYouTubeUrl('https://www.youtube.com/live_chat_replay?continuation=xyz').chatMode, 'replay');
  assert.equal(Navigation.parseYouTubeUrl('https://www.youtube.com/').isWatchPage, false);

  const tracker = Navigation.createNavigationTracker('https://www.youtube.com/');
  assert.equal(tracker.update('https://www.youtube.com/watch?v=vid1').changed, true);
  assert.equal(tracker.update('https://www.youtube.com/watch?v=vid1').changed, false);
  assert.equal(tracker.update('https://www.youtube.com/watch?v=vid2').changed, true);
  assert.equal(tracker.getCurrent().videoId, 'vid2');
});

// ---------- 5. End-to-End Iframe + Top Frame Integration Tests ----------

function createIntegratedHarness(options) {
  const opts = options || {};
  FakeMutationObserver.instances = [];
  FakeResizeObserver.instances = [];

  let now = 10000;
  const nowFn = () => now;
  const advance = (ms) => {
    now += ms;
  };

  const storage = createMockStorage();

  // Top frame DOM
  const topDoc = createFakeDocument();
  const player = topDoc.createElement('div');
  player.id = 'movie_player';
  player.className = 'html5-video-player';
  player._rect = { width: 1280, height: 720 };

  const video = topDoc.createElement('video');
  video.className = 'html5-main-video';
  player.appendChild(video);

  const controls = topDoc.createElement('div');
  controls.className = 'ytp-chrome-bottom';
  controls._rect = { width: 1280, height: 52 };
  player.appendChild(controls);

  topDoc.body.appendChild(player);

  const chatHost = topDoc.createElement('ytd-live-chat-frame');
  topDoc.body.appendChild(chatHost);

  const topWin = createFakeWindow(opts.topHref || 'https://www.youtube.com/watch?v=liveStream1', topDoc);

  // Helper to mount a simulated same-origin live chat iframe
  function mountChatIframe(iframeHref, initialHistory) {
    while (chatHost.childNodes.length > 0) {
      chatHost.removeChild(chatHost.childNodes[0]);
    }
    const chatDoc = createFakeDocument();
    const listRenderer = chatDoc.createElement('yt-live-chat-item-list-renderer');
    const items = chatDoc.createElement('div');
    items.id = 'items';

    for (const hist of initialHistory || []) {
      items.appendChild(buildRendererElement(chatDoc, hist));
    }
    listRenderer.appendChild(items);
    chatDoc.body.appendChild(listRenderer);

    const chatWin = createFakeWindow(iframeHref || 'https://www.youtube.com/live_chat?v=liveStream1', chatDoc);
    chatWin.parent = topWin;
    chatWin.top = topWin;

    const iframeEl = topDoc.createElement('iframe');
    iframeEl.id = 'chatframe';
    iframeEl.contentWindow = chatWin;
    chatHost.appendChild(iframeEl);

    // Wire bidirectional same-origin postMessage
    topWin._onPostMessage = (data, targetOrigin) => {
      if (targetOrigin === topWin.location.origin) {
        topWin.dispatchEvent('message', {
          origin: chatWin.location.origin,
          source: chatWin,
          data,
        });
      }
    };
    chatWin._onPostMessage = (data, targetOrigin) => {
      if (targetOrigin === chatWin.location.origin) {
        chatWin.dispatchEvent('message', {
          origin: topWin.location.origin,
          source: topWin,
          data,
        });
      }
    };

    const observer = ChatObserver.createChatObserver({
      window: chatWin,
      document: chatDoc,
      MutationObserver: FakeMutationObserver,
      now: nowFn,
      initialGraceMs: typeof opts.initialGraceMs === 'number' ? opts.initialGraceMs : 500,
    });

    return { iframeEl, chatDoc, chatWin, items, observer };
  }

  const initialIframe = mountChatIframe(
    opts.iframeHref || 'https://www.youtube.com/live_chat?v=liveStream1',
    opts.initialHistory || [
      { id: 'hist-1', text: '初期履歴1' },
      { id: 'hist-2', text: '初期履歴2' },
    ]
  );

  const overlay = Overlay.createOverlayController({
    window: topWin,
    document: topDoc,
    ResizeObserver: FakeResizeObserver,
    MutationObserver: FakeMutationObserver,
    storage,
    now: nowFn,
  });

  overlay.start();
  initialIframe.observer.start();

  // Helper to push a new chat message into an iframe's #items and fire MutationObserver
  function pushMessageToIframe(iframeCtx, msgOpts) {
    const el = buildRendererElement(iframeCtx.chatDoc, msgOpts);
    iframeCtx.items.appendChild(el);
    const itemsObservers = FakeMutationObserver.instances.filter(
      (obs) => obs.target === iframeCtx.items && !obs.disconnected
    );
    for (const obs of itemsObservers) {
      obs.trigger([{ addedNodes: [el] }]);
    }
    return el;
  }

  return {
    nowFn,
    advance,
    storage,
    topDoc,
    topWin,
    player,
    video,
    chatHost,
    overlay,
    iframe: initialIframe,
    mountChatIframe,
    pushMessageToIframe,
    cleanup() {
      initialIframe.observer.destroy();
      overlay.destroy();
    },
  };
}

test('E2E DOM: handshake, no initial history flood, repeated comments, dedup, emoji, and XSS safety', () => {
  const h = createIntegratedHarness();
  try {
    // 1. Handshake completed and initial history did NOT flood overlay
    assert.equal(h.overlay.getState().hasSessionToken, true);
    assert.equal(h.iframe.observer.getState().hasSessionToken, true);
    assert.equal(h.overlay.getState().chatStatus, 'live');
    assert.equal(h.overlay.getState().renderedCount, 0);

    // 2. Hydration message arriving inside initialGraceMs (500ms) is ignored (no initial flood)
    h.advance(200);
    h.pushMessageToIframe(h.iframe, { id: 'hydr-1', text: '初期ロード中の履歴' });
    assert.equal(h.overlay.getState().renderedCount, 0);

    // 3. Past grace window: new messages appear immediately
    h.advance(500);
    h.pushMessageToIframe(h.iframe, { id: 'live-1', text: '初見です！', emojis: ['🎉'] });
    assert.equal(h.overlay.getState().renderedCount, 1);

    // 4. Duplicate ID is deduplicated
    h.pushMessageToIframe(h.iframe, { id: 'live-1', text: '初見です！' });
    assert.equal(h.overlay.getState().renderedCount, 1);

    // 5. Repeated identical text with distinct IDs MUST all be rendered
    h.pushMessageToIframe(h.iframe, { id: '草-1', text: '草' });
    h.pushMessageToIframe(h.iframe, { id: '草-2', text: '草' });
    h.pushMessageToIframe(h.iframe, { id: '草-3', text: '草' });
    assert.equal(h.overlay.getState().renderedCount, 4);

    // 6. Malicious XSS text is rendered strictly as literal textContent with 0 child elements
    const xssPayload = '<img src=x onerror=alert(1)><script>alert(1)</script>';
    h.pushMessageToIframe(h.iframe, { id: 'xss-1', text: xssPayload });
    assert.equal(h.overlay.getState().renderedCount, 5);

    const renderedItems = h.topDoc.querySelectorAll('.ytd-danmaku-item');
    assert.equal(renderedItems.length, 5);
    const xssItem = renderedItems[4];
    assert.equal(xssItem.textContent, xssPayload);
    assert.equal(xssItem.childNodes.length, 0);
  } finally {
    h.cleanup();
  }
});

test('E2E DOM: strict postMessage security rejects spoofed origin, source, and session token', () => {
  const h = createIntegratedHarness();
  try {
    h.advance(700);
    const validToken = h.overlay.getState().activeSessionToken;

    // Wrong origin
    const acceptedWrongOrigin = h.overlay.handleIncomingMessage({
      origin: 'https://evil.example',
      source: h.iframe.chatWin,
      data: { channel: Message.CHANNEL, type: 'chat-message', sessionToken: validToken, text: 'evil', id: 'e1' },
    });
    assert.equal(acceptedWrongOrigin, false);

    // Wrong source (top window spoofing postMessage)
    const acceptedWrongSource = h.overlay.handleIncomingMessage({
      origin: 'https://www.youtube.com',
      source: h.topWin,
      data: { channel: Message.CHANNEL, type: 'chat-message', sessionToken: validToken, text: 'spoof', id: 'e2' },
    });
    assert.equal(acceptedWrongSource, false);

    // Wrong session token from iframe
    const acceptedWrongToken = h.overlay.handleIncomingMessage({
      origin: 'https://www.youtube.com',
      source: h.iframe.chatWin,
      data: { channel: Message.CHANNEL, type: 'chat-message', sessionToken: 'forged-token', text: 'forged', id: 'e3' },
    });
    assert.equal(acceptedWrongToken, false);

    assert.equal(h.overlay.getState().renderedCount, 0);
  } finally {
    h.cleanup();
  }
});

test('E2E DOM: burst cap, live settings update, pause/play, fullscreen resize, navigation, iframe replacement, replay & unavailable', async () => {
  const h = createIntegratedHarness();
  let secondIframe = null;
  try {
    h.advance(700);

    // Burst of 60 messages respects maxComments (60) and bounded queue
    for (let i = 1; i <= 60; i += 1) {
      h.pushMessageToIframe(h.iframe, { id: 'burst-' + i, text: '88888888 #' + i });
    }
    assert.ok(h.overlay.getState().renderedCount <= 60);
    assert.ok(h.overlay.getState().renderedCount > 0);

    // Video pause/play toggles paused class
    h.video.paused = true;
    h.video.dispatchEvent('pause');
    const overlayEl = h.topDoc.querySelector('.ytd-danmaku-overlay');
    assert.equal(overlayEl.classList.contains(Overlay.PAUSED_CLASS), true);
    h.video.paused = false;
    h.video.dispatchEvent('play');
    assert.equal(overlayEl.classList.contains(Overlay.PAUSED_CLASS), false);

    // Fullscreen resize increases lane count
    const lanesBefore = h.overlay.getState().engineStats.laneCount;
    h.player._rect = { width: 1920, height: 1080 };
    h.topDoc.dispatchEvent('fullscreenchange');
    assert.ok(h.overlay.getState().engineStats.laneCount > lanesBefore);

    // Live settings update via storage (change color & opacity, then disable)
    await Settings.saveSettings({
      enabled: true,
      fontSize: 28,
      speed: 1.2,
      opacity: 0.65,
      maxComments: 20,
      color: '#FFF176',
    }, h.storage);
    const itemsAfterColor = h.topDoc.querySelectorAll('.ytd-danmaku-item');
    assert.equal(itemsAfterColor[0].style.color, '#FFF176');
    assert.equal(itemsAfterColor[0].style.opacity, '0.65');

    await Settings.saveSettings({
      enabled: false,
      fontSize: 28,
      speed: 1.2,
      opacity: 0.65,
      maxComments: 20,
      color: '#FFF176',
    }, h.storage);
    assert.equal(h.overlay.getState().renderedCount, 0);
    assert.equal(overlayEl.classList.contains(Overlay.HIDDEN_CLASS), true);

    // Re-enable
    await Settings.saveSettings({ ...Settings.DEFAULT_SETTINGS, enabled: true }, h.storage);
    assert.equal(overlayEl.classList.contains(Overlay.HIDDEN_CLASS), false);

    // SPA navigation to new video clears comments and resets session
    h.pushMessageToIframe(h.iframe, { id: 'before-nav', text: '遷移前' });
    assert.equal(h.overlay.getState().renderedCount, 1);
    const oldToken = h.overlay.getState().activeSessionToken;

    h.topWin.location.href = 'https://www.youtube.com/watch?v=replayVideo2';
    h.overlay.handleNavigation('https://www.youtube.com/watch?v=replayVideo2');
    assert.equal(h.overlay.getState().renderedCount, 0);

    // Replace iframe with live_chat_replay iframe
    const oldIframeWin = h.iframe.chatWin;
    h.iframe.observer.destroy();
    secondIframe = h.mountChatIframe('https://www.youtube.com/live_chat_replay?v=replayVideo2', [
      { id: 'rep-hist-1', text: 'リプレイ初期履歴' },
    ]);
    h.overlay.syncChatIframe();
    secondIframe.observer.start();

    assert.notEqual(h.overlay.getState().activeSessionToken, oldToken);
    assert.equal(h.overlay.getState().chatStatus, 'replay');

    // Stale message from old iframe is rejected
    const staleAccepted = h.overlay.handleIncomingMessage({
      origin: 'https://www.youtube.com',
      source: oldIframeWin,
      data: { channel: Message.CHANNEL, type: 'chat-message', sessionToken: oldToken, text: 'stale', id: 's1' },
    });
    assert.equal(staleAccepted, false);

    // New replay message renders after grace period
    h.advance(700);
    h.pushMessageToIframe(secondIframe, { id: 'rep-1', text: 'チャットリプレイ動作中！' });
    assert.equal(h.overlay.getState().renderedCount, 1);

    // Live chat unavailable when collapsed
    h.chatHost.setAttribute('collapsed', '');
    h.overlay.syncChatIframe();
    assert.equal(h.overlay.getState().chatStatus, 'unavailable');
    assert.equal(overlayEl.getAttribute('data-chat-status'), 'unavailable');
    const statusEl = h.topDoc.querySelector('.ytd-danmaku-status');
    assert.equal(statusEl.textContent, 'ライブチャットが利用できません');
  } finally {
    if (secondIframe) secondIframe.observer.destroy();
    h.cleanup();
  }
});

// ---------- 6. Popup UI Controller Tests ----------

test('Popup: loads settings, updates Japanese labels & preview, persists changes, and resets', async () => {
  const doc = createFakeDocument();
  const ids = [
    ['input', 'enabled'],
    ['input', 'fontSize'],
    ['output', 'fontSizeValue'],
    ['input', 'speed'],
    ['output', 'speedValue'],
    ['input', 'opacity'],
    ['output', 'opacityValue'],
    ['input', 'maxComments'],
    ['output', 'maxCommentsValue'],
    ['input', 'color'],
    ['code', 'colorValue'],
    ['button', 'resetButton'],
    ['span', 'saveStatus'],
  ];
  for (const [tag, id] of ids) {
    const el = doc.createElement(tag);
    el.id = id;
    doc.body.appendChild(el);
  }
  const previewBox = doc.createElement('section');
  const previewText = doc.createElement('span');
  previewText.id = 'previewText';
  previewBox.appendChild(previewText);
  doc.body.appendChild(previewBox);

  const swatch = doc.createElement('button');
  swatch.className = 'color-swatch';
  swatch.setAttribute('data-color', '#80DEEA');
  doc.body.appendChild(swatch);

  const storage = createMockStorage();
  const popup = Popup.initPopup({ document: doc, storage });
  await popup.readyPromise;

  assert.equal(doc.getElementById('fontSizeValue').textContent, '26px');
  assert.equal(doc.getElementById('speedValue').textContent, '1.0倍');
  assert.equal(doc.getElementById('opacityValue').textContent, '90%');
  assert.equal(doc.getElementById('maxCommentsValue').textContent, '60件');
  assert.equal(doc.getElementById('colorValue').textContent, '#FFFFFF');

  // Click color preset swatch
  swatch.dispatchEvent('click');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(popup.getCurrentSettings().color, '#80DEEA');
  assert.equal(doc.getElementById('colorValue').textContent, '#80DEEA');

  // Toggle OFF
  doc.getElementById('enabled').checked = false;
  doc.getElementById('enabled').dispatchEvent('change');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(popup.getCurrentSettings().enabled, false);
  assert.equal(previewBox.classList.contains('is-disabled'), true);

  // Reset button restores defaults
  doc.getElementById('resetButton').dispatchEvent('click');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(popup.getCurrentSettings(), Settings.DEFAULT_SETTINGS);
  assert.equal(previewBox.classList.contains('is-disabled'), false);

  popup.destroy();
});

// ---------- 7. Manifest, Static Security & Fixture Checks ----------

test('Manifest & Runtime Files: MV3 scoped permissions, no unsafe sinks, no third-party network calls', () => {
  const manifestPath = path.join(EXT_DIR, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_scripts.length, 2);

  const chatScript = manifest.content_scripts.find((cs) => cs.all_frames === true);
  assert.ok(chatScript);
  assert.ok(chatScript.matches.includes('https://www.youtube.com/live_chat*'));
  assert.ok(chatScript.matches.includes('https://www.youtube.com/live_chat_replay*'));

  const jsFiles = [
    'src/shared/settings.js',
    'src/shared/message.js',
    'src/shared/danmaku-engine.js',
    'src/shared/navigation.js',
    'src/content/chat-observer.js',
    'src/content/overlay-renderer.js',
    'src/popup/popup.js',
  ];

  const forbiddenPatterns = [
    /\binnerHTML\b/,
    /\bouterHTML\b/,
    /\binsertAdjacentHTML\b/,
    /\bdocument\.write\s*\(/,
    /\beval\s*\(/,
    /\bnew\s+Function\b/,
    /\bfetch\s*\(/,
    /\bXMLHttpRequest\b/,
    /\bWebSocket\b/,
  ];

  for (const rel of jsFiles) {
    const src = fs.readFileSync(path.join(EXT_DIR, rel), 'utf8');
    for (const pattern of forbiddenPatterns) {
      assert.equal(pattern.test(src), false, `Forbidden pattern ${pattern} found in ${rel}`);
    }
  }

  // Verify local manual DOM fixture files exist
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'fixtures/local-test-fixture.html')), true);
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'fixtures/mock-chat-frame.html')), true);
});
