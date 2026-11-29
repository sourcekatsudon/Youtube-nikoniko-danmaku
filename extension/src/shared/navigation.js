(function (globalScope) {
  'use strict';

  const CHAT_STATUS = Object.freeze({
    UNAVAILABLE: 'unavailable',
    CONNECTING: 'connecting',
    LIVE: 'live',
    REPLAY: 'replay',
  });

  function parseYouTubeUrl(href) {
    if (typeof href !== 'string' || !href) {
      return {
        isWatchPage: false,
        isChatFrame: false,
        chatMode: null,
        videoId: null,
        pathname: '',
      };
    }

    let url;
    try {
      url = new URL(href);
    } catch (_err) {
      return {
        isWatchPage: false,
        isChatFrame: false,
        chatMode: null,
        videoId: null,
        pathname: '',
      };
    }

    const pathname = url.pathname || '';
    if (pathname.startsWith('/live_chat_replay')) {
      return {
        isWatchPage: false,
        isChatFrame: true,
        chatMode: 'replay',
        videoId: url.searchParams.get('v') || null,
        pathname,
      };
    }

    if (pathname.startsWith('/live_chat')) {
      return {
        isWatchPage: false,
        isChatFrame: true,
        chatMode: 'live',
        videoId: url.searchParams.get('v') || null,
        pathname,
      };
    }

    if (pathname === '/watch') {
      const videoId = url.searchParams.get('v') || null;
      return {
        isWatchPage: Boolean(videoId),
        isChatFrame: false,
        chatMode: null,
        videoId,
        pathname,
      };
    }

    const liveMatch = /^\/live\/([A-Za-z0-9_-]{6,})/.exec(pathname);
    if (liveMatch) {
      return {
        isWatchPage: true,
        isChatFrame: false,
        chatMode: null,
        videoId: liveMatch[1],
        pathname,
      };
    }

    return {
      isWatchPage: false,
      isChatFrame: false,
      chatMode: null,
      videoId: null,
      pathname,
    };
  }

  function createNavigationTracker(initialHref) {
    let current = parseYouTubeUrl(initialHref || '');
    let currentHref = initialHref || '';

    function update(nextHref) {
      const href = typeof nextHref === 'string' ? nextHref : '';
      const next = parseYouTubeUrl(href);
      const changed =
        href !== currentHref &&
        (next.videoId !== current.videoId ||
          next.isWatchPage !== current.isWatchPage ||
          next.pathname !== current.pathname);

      const previous = current;
      currentHref = href;
      current = next;

      return {
        changed,
        previous,
        current,
      };
    }

    function getCurrent() {
      return { ...current, href: currentHref };
    }

    return {
      update,
      getCurrent,
    };
  }

  const api = {
    CHAT_STATUS,
    parseYouTubeUrl,
    createNavigationTracker,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  globalScope.YTDanmaku = globalScope.YTDanmaku || {};
  globalScope.YTDanmaku.Navigation = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
