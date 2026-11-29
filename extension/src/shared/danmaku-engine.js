(function (globalScope) {
  'use strict';

  const DEFAULT_BASE_DURATION_MS = 6500;
  const DEFAULT_TOP_MARGIN = 12;
  const DEFAULT_BOTTOM_RESERVE = 76;
  const DEFAULT_GAP_PX = 24;
  const DEFAULT_MAX_QUEUE_SIZE = 60;
  const DEFAULT_MAX_QUEUE_AGE_MS = 4500;
  const LINE_HEIGHT_RATIO = 1.38;

  function estimateTextWidth(text, fontSize) {
    if (typeof text !== 'string' || !text) {
      return fontSize;
    }
    const chars = Array.from(text);
    let units = 0;
    for (let i = 0; i < chars.length; i += 1) {
      const code = chars[i].codePointAt(0);
      // CJK, fullwidth forms, and emoji occupy roughly 1em; ASCII occupies ~0.58em.
      if (code > 0x024F) {
        units += 1.02;
      } else {
        units += 0.58;
      }
    }
    return Math.ceil(units * fontSize + 12);
  }

  function createDanmakuEngine(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const baseDurationMs = typeof opts.baseDurationMs === 'number' && opts.baseDurationMs > 0
      ? opts.baseDurationMs
      : DEFAULT_BASE_DURATION_MS;
    const topMargin = typeof opts.topMargin === 'number' && opts.topMargin >= 0
      ? opts.topMargin
      : DEFAULT_TOP_MARGIN;
    const gapPx = typeof opts.gapPx === 'number' && opts.gapPx >= 0
      ? opts.gapPx
      : DEFAULT_GAP_PX;
    const maxQueueSize = typeof opts.maxQueueSize === 'number' && opts.maxQueueSize > 0
      ? Math.floor(opts.maxQueueSize)
      : DEFAULT_MAX_QUEUE_SIZE;
    const maxQueueAgeMs = typeof opts.maxQueueAgeMs === 'number' && opts.maxQueueAgeMs > 0
      ? opts.maxQueueAgeMs
      : DEFAULT_MAX_QUEUE_AGE_MS;

    let settings = {
      enabled: true,
      fontSize: 26,
      speed: 1.0,
      opacity: 0.9,
      maxComments: 30,
      color: '#FFFFFF',
      ...(opts.settings || {}),
    };

    let viewport = {
      width: typeof opts.width === 'number' && opts.width > 0 ? opts.width : 1280,
      height: typeof opts.height === 'number' && opts.height > 0 ? opts.height : 720,
      bottomReserve: typeof opts.bottomReserve === 'number' && opts.bottomReserve >= 0
        ? opts.bottomReserve
        : DEFAULT_BOTTOM_RESERVE,
    };

    let nextItemSeq = 1;
    let paused = false;
    let pausedAt = null;
    let totalPausedMs = 0;

    // Active comments keyed by seq id; laneTail tracks the latest comment placed on each lane.
    const activeItems = new Map();
    const laneTail = new Map();
    const queue = [];

    let droppedCount = 0;
    let expiredCount = 0;

    function getEffectiveNow(rawNow) {
      const now = typeof rawNow === 'number' ? rawNow : Date.now();
      if (paused && pausedAt !== null) {
        return pausedAt - totalPausedMs;
      }
      return now - totalPausedMs;
    }

    function getLineHeight() {
      return Math.max(20, Math.round(settings.fontSize * LINE_HEIGHT_RATIO));
    }

    function getUsableHeight() {
      const effectiveBottom = Math.max(viewport.bottomReserve, Math.min(120, Math.round(viewport.height * 0.14)));
      return Math.max(0, viewport.height - topMargin - effectiveBottom);
    }

    function getLaneCount() {
      const usable = getUsableHeight();
      const lineHeight = getLineHeight();
      return Math.max(1, Math.floor(usable / lineHeight));
    }

    function getDurationMs() {
      const speed = settings.speed > 0 ? settings.speed : 1.0;
      return Math.max(1800, Math.round(baseDurationMs / speed));
    }

    function setSettings(nextSettings) {
      if (!nextSettings || typeof nextSettings !== 'object') {
        return;
      }
      const wasEnabled = settings.enabled;
      settings = { ...settings, ...nextSettings };
      if (wasEnabled && !settings.enabled) {
        clear();
      }
    }

    function setViewport(width, height, bottomReserve) {
      if (typeof width === 'number' && width > 0) {
        viewport.width = width;
      }
      if (typeof height === 'number' && height > 0) {
        viewport.height = height;
      }
      if (typeof bottomReserve === 'number' && bottomReserve >= 0) {
        viewport.bottomReserve = bottomReserve;
      }
    }

    function pause(rawNow) {
      if (paused) {
        return;
      }
      paused = true;
      pausedAt = typeof rawNow === 'number' ? rawNow : Date.now();
    }

    function resume(rawNow) {
      if (!paused) {
        return;
      }
      const now = typeof rawNow === 'number' ? rawNow : Date.now();
      if (pausedAt !== null && now > pausedAt) {
        totalPausedMs += now - pausedAt;
      }
      paused = false;
      pausedAt = null;
    }

    function pruneExpiredActive(effectiveNow) {
      const expiredIds = [];
      for (const [seqId, item] of activeItems.entries()) {
        if (effectiveNow >= item.endTime) {
          expiredIds.push(seqId);
        }
      }
      for (let i = 0; i < expiredIds.length; i += 1) {
        const seqId = expiredIds[i];
        const item = activeItems.get(seqId);
        activeItems.delete(seqId);
        if (item && laneTail.get(item.lane) === item) {
          laneTail.delete(item.lane);
        }
      }
      return expiredIds;
    }

    function pruneStaleQueue(effectiveNow) {
      while (queue.length > 0 && effectiveNow - queue[0].enqueuedAt > maxQueueAgeMs) {
        queue.shift();
        expiredCount += 1;
      }
    }

    function isLaneFree(laneIndex, itemWidth, durationMs, effectiveNow) {
      const prev = laneTail.get(laneIndex);
      if (!prev || effectiveNow >= prev.endTime) {
        return true;
      }

      const elapsed = Math.max(0, effectiveNow - prev.startTime);
      const prevSpeed = (viewport.width + prev.width) / prev.durationMs;
      const prevRightEdge = viewport.width - prevSpeed * elapsed + prev.width;

      // 1. Previous comment must have fully entered the right edge plus horizontal gap.
      if (prevRightEdge + gapPx > viewport.width) {
        return false;
      }

      // 2. New comment must not catch up to previous comment before previous exits left edge.
      const newSpeed = (viewport.width + itemWidth) / durationMs;
      const prevRemainingMs = prev.endTime - effectiveNow;
      const newLeftAtPrevExit = viewport.width - newSpeed * prevRemainingMs;
      if (newLeftAtPrevExit < gapPx) {
        return false;
      }

      return true;
    }

    function findFreeLane(itemWidth, durationMs, effectiveNow) {
      const laneCount = getLaneCount();
      for (let lane = 0; lane < laneCount; lane += 1) {
        if (isLaneFree(lane, itemWidth, durationMs, effectiveNow)) {
          return lane;
        }
      }
      return -1;
    }

    function enqueue(message, rawNow) {
      if (!settings.enabled) {
        return { accepted: false, reason: 'disabled' };
      }
      if (!message || typeof message.text !== 'string' || !message.text.trim()) {
        return { accepted: false, reason: 'invalid' };
      }
      const effectiveNow = getEffectiveNow(rawNow);
      pruneStaleQueue(effectiveNow);

      if (queue.length >= maxQueueSize) {
        queue.shift();
        droppedCount += 1;
      }

      queue.push({
        id: message.id || null,
        text: message.text,
        messageKind: message.messageKind || 'text',
        width: typeof message.width === 'number' && message.width > 0 ? message.width : null,
        enqueuedAt: effectiveNow,
      });

      return { accepted: true, queueLength: queue.length };
    }

    function tick(rawNow, measureWidthFn) {
      const effectiveNow = getEffectiveNow(rawNow);
      const expiredIds = pruneExpiredActive(effectiveNow);

      if (!settings.enabled || paused) {
        return { spawned: [], expiredIds };
      }

      pruneStaleQueue(effectiveNow);

      const spawned = [];
      const durationMs = getDurationMs();
      const lineHeight = getLineHeight();

      while (queue.length > 0 && activeItems.size < settings.maxComments) {
        const next = queue[0];
        const measuredWidth = typeof next.width === 'number' && next.width > 0
          ? next.width
          : (typeof measureWidthFn === 'function'
            ? measureWidthFn(next.text, settings.fontSize)
            : estimateTextWidth(next.text, settings.fontSize));
        const width = Math.max(16, Math.ceil(measuredWidth));

        const lane = findFreeLane(width, durationMs, effectiveNow);
        if (lane === -1) {
          break;
        }

        queue.shift();
        const seqId = nextItemSeq;
        nextItemSeq += 1;

        const placement = {
          seqId,
          id: next.id,
          text: next.text,
          messageKind: next.messageKind,
          lane,
          top: topMargin + lane * lineHeight,
          startX: viewport.width,
          endX: -width,
          width,
          fontSize: settings.fontSize,
          opacity: settings.opacity,
          color: settings.color,
          durationMs,
          startTime: effectiveNow,
          endTime: effectiveNow + durationMs,
        };

        activeItems.set(seqId, placement);
        laneTail.set(lane, placement);
        spawned.push(placement);
      }

      return { spawned, expiredIds };
    }

    function completeItem(seqId) {
      const item = activeItems.get(seqId);
      if (!item) {
        return false;
      }
      activeItems.delete(seqId);
      if (laneTail.get(item.lane) === item) {
        laneTail.delete(item.lane);
      }
      return true;
    }

    function clear() {
      activeItems.clear();
      laneTail.clear();
      queue.length = 0;
    }

    function getStats() {
      return {
        activeCount: activeItems.size,
        queueLength: queue.length,
        laneCount: getLaneCount(),
        usableHeight: getUsableHeight(),
        paused,
        droppedCount,
        expiredCount,
        viewport: { ...viewport },
      };
    }

    return {
      setSettings,
      setViewport,
      pause,
      resume,
      enqueue,
      tick,
      completeItem,
      clear,
      getStats,
      getLaneCount,
      getDurationMs,
    };
  }

  const api = {
    DEFAULT_BASE_DURATION_MS,
    DEFAULT_TOP_MARGIN,
    DEFAULT_BOTTOM_RESERVE,
    DEFAULT_GAP_PX,
    DEFAULT_MAX_QUEUE_SIZE,
    DEFAULT_MAX_QUEUE_AGE_MS,
    estimateTextWidth,
    createDanmakuEngine,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  globalScope.YTDanmaku = globalScope.YTDanmaku || {};
  globalScope.YTDanmaku.Engine = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
