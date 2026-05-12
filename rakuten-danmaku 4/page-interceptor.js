// Runs in MAIN world at document_start.
// Intercepts fetch, XHR, Worker, and WebSocket to capture Rakuten TV chat messages.
(function () {
  'use strict';

  if (window.__rakutenDanmakuHooked) return;
  window.__rakutenDanmakuHooked = true;

  const CHAT_PATTERNS = [
    'chat-polling', 'chat-info', 'timeline', 'comment', 'chat', 'sendbird',
    'message', 'live', 'realtime',
  ];
  function isChatUrl(url) {
    if (!url) return false;
    const lower = url.toLowerCase();
    return CHAT_PATTERNS.some(p => lower.includes(p));
  }

  // Cross-frame relay: if we're in an iframe, also post to the parent so
  // the content.js running in the top frame can receive it.
  function relay(msg) {
    window.postMessage(msg, '*');
    if (window !== window.top) {
      try { window.top.postMessage(msg, '*'); } catch (e) {}
    }
  }

  // ── Debug logging ───────────────────────────────────────────────────────────
  // Store last 30 seen URLs for diagnostic popup. Uses sessionStorage so it
  // doesn't persist across sessions (no need for async chrome.storage here).
  function logUrl(kind, url) {
    try {
      const key = '__danmakuUrls';
      const existing = JSON.parse(sessionStorage.getItem(key) || '[]');
      existing.unshift({ kind, url: url.slice(0, 120), t: Date.now() });
      if (existing.length > 30) existing.length = 30;
      sessionStorage.setItem(key, JSON.stringify(existing));
    } catch (e) {}
    // Also notify content.js for the diagnostic panel
    relay({ __rakutenDanmaku: true, type: 'url_seen', kind, url });
  }

  // ── fetch interception ──────────────────────────────────────────────────────
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input
              : (input instanceof URL ? input.href : (input && input.url) || '');
    const promise = origFetch.apply(this, arguments);

    if (url) logUrl('fetch', url);

    if (url && isChatUrl(url)) {
      promise.then(function (resp) {
        // Try JSON first; fall back to text for SSE / ndjson
        const clone = resp.clone();
        clone.json().then(function (data) {
          relay({ __rakutenDanmaku: true, type: 'fetch', url, data });
        }).catch(function () {
          clone.text().then(function (text) {
            relay({ __rakutenDanmaku: true, type: 'fetch_text', url, text });
          }).catch(function () {});
        });
      }).catch(function () {});
    }

    return promise;
  };

  // ── XMLHttpRequest interception ─────────────────────────────────────────────
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this._rakutenUrl = typeof url === 'string' ? url : String(url);
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    const url = this._rakutenUrl || '';
    if (url) logUrl('xhr', url);
    if (url && isChatUrl(url)) {
      this.addEventListener('load', function () {
        try {
          const data = JSON.parse(this.responseText);
          relay({ __rakutenDanmaku: true, type: 'xhr', url, data });
        } catch (e) {
          relay({ __rakutenDanmaku: true, type: 'fetch_text', url, text: this.responseText });
        }
      });
    }
    return origSend.apply(this, arguments);
  };

  // ── Worker interception ─────────────────────────────────────────────────────
  const OriginalWorker = window.Worker;
  window.Worker = function (url, options) {
    const workerHref = url instanceof URL ? url.href : String(url);
    logUrl('worker', workerHref);

    const preamble = `
      const __origFetch = self.fetch ? self.fetch.bind(self) : null;
      if (__origFetch) {
        self.fetch = function(input, init) {
          const u = typeof input === 'string' ? input : (input && input.url) || '';
          const p = __origFetch(input, init);
          p.then(r => r.clone().json().then(d => {
            self.postMessage({ __rakutenDanmakuWorker: true, url: u, data: d });
          }).catch(()=>{})).catch(()=>{});
          return p;
        };
      }
    `;

    let workerUrl = workerHref;
    try {
      const blob = new Blob(
        [preamble + '\ntry { importScripts(' + JSON.stringify(workerHref) + '); } catch(e) {}'],
        { type: 'application/javascript' }
      );
      workerUrl = URL.createObjectURL(blob);
    } catch (e) {}

    const worker = new OriginalWorker(workerUrl, options);
    worker.addEventListener('message', function (e) {
      if (e.data && e.data.__rakutenDanmakuWorker) {
        relay({ __rakutenDanmaku: true, type: 'fetch', url: e.data.url, data: e.data.data });
      }
    });
    return worker;
  };
  window.Worker.prototype = OriginalWorker.prototype;

  // ── EventSource (SSE) interception ─────────────────────────────────────────
  const OriginalEventSource = window.EventSource;
  if (OriginalEventSource) {
    window.EventSource = function (url, init) {
      logUrl('sse', String(url));
      const es = new OriginalEventSource(url, init);
      es.addEventListener('message', function (e) {
        relay({ __rakutenDanmaku: true, type: 'fetch_text', url: String(url), text: e.data });
      });
      return es;
    };
    window.EventSource.prototype = OriginalEventSource.prototype;
  }

  // ── WebSocket interception ──────────────────────────────────────────────────
  const OriginalWebSocket = window.WebSocket;
  function PatchedWebSocket(url, protocols) {
    logUrl('ws', String(url));
    const ws = protocols !== undefined
      ? new OriginalWebSocket(url, protocols)
      : new OriginalWebSocket(url);
    ws.addEventListener('message', function (event) {
      relay({ __rakutenDanmaku: true, type: 'ws', url: String(url), data: event.data });
    });
    return ws;
  }
  Object.setPrototypeOf(PatchedWebSocket, OriginalWebSocket);
  PatchedWebSocket.prototype = OriginalWebSocket.prototype;
  window.WebSocket = PatchedWebSocket;
})();
