'use strict';

// ─── Settings ─────────────────────────────────────────────────────────────────

const DEFAULTS = {
  enabled:     true,
  speed:       8,
  fontSize:    24,
  opacity:     90,
  lanes:       15,
  hidePanel:   false,  // コメント欄を自動で非表示にする
  hideUsername: true,  // ユーザー名を弾幕に表示しない
};

let settings = { ...DEFAULTS };

try {
  chrome.storage.sync.get(DEFAULTS, (saved) => {
    settings = { ...DEFAULTS, ...saved };
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const [key, { newValue }] of Object.entries(changes)) {
      settings[key] = newValue;
    }
    if ('hidePanel' in changes) {
      settings.hidePanel ? applyPanelHide() : removePanelHide();
    }
  });
} catch {
  // Extension context invalidated — use defaults and continue
}

// ─── Danmaku renderer ─────────────────────────────────────────────────────────

let overlay = null;
let laneTimestamps = [];

function getLaneTimestamps() {
  if (laneTimestamps.length !== settings.lanes) {
    laneTimestamps = new Array(settings.lanes).fill(0);
  }
  return laneTimestamps;
}

function getFreeLane() {
  const now = Date.now();
  const stamps = getLaneTimestamps();
  for (let i = 0; i < stamps.length; i++) {
    if (stamps[i] <= now) return i;
  }
  return stamps.indexOf(Math.min(...stamps));
}

function initOverlay() {
  const video = document.querySelector('video');
  if (!video) return false;

  document.getElementById('rakuten-danmaku-overlay')?.remove();
  overlay = document.createElement('div');
  overlay.id = 'rakuten-danmaku-overlay';

  // ── フルスクリーン判定 ────────────────────────────────────────────────────
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;

  if (fsEl) {
    // フルスクリーン時: position:fixed でスクリーン全体を覆う
    // (fullscreen 要素の内部では fixed の基準がスクリーンになる)
    // video 要素自身が fsEl の場合は親に挿入する
    const parent = (fsEl.tagName === 'VIDEO') ? (fsEl.parentElement ?? document.body)
                                               : fsEl;
    overlay.style.position = 'fixed';
    overlay.style.inset     = '0';
    parent.appendChild(overlay);
    return true;
  }

  // ── 通常時: positioned ancestor に absolute で貼り付ける ─────────────────
  let container = video.parentElement;
  if (!container) return false;

  let el = container;
  for (let i = 0; i < 6 && el; i++, el = el.parentElement) {
    const pos = getComputedStyle(el).position;
    if (pos === 'relative' || pos === 'absolute' || pos === 'fixed') {
      container = el;
      break;
    }
  }

  if (getComputedStyle(container).position === 'static') {
    container.style.position = 'relative';
  }
  container.appendChild(overlay);
  return true;
}

// ── フルスクリーン切り替え時に overlay を再配置 ─────────────────────────────
function onFullscreenChange() {
  setTimeout(() => {
    if (initOverlay()) {
      // 画面サイズが変わるのでレーンのタイムスタンプをリセット
      laneTimestamps = [];
    }
  }, 150);
}

function addComment(text, color) {
  if (!settings.enabled || !text?.trim()) return;

  if (!overlay || !overlay.isConnected) {
    if (!initOverlay()) return;
  }

  const W = overlay.offsetWidth;
  const H = overlay.offsetHeight;
  if (W === 0 || H === 0) return;

  const lane = getFreeLane();
  const laneH = H / settings.lanes;
  const top = lane * laneH + Math.max(0, (laneH - settings.fontSize) / 2);

  const el = document.createElement('div');
  el.className = 'rakuten-danmaku-comment';
  el.textContent = text.trim();
  el.style.cssText = `
    top: ${top}px;
    left: ${W}px;
    font-size: ${settings.fontSize}px;
    color: ${color || '#ffffff'};
    opacity: ${settings.opacity / 100};
  `;

  overlay.appendChild(el);

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const commentW = el.offsetWidth;
      const duration = settings.speed;
      const totalDist = W + commentW;
      const enterMs = (commentW / totalDist) * duration * 1000;
      getLaneTimestamps()[lane] = Date.now() + enterMs + 200;
      el.style.transition = `left ${duration}s linear`;
      el.style.left = `-${commentW}px`;
      setTimeout(() => el.remove(), duration * 1000 + 500);
    });
  });

  diag.shown++;
  updateDiag();
}

// ─── Diagnostics ─────────────────────────────────────────────────────────────

const diag = { wsConn: 0, wsMsg: 0, wsParsed: 0, apiHit: 0, shown: 0, urls: [], lastWSRaw: '' };

function updateDiag() {
  try {
    chrome.storage.local.set({ __danmakuDiag: { ...diag, urls: diag.urls.slice(0, 10) } });
  } catch {}
}

// ─── Comment panel management ─────────────────────────────────────────────────

let panelEl      = null;
let panelReady   = false;  // true after initial comments are snapshotted
let lastTexts    = new Set();
let pollTimer    = null;

// Selectors for individual comment text elements
const COMMENT_SELECTORS = [
  '.commentItemInner',          // RakutenTV 実測値（最優先）
  '[class*="comment" i]',
  '[class*="Comment"]',
  '[class*="chat-message" i]',
  '[class*="ChatMessage"]',
  '[class*="chatMessage"]',
  '[class*="message-item" i]',
  '[class*="MessageItem"]',
  '[class*="live-comment" i]',
  '[class*="LiveComment"]',
  '[data-testid*="comment" i]',
  '[data-testid*="chat" i]',
].join(',');

// Short-circuit selectors to avoid matching HUGE containers
function isLeafCommentEl(el) {
  // Must have actual text and not have many child elements (not a container)
  if (!el.textContent?.trim()) return false;
  if (el.querySelectorAll('*').length > 15) return false;
  return true;
}

/**
 * Find the comment panel container starting from a seed element.
 */
function detectPanel(seedEl) {
  if (panelEl) return;
  let el = seedEl?.parentElement;
  for (let i = 0; i < 15 && el && el !== document.body; i++, el = el.parentElement) {
    // 自分のオーバーレイ・video含む要素はスキップ
    if (el.id === 'rakuten-danmaku-overlay') continue;
    if (el.querySelector('video')) continue;

    const rect = el.getBoundingClientRect();
    // Panel is typically tall & narrower than half the viewport
    if (rect.height > window.innerHeight * 0.35 &&
        rect.width  > 50 &&
        rect.width  < window.innerWidth  * 0.55) {
      panelEl = el;
      applyPanelHide();
      startPolling();
      return;
    }
  }
}

function applyPanelHide() {
  if (!panelEl || !settings.hidePanel) return;
  // 安全ガード: video を含む要素は絶対に隠さない
  if (panelEl.querySelector('video')) {
    panelEl = null;  // 誤検出なのでリセット
    return;
  }
  // Use opacity+pointerEvents (not display:none) so the panel keeps running
  panelEl.style.setProperty('opacity',        '0',    'important');
  panelEl.style.setProperty('pointer-events', 'none', 'important');
}

function removePanelHide() {
  if (!panelEl) return;
  panelEl.style.removeProperty('opacity');
  panelEl.style.removeProperty('pointer-events');
}

/**
 * Polling loop: every 400 ms, compare visible comment texts with the previous
 * snapshot. New texts → show as danmaku.  Handles virtual-scroll recycling.
 */
function startPolling() {
  // panelReady と snapshot は再呼び出しのたびにリセット（パネル再検出時に対応）
  panelReady = false;
  snapshotTexts();

  // After 1.5 s the historical flood has settled → start showing new comments
  setTimeout(() => {
    panelReady = true;
    snapshotTexts(); // re-snapshot so we don't show anything that was already there
  }, 1500);

  if (pollTimer) return; // タイマーは1つだけ走らせる

  pollTimer = setInterval(() => {
    if (!panelEl) return;

    // パネルが DOM から切り離されたらリセットして自動再オープン
    if (!panelEl.isConnected) {
      panelEl   = null;
      panelReady = false;
      lastTexts  = new Set();
      // 診断: ボタン一覧と見つかったボタンを記録
      captureButtonList();
      const btn = (savedCommentButton?.isConnected ? savedCommentButton : null)
                  || findCommentButton();
      diag.lastWSRaw = btn
        ? `再オープン試行: btn="${(btn.textContent||'').trim().slice(0,30)||btn.className.slice(0,30)}"`
        : '再オープン試行: ボタン見つからず';
      updateDiag();
      // 3秒ごとの監視ループが自動的に再オープンする
      return;
    }

    // hidePanel が ON の場合、RakutenTV がスタイルをリセットしても再適用
    if (settings.hidePanel) applyPanelHide();

    if (!panelReady || !settings.enabled) return;

    const current = getVisibleTexts();

    for (const t of current) {
      if (!lastTexts.has(t)) {
        addComment(t);
      }
    }

    lastTexts = current;
  }, 400);
}

function snapshotTexts() {
  lastTexts = getVisibleTexts();
}

// ── ユーザー名除去 ────────────────────────────────────────────────────────────

// クラス名で「本文」と判断する候補
const MSG_TEXT_SELECTORS = [
  // 構造解析でわかった .preview クラスを最優先
  '.preview',
  '[class*="preview" i]',
  '[class*="message-text" i]', '[class*="messageText" i]', '[class*="MessageText"]',
  '[class*="comment-body" i]', '[class*="comment-text" i]', '[class*="CommentText"]',
  '[class*="chat-text" i]',    '[class*="body-text" i]',    '[class*="msg-text" i]',
  '[class*="text-content" i]', '[class*="content-text" i]',
].join(',');

// クラス名で「ユーザー名」と判断する候補
// 構造解析でわかった .name クラスを追加
const USERNAME_SELECTORS = [
  '.name',                     // ← RakutenTV 実測値
  '[class="name"]',
  '[class*="user-name" i]',  '[class*="username" i]',  '[class*="UserName"]',
  '[class*="nickname" i]',   '[class*="NickName"]',
  '[class*="author" i]',     '[class*="Author"]',
  '[class*="display-name" i]', '[class*="displayName" i]',
  '[class*="sender" i]',     '[class*="Sender"]',
  '[class*="member-name" i]', '[class*="screen-name" i]',
].join(',');

// コメント要素の実際の構造を診断ストレージに保存（デバッグ用）
function captureCommentStructure(el) {
  try {
    // 深さ2まで子孫要素の構造を取得
    function describeEl(node, depth = 0) {
      if (depth > 2) return null;
      return {
        tag: node.tagName,
        cls: node.className || '',
        id:  node.id || '',
        len: node.textContent.trim().length,
        txt: node.textContent.trim().slice(0, 60),
        children: Array.from(node.children).map(c => describeEl(c, depth + 1)).filter(Boolean),
      };
    }
    const structure = Array.from(el.children).map(c => describeEl(c));
    // outerHTML も最初の 600 文字だけ保存
    const sampleHTML = el.outerHTML.slice(0, 600);
    chrome.storage.local.set({ __danmakuCommentStructure: structure, __danmakuSampleHTML: sampleHTML });
  } catch {}
}
// 20コメントごとに再キャプチャして最新の構造を追う
let structureCaptureCount = 0;

function extractText(el) {
  // 20コメントごとに構造を記録
  structureCaptureCount++;
  if (structureCaptureCount % 20 === 1) {
    captureCommentStructure(el);
  }

  if (!settings.hideUsername) return el.textContent.trim();

  // ── 手法1: 専用「本文」子要素（空の場合はスキップ） ──
  const bodyEl = el.querySelector(MSG_TEXT_SELECTORS);
  if (bodyEl) {
    const t = bodyEl.textContent.trim();
    if (t) return t;
  }

  // ── 手法2: cloneNode でユーザー名子要素を除去し残りのテキスト全体を取得 ──
  // (子要素だけでなくテキストノードも含めて正確に取れる)
  const childEls = Array.from(el.children);
  const excludedIdx = new Set();
  for (let i = 0; i < childEls.length; i++) {
    try { if (childEls[i].matches(USERNAME_SELECTORS)) excludedIdx.add(i); } catch {}
  }
  if (excludedIdx.size > 0) {
    const clone = el.cloneNode(true);
    const cloneChildren = Array.from(clone.children);
    // 後ろから削除してインデックスがずれないようにする
    for (let i = cloneChildren.length - 1; i >= 0; i--) {
      if (excludedIdx.has(i)) cloneChildren[i].remove();
    }
    const bodyText = clone.textContent.trim();
    return bodyText; // テキストノードも含むので空なら "" で正常
  }

  // ── 手法3: 構造ヒューリスティック（cloneNode版）──
  // 子要素が1つ以上あり、先頭の子要素が短い（≤25文字）＝ユーザー名と判断
  if (childEls.length >= 1) {
    const firstText = childEls[0].textContent.trim();
    if (firstText.length > 0 && firstText.length <= 25) {
      const clone = el.cloneNode(true);
      Array.from(clone.children)[0]?.remove();
      const rest = clone.textContent.trim();
      if (rest) return rest;
    }
  }

  // hideUsername=true で本文を特定できなかった場合は空を返す
  return '';
}

function getVisibleTexts() {
  const texts = new Set();
  if (!panelEl) return texts;
  for (const el of panelEl.querySelectorAll(COMMENT_SELECTORS)) {
    // 自分自身の弾幕オーバーレイ内の要素は除外
    if (el.closest('#rakuten-danmaku-overlay')) continue;
    if (!isLeafCommentEl(el)) continue;
    const t = extractText(el);
    if (t.length > 0 && t.length < 300) texts.add(t);
  }
  return texts;
}

// ─── Auto-open the comment panel ─────────────────────────────────────────────

// パネルを開くのに成功したボタンを保存（再オープン時に再利用）
let savedCommentButton = null;

// ページロード時の自動オープン試行カウンタ（最大5回）
let _openAttempts = 0;

/**
 * ページロード時にコメントボタンを自動で ON にする。
 * 最大5回・3秒間隔でリトライ。panelEl が接続されたら自動停止。
 *
 * 旧来の setInterval 方式は「静寂中に空ラッパーを誤検出してトグルし続ける」
 * バグがあったため、回数制限付き setTimeout チェーンに置き換えた。
 */
function attemptOpenCommentPanel() {
  // 1. panelEl が既に接続済みなら完了
  if (panelEl?.isConnected) return;

  // 2. 非空のコメント要素が見えていれば panel を検出して完了
  const hasRealComments = Array.from(
    document.querySelectorAll('.commentItemInner:not(#rakuten-danmaku-overlay *)')
  ).some(el => el.textContent?.trim().length > 0);

  if (hasRealComments) {
    tryFindExistingPanel();
    return;
  }

  // 3. コメントが見えない → ボタンを押す（上限5回）
  if (_openAttempts >= 5) return;
  _openAttempts++;

  const btn = (savedCommentButton?.isConnected ? savedCommentButton : null)
              || findCommentButton();
  if (btn) {
    if (!savedCommentButton?.isConnected) savedCommentButton = btn;
    const label = (btn.textContent || '').trim().slice(0, 20) || btn.className.slice(0, 20);
    diag.lastWSRaw = `自動オープン試行${_openAttempts}: "${label}"`;
    updateDiag();
    btn.click();
  } else {
    diag.lastWSRaw = `自動オープン試行${_openAttempts}: ボタン見つからず`;
    updateDiag();
  }

  // panelEl が設定されていなければ再試行をスケジュール
  setTimeout(attemptOpenCommentPanel, 3000);
}

/**
 * 既にコメント要素が DOM に存在する場合はボタンを押さずにパネルを検出する。
 * 戻り値: パネルが見つかれば true
 */
function tryFindExistingPanel() {
  if (panelEl?.isConnected) return true;
  // 実際のコメント要素（実測: .commentItemInner）を優先。空要素は除外。
  const selectors = ['.commentItemInner', ...COMMENT_SELECTORS.split(',')];
  for (const sel of selectors) {
    for (const el of document.querySelectorAll(sel.trim())) {
      if (el.closest('#rakuten-danmaku-overlay')) continue;
      if (!el.textContent?.trim()) continue;
      detectPanel(el);
      if (panelEl) return true;
    }
  }
  return false;
}

function tryOpenCommentPanel() {
  // .commentItemInner が存在する = パネルは開いている
  const panelIsOpen = !!document.querySelector('.commentItemInner:not(#rakuten-danmaku-overlay *)');

  if (panelIsOpen) {
    // パネルは開いているが panelEl がまだ未設定なら検出を試みる
    if (!panelEl?.isConnected) tryFindExistingPanel();
    return;
  }

  // パネルが閉じている → ボタンを探してクリック
  const btn = (savedCommentButton?.isConnected ? savedCommentButton : null)
              || findCommentButton();
  if (btn) {
    if (!savedCommentButton?.isConnected) savedCommentButton = btn;
    const btnLabel = (btn.textContent || '').trim().slice(0, 20) || btn.className.slice(0, 20);
    diag.lastWSRaw = `ボタンクリック: "${btnLabel}"`;
    updateDiag();
    btn.click();
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  } else {
    diag.lastWSRaw = `ボタン見つからず`;
    updateDiag();
  }
}

function findCommentButton() {
  const attrSelectors = [
    '[aria-label*="コメント"]',
    '[aria-label*="comment" i]',
    '[aria-label*="chat" i]',
    '[title*="コメント"]',
    '[title*="comment" i]',
    '[data-testid*="comment" i]',
    '[data-testid*="chat" i]',
    '[class*="comment-btn" i]',
    '[class*="chat-btn" i]',
    '[class*="comment-button" i]',
    '[class*="comment-tab" i]',
    '[class*="chat-tab" i]',
    '[class*="comment-toggle" i]',
    '[class*="chat-toggle" i]',
  ];
  for (const sel of attrSelectors) {
    try {
      const el = document.querySelector(sel);
      if (el) return el;
    } catch {}
  }
  // テキスト・部分一致フォールバック
  for (const el of document.querySelectorAll('button, [role="button"], [role="tab"], a, li')) {
    const t = el.textContent?.trim() || '';
    if (/コメント|チャット|Chat|Comment/i.test(t) && t.length < 20) {
      return el;
    }
  }
  return null;
}

/** デバッグ用: ページ上の全クリッカブル要素を診断に保存 */
function captureButtonList() {
  try {
    const btns = [];
    for (const el of document.querySelectorAll('button, [role="button"], [role="tab"]')) {
      const t = el.textContent?.trim().slice(0, 30) || '';
      const cls = (el.className || '').slice(0, 40);
      const lbl = el.getAttribute('aria-label') || '';
      if (t || lbl) btns.push(`"${t}" cls="${cls}" aria="${lbl}"`);
    }
    chrome.storage.local.set({ __danmakuButtons: btns.slice(0, 30).join('\n') });
  } catch {}
}

// ─── Body-level MutationObserver (catches new comment NODES) ─────────────────
// When the comment panel opens, it adds nodes. We use that to detect
// the panel container. After detection, polling handles everything.

const bodyObserver = new MutationObserver((mutations) => {
  // panelEl が存在しかつ DOM に接続されていれば再検出不要
  if (panelEl?.isConnected) return;

  for (const mut of mutations) {
    for (const node of mut.addedNodes) {
      if (node.nodeType !== 1) continue;
      // 自分のオーバーレイ内ノードは無視
      if (node.closest?.('#rakuten-danmaku-overlay') || node.id === 'rakuten-danmaku-overlay') continue;
      // Does this node (or a descendant) look like a comment?
      const sample = node.matches?.(COMMENT_SELECTORS) ? node
                   : node.querySelector?.(COMMENT_SELECTORS);
      if (sample && !sample.closest('#rakuten-danmaku-overlay')) {
        detectPanel(sample);
        return; // panel found; observer can stay for re-detection if panel moves
      }
    }
  }
});

// ─── Network interception relay ───────────────────────────────────────────────

const seenIds = new Set();
function isNew(id) {
  if (!id) return true;
  if (seenIds.has(id)) return false;
  seenIds.add(id);
  if (seenIds.size > 500) {
    const iter = seenIds.values();
    for (let i = 0; i < 100; i++) seenIds.delete(iter.next().value);
  }
  return true;
}

function extractMessages(data) {
  if (!data || typeof data !== 'object') return [];
  const candidates = [data, data.result, data.result?.body, data.body];
  for (const obj of candidates) {
    if (!obj || typeof obj !== 'object') continue;
    const arr = obj.messages || obj.comments || obj.items || obj.data;
    if (Array.isArray(arr)) return arr;
    if (Array.isArray(obj)) return obj;
  }
  return [];
}

function getMessageText(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const text = msg.body || msg.text || msg.comment || msg.message || msg.content;
  return typeof text === 'string' ? text.trim() : null;
}

function stripUsername(text, nickname) {
  if (!settings.hideUsername || !text) return text;
  // nicknameが判明している場合のみ除去（コロンヒューリスティックは使わない）
  if (nickname) {
    for (const sep of ['：', ': ']) {
      if (text.startsWith(nickname + sep)) {
        return text.slice(nickname.length + sep.length).trim();
      }
    }
  }
  return text;
}

function parseWSData(raw) {
  if (typeof raw !== 'string') return null;
  let cmd = null, data = null;
  const sbMatch = raw.match(/^([A-Z_]+)(\{[\s\S]*\})$/);
  if (sbMatch) { cmd = sbMatch[1]; try { data = JSON.parse(sbMatch[2]); } catch {} }
  if (!data) { try { data = JSON.parse(raw); } catch {} }
  if (!data) return null;

  if (cmd === 'MESG' || cmd === 'ADMM' || cmd === 'BRDM' ||
      data.type === 'MESG' || data.type === 'USER_MESSAGE') {
    const raw_text = typeof data.message === 'string' ? data.message.trim() : null;
    if (raw_text) {
      const nickname = data.user?.nickname || data.sender?.nickname || '';
      return { text: stripUsername(raw_text, nickname), color: data.color || null };
    }
  }
  const targets = [data, data.data, data.payload, data.chat, data.comment, data.result];
  for (const t of targets) {
    if (!t || typeof t !== 'object') continue;
    for (const key of ['message', 'comment', 'body', 'text', 'content', 'msg']) {
      if (typeof t[key] === 'string' && t[key].trim()) {
        const nickname = t.user?.nickname || t.sender?.nickname || t.nickname || '';
        return { text: stripUsername(t[key].trim(), nickname), color: t.color || null };
      }
    }
  }
  return null;
}

function parseTextStream(text) {
  const results = [];
  for (const line of (text || '').split(/\r?\n/)) {
    const s = line.startsWith('data:') ? line.slice(5).trim() : line.trim();
    if (!s || s === '[DONE]') continue;
    try {
      const json = JSON.parse(s);
      const msgs = extractMessages(json);
      for (const m of msgs) {
        const t = getMessageText(m);
        if (t && isNew(m.id)) results.push({ text: t, color: null });
      }
      if (!msgs.length) {
        const t = typeof json.message === 'string' ? json.message : getMessageText(json);
        if (t && isNew(json.id)) results.push({ text: t.trim(), color: null });
      }
    } catch {}
  }
  return results;
}

window.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || !msg.__rakutenDanmaku) return;
  const { type, data, text, url } = msg;

  if (url && !diag.urls.includes(url)) {
    diag.urls.unshift(url);
    if (diag.urls.length > 10) diag.urls.pop();
    updateDiag();
  }

  if (type === 'ws') {
    diag.wsMsg++;
    // 生データを最初の150文字だけ保存（診断用）
    if (diag.wsMsg <= 5 || diag.wsMsg % 20 === 0) {
      diag.lastWSRaw = (typeof data === 'string' ? data : JSON.stringify(data)).slice(0, 150);
    }
    updateDiag();
    const result = parseWSData(data);
    if (result) {
      diag.wsParsed++;
      updateDiag();
      addComment(result.text, result.color);
    }
  } else if (type === 'fetch' || type === 'xhr') {
    diag.apiHit++;
    updateDiag();
    for (const m of extractMessages(data)) {
      const id = m.id || m.message_id;
      const t  = getMessageText(m);
      if (t && isNew(id)) addComment(t, m.color || null);
    }
  } else if (type === 'fetch_text') {
    diag.apiHit++;
    updateDiag();
    for (const r of parseTextStream(text)) addComment(r.text, r.color);
  } else if (type === 'url_seen' && url) {
    if (url.startsWith('wss:') || url.startsWith('ws:')) { diag.wsConn++; updateDiag(); }
  }
});

// ─── Test event ───────────────────────────────────────────────────────────────

window.addEventListener('__rakutenDanmakuTest', (e) => {
  addComment(e.detail?.text || 'テスト弾幕');
});

// ─── Init ─────────────────────────────────────────────────────────────────────

function init() {
  document.addEventListener('fullscreenchange',       onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);

  bodyObserver.observe(document.body, { childList: true, subtree: true });

  // ページロード時点でパネルが既に開いていれば即座に検出
  tryFindExistingPanel();

  if (!initOverlay()) {
    const videoWatcher = new MutationObserver(() => {
      if (document.querySelector('video') && initOverlay()) videoWatcher.disconnect();
    });
    videoWatcher.observe(document.body, { childList: true, subtree: true });
  }

  // ボタン一覧をページロード時に収集（デバッグ用）
  setTimeout(() => captureButtonList(), 3000);

  // 1.5秒後に初回試行、成功するまで最大5回・3秒間隔でリトライ
  setTimeout(attemptOpenCommentPanel, 1500);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
