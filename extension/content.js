/* global chrome, QTCore, QT_DEFAULTS, QT_STORAGE_KEY */
(() => {
  'use strict';

  if (globalThis.__quickTranslateLoaded) return;
  globalThis.__quickTranslateLoaded = true;

  const Core = QTCore;
  const STORAGE_KEY = QT_STORAGE_KEY;
  const HOST_ID = 'qt-translate-host';
  const HIDE_GRACE_MS = 180;
  const CACHE_LIMIT = 240;

  let settings = Core.normalizeSettings({}, QT_DEFAULTS);
  let host = null;
  let shadow = null;
  let card = null;
  let termEl = null;
  let textEl = null;
  let active = null;
  let hideTimer = null;
  let requestSeq = 0;
  let cache = new Map();
  let pointer = { x: -1, y: -1, down: false, seen: false };

  const WORD_RE = /[A-Za-z]+(?:[’'\-][A-Za-z]+)*/g;
  const MODIFIER_NAMES = { ctrl: 'Control', alt: 'Alt', shift: 'Shift' };
  const MODIFIER_PROPS = { ctrl: 'ctrlKey', alt: 'altKey', shift: 'shiftKey' };
  const BLOCK_SELECTOR = 'p, li, td, th, dd, dt, blockquote, figcaption, h1, h2, h3, h4, h5, h6, div, article, section, main, pre';
  const EDITABLE_SELECTOR = 'input, textarea, select, option, [contenteditable]:not([contenteditable="false"])';

  const CSS = `
    :host {
      all: initial !important;
      position: fixed !important;
      inset: 0 !important;
      width: 100vw !important;
      height: 100vh !important;
      display: block !important;
      pointer-events: none !important;
      z-index: 2147483647 !important;
    }
    #qt-card {
      position: fixed;
      box-sizing: border-box;
      pointer-events: auto;
      border-radius: 10px;
      border-style: solid;
      padding: 10px 14px;
      width: max-content;
      max-width: min(390px, calc(100vw - 16px));
      max-height: min(62vh, 520px);
      overflow-y: auto;
      text-align: left;
      font-family: "Times New Roman", "SimSun", "宋体", serif;
      font-weight: 400;
      font-style: normal;
      line-height: 1.5;
      letter-spacing: normal;
      text-indent: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: normal;
      user-select: text;
      cursor: text;
      scrollbar-width: thin;
      -webkit-font-smoothing: antialiased;
    }
    #qt-card[hidden] { display: none !important; }
    #qt-term {
      font-size: 1.12em;
      font-weight: 700;
      line-height: 1.3;
      margin: 0 0 4px 0;
      padding: 0;
      white-space: pre-wrap;
    }
    #qt-term[hidden] { display: none !important; }
    #qt-text {
      margin: 0;
      padding: 0;
      white-space: pre-wrap;
    }
    #qt-text.qt-loading { opacity: 0.72; }
    #qt-text.qt-error { opacity: 0.88; }
    #qt-card.qt-academic { min-width: min(250px, calc(100vw - 16px)); }
  `;

  function clearTimer(timer) {
    if (timer) clearTimeout(timer);
  }

  function hexToRgba(hex, alpha) {
    const value = hex.replace('#', '');
    const r = parseInt(value.slice(0, 2), 16);
    const g = parseInt(value.slice(2, 4), 16);
    const b = parseInt(value.slice(4, 6), 16);
    return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + alpha + ')';
  }

  function applyStyle() {
    if (!card) return;
    const style = settings.style;
    card.style.backgroundColor = hexToRgba(style.backgroundColor, style.backgroundOpacity);
    card.style.color = style.textColor;
    card.style.borderColor = style.borderColor;
    card.style.borderWidth = style.borderWidth + 'px';
    card.style.fontSize = style.fontSize + 'px';
  }

  function createUI() {
    host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('aria-hidden', 'false');
    document.documentElement.appendChild(host);
    shadow = host.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = CSS;
    shadow.appendChild(styleEl);

    card = document.createElement('div');
    card.id = 'qt-card';
    card.setAttribute('role', 'status');
    card.setAttribute('aria-live', 'polite');
    card.hidden = true;
    termEl = document.createElement('div');
    termEl.id = 'qt-term';
    termEl.hidden = true;
    textEl = document.createElement('div');
    textEl.id = 'qt-text';
    card.appendChild(termEl);
    card.appendChild(textEl);
    shadow.appendChild(card);
    applyStyle();
  }

  function isInCard(event) {
    if (!host) return false;
    if (typeof event.composedPath === 'function') return event.composedPath().includes(host);
    return event.target === host;
  }

  function isEditableElement(element) {
    if (!element || !element.closest) return false;
    if (element.closest('#' + HOST_ID)) return false;
    return Boolean(element.closest(EDITABLE_SELECTOR));
  }

  function plainRect(rect) {
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
  }

  function fallbackAnchor() {
    const x = pointer.x >= 0 ? pointer.x : 24;
    const y = pointer.y >= 0 ? pointer.y : 24;
    return { left: x, top: y, right: x, bottom: y, width: 0, height: 0 };
  }

  function getCaret(x, y) {
    if (typeof document.caretRangeFromPoint === 'function') {
      const range = document.caretRangeFromPoint(x, y);
      if (range) return { node: range.startContainer, offset: range.startOffset };
    }
    if (typeof document.caretPositionFromPoint === 'function') {
      const position = document.caretPositionFromPoint(x, y);
      if (position) return { node: position.offsetNode, offset: position.offset };
    }
    return null;
  }

  function getWordAtPoint(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const caret = getCaret(x, y);
    if (!caret || !caret.node || caret.node.nodeType !== Node.TEXT_NODE) return null;
    const parent = caret.node.parentElement;
    if (!parent || isEditableElement(parent)) return null;

    const text = caret.node.nodeValue || '';
    const offset = caret.offset;
    WORD_RE.lastIndex = 0;
    let match;
    while ((match = WORD_RE.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (offset < start || offset > end) continue;
      if ((match[0].match(/[A-Za-z]/g) || []).length < 2) continue;

      const range = document.createRange();
      range.setStart(caret.node, start);
      range.setEnd(caret.node, end);
      const rect = range.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) continue;
      const padding = 2;
      if (x < rect.left - padding || x > rect.right + padding || y < rect.top - padding || y > rect.bottom + padding) continue;

      return {
        word: match[0],
        key: Core.normalizeWordKey(match[0]),
        node: caret.node,
        start,
        end,
        rect: plainRect(rect)
      };
    }
    return null;
  }

  function boundaryToTextNode(node, offset) {
    if (!node) return null;
    if (node.nodeType === Node.TEXT_NODE) {
      return { node, offset: Math.max(0, Math.min(Number(offset) || 0, (node.nodeValue || '').length)) };
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const children = node.childNodes;
    if (children.length) {
      const startIndex = Math.min(Math.max(Number(offset) || 0, 0), children.length - 1);
      for (let i = startIndex; i < children.length; i += 1) {
        const child = children[i];
        if (child.nodeType === Node.TEXT_NODE) return { node: child, offset: 0 };
        if (child.nodeType === Node.ELEMENT_NODE) {
          const walker = document.createTreeWalker(child, NodeFilter.SHOW_TEXT);
          const first = walker.nextNode();
          if (first) return { node: first, offset: 0 };
        }
      }
    }
    return null;
  }

  function getSentenceContext(node, offset) {
    const boundary = boundaryToTextNode(node, offset);
    if (!boundary) return '';
    const textNode = boundary.node;
    const parent = textNode.parentElement;
    if (!parent) return '';
    const block = parent.closest(BLOCK_SELECTOR) || document.body;
    if (!block) return '';
    try {
      const before = document.createRange();
      before.selectNodeContents(block);
      before.setEnd(textNode, boundary.offset);
      const raw = block.textContent || '';
      let absolute = before.toString().length;
      if (absolute > raw.length) absolute = raw.length;
      let start = absolute;
      while (start > 0 && !/[.!?。！？\n]/.test(raw[start - 1])) start -= 1;
      let end = absolute;
      while (end < raw.length && !/[.!?。！？\n]/.test(raw[end])) end += 1;
      if (end < raw.length) end += 1;
      let sentence = raw.slice(start, end).replace(/\s+/g, ' ').trim();
      if (sentence.length > 1600) {
        const relative = Math.max(0, absolute - start);
        const from = Math.max(0, relative - 700);
        sentence = sentence.slice(from, from + 1600).trim();
      }
      return sentence;
    } catch (_) {
      return (textNode.nodeValue || '').replace(/\s+/g, ' ').trim().slice(0, 1200);
    }
  }

  function getSelectionAnchor(range) {
    const rects = range.getClientRects();
    if (rects && rects.length) return plainRect(rects[rects.length - 1]);
    const rect = range.getBoundingClientRect();
    return rect && (rect.width || rect.height) ? plainRect(rect) : fallbackAnchor();
  }

  function positionCard(anchor) {
    if (!card || card.hidden) return;
    const a = anchor || fallbackAnchor();
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
    const rect = card.getBoundingClientRect();
    const margin = 8;
    const gap = 10;
    let left = a.left;
    let top = a.bottom + gap;
    if (top + rect.height > viewportHeight - margin) top = a.top - rect.height - gap;
    if (top < margin) top = margin;
    if (top + rect.height > viewportHeight - margin) top = Math.max(margin, viewportHeight - rect.height - margin);
    left = Math.max(margin, Math.min(left, viewportWidth - rect.width - margin));
    card.style.left = Math.round(left) + 'px';
    card.style.top = Math.round(top) + 'px';
  }

  function present(entry, result) {
    if (active !== entry) return;
    const isAcademicWord = entry.action === 'academicWord';
    card.classList.toggle('qt-academic', isAcademicWord);
    termEl.hidden = !isAcademicWord;
    termEl.textContent = isAcademicWord ? entry.text : '';
    const loading = !result;
    const failed = Boolean(result && !result.ok);
    textEl.classList.toggle('qt-loading', loading);
    textEl.classList.toggle('qt-error', failed);
    if (loading) textEl.textContent = '翻译中…';
    else if (result.ok) textEl.textContent = result.text;
    else textEl.textContent = (result.error && result.error.message) || '翻译失败';
    card.hidden = false;
    positionCard(entry.anchor);
  }

  function hideCard() {
    requestSeq += 1;
    if (active && active.timer) clearTimeout(active.timer);
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = null;
    active = null;
    if (card) {
      card.hidden = true;
      card.classList.remove('qt-academic');
    }
    if (termEl) {
      termEl.hidden = true;
      termEl.textContent = '';
    }
    if (textEl) {
      textEl.textContent = '';
      textEl.classList.remove('qt-loading', 'qt-error');
    }
  }

  function scheduleHide(delay) {
    if (!active || active.kind !== 'hover') return;
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (active && active.kind === 'hover') hideCard();
    }, typeof delay === 'number' ? delay : HIDE_GRACE_MS);
  }

  function cancelHide() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function cacheGet(key) {
    if (!cache.has(key)) return null;
    const value = cache.get(key);
    cache.delete(key);
    cache.set(key, value);
    return value;
  }

  function cacheSet(key, value) {
    cache.set(key, value);
    while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  }

  async function requestTranslation(action, text, context) {
    const cacheKey = action + '\u0001' + text + '\u0001' + context;
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'qt-translate',
        payload: { action, text, context }
      });
      if (!response) return { ok: false, error: { code: 'NO_RESPONSE', message: '扩展后台没有返回结果' } };
      if (response.ok && response.cacheable) cacheSet(cacheKey, response);
      return response;
    } catch (error) {
      return {
        ok: false,
        error: { code: 'DISCONNECTED', message: '翻译请求未发出：' + String((error && error.message) || error).slice(0, 160) }
      };
    }
  }

  function startHover(info) {
    cancelHide();
    if (active && active.timer) clearTimeout(active.timer);
    const token = ++requestSeq;
    const action = settings.mode === 'academic' ? 'academicWord' : 'readingWord';
    const context = getSentenceContext(info.node, info.start);
    const entry = {
      token,
      kind: 'hover',
      action,
      text: info.word,
      context,
      anchor: info.rect,
      info,
      result: null,
      shown: false,
      timer: null
    };
    active = entry;

    // 请求立刻开始；设置中的延迟只管卡片的显示时机。
    requestTranslation(action, entry.text, context).then((result) => {
      if (active !== entry || token !== requestSeq) return;
      entry.result = result;
      if (entry.shown) present(entry, result);
    });

    entry.timer = setTimeout(() => {
      if (active !== entry || token !== requestSeq) return;
      entry.shown = true;
      entry.timer = null;
      present(entry, entry.result);
    }, settings.hover.delayMs);
  }

  function startSelection(action, text, context, anchor) {
    cancelHide();
    const token = ++requestSeq;
    const entry = { token, kind: 'selection', action, text, context, anchor, result: null, timer: null };
    active = entry;
    present(entry, null);
    requestTranslation(action, text, context).then((result) => {
      if (active !== entry || token !== requestSeq) return;
      entry.result = result;
      present(entry, result);
    });
  }

  function sameHoverInfo(a, b) {
    return a.node === b.node && a.start === b.start && a.key === b.key;
  }

  function modifierHeld(event) {
    const prop = MODIFIER_PROPS[settings.hover.modifier] || 'ctrlKey';
    return Boolean(event[prop]);
  }

  function onMouseMove(event) {
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.seen = true;
    if (isInCard(event)) {
      cancelHide();
      return;
    }
    if (pointer.down || !settings.enabled) return;
    if (active && active.kind === 'selection') return;
    if (!settings.hover.enabled) {
      if (active && active.kind === 'hover') scheduleHide(0);
      return;
    }
    if (settings.hover.trigger === 'modifier' && !modifierHeld(event)) {
      if (active && active.kind === 'hover') scheduleHide(0);
      return;
    }
    const info = getWordAtPoint(pointer.x, pointer.y);
    if (!info) {
      if (active && active.kind === 'hover') scheduleHide();
      return;
    }
    cancelHide();
    if (active && active.kind === 'hover' && sameHoverInfo(active.info, info)) return;
    startHover(info);
  }

  function onPointerDown(event) {
    if (isInCard(event)) return;
    if (event.button !== 0) {
      hideCard();
      return;
    }
    pointer.down = true;
    hideCard();
  }

  function considerSelection() {
    if (!settings.enabled || !settings.selection.enabled) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const text = selection.toString().replace(/\u00a0/g, ' ').trim();
    if (!text) return;
    const range = selection.getRangeAt(0);
    const parent = typeof range.startContainer === 'string' ? null : range.startContainer.parentElement;
    if (parent && isEditableElement(parent)) return;
    if (parent && parent.closest && parent.closest('#' + HOST_ID)) return;
    const context = getSentenceContext(range.startContainer, range.startOffset);
    const action = settings.mode === 'academic' ? 'academicSelection' : 'readingSelection';
    startSelection(action, text, context, getSelectionAnchor(range));
  }

  function onPointerUp(event) {
    if (isInCard(event)) {
      pointer.down = false;
      return;
    }
    const wasDown = pointer.down;
    pointer.down = false;
    if (!wasDown) return;
    setTimeout(considerSelection, 0);
  }

  function onKeyDown(event) {
    if (event.key === 'Escape') {
      hideCard();
      return;
    }
    if (!settings.enabled || !settings.hover.enabled || settings.hover.trigger !== 'modifier') return;
    if (event.repeat || event.key !== MODIFIER_NAMES[settings.hover.modifier]) return;
    if (!pointer.seen || pointer.down) return;
    if (active && active.kind === 'selection') return;
    const info = getWordAtPoint(pointer.x, pointer.y);
    if (!info) return;
    if (active && active.kind === 'hover' && sameHoverInfo(active.info, info)) return;
    startHover(info);
  }

  function onKeyUp(event) {
    if (!settings.enabled || settings.hover.trigger !== 'modifier') return;
    if (event.key !== MODIFIER_NAMES[settings.hover.modifier]) return;
    if (active && active.kind === 'hover') hideCard();
  }

  function onScroll(event) {
    if (!active) return;
    if (event && isInCard(event)) return;
    hideCard();
  }

  function attachEvents() {
    window.addEventListener('mousemove', onMouseMove, true);
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('mouseup', onPointerUp, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', hideCard, true);
    window.addEventListener('blur', () => {
      pointer.down = false;
      hideCard();
    });
    document.documentElement.addEventListener('mouseleave', () => scheduleHide(0));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) hideCard();
    });
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[STORAGE_KEY]) return;
      settings = Core.normalizeSettings(changes[STORAGE_KEY].newValue, QT_DEFAULTS);
      cache = new Map();
      hideCard();
      applyStyle();
    });
  }

  async function init() {
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      settings = Core.normalizeSettings(stored[STORAGE_KEY], QT_DEFAULTS);
      createUI();
      attachEvents();
    } catch (error) {
      console.warn('[轻译] 初始化失败：', error);
    }
  }

  init();
})();
