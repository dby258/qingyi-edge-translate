/* global chrome, QTCore, QT_DEFAULTS, QT_STORAGE_KEY, QT_GOOGLE_SAMPLE */
(function () {
  'use strict';

  const Core = QTCore;
  const DEFAULTS = QT_DEFAULTS;
  const STORAGE_KEY = QT_STORAGE_KEY;
  const $ = (id) => document.getElementById(id);

  const SOURCE_META = {
    local: { title: '本地词典', description: '内置 ECDICT，只用于学术模式悬停单词' },
    website: { title: '网站直翻', description: '按列表顺序尝试已启用的自定义网站接口' },
    ai: { title: 'AI 翻译', description: '结合语境释义，只在明确允许 AI 的操作中参与' }
  };

  let settings = Core.normalizeSettings({}, DEFAULTS);
  let dirty = false;
  let saving = false;
  let toastTimer = null;

  function makeId() {
    if (typeof crypto.randomUUID === 'function') return 'web-' + crypto.randomUUID();
    return 'web-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function markDirty() {
    dirty = true;
    $('dirtyBadge').hidden = false;
  }

  function showToast(message, isError) {
    const toast = $('toast');
    toast.textContent = message;
    toast.classList.toggle('error', Boolean(isError));
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
      toastTimer = null;
    }, isError ? 5200 : 3200);
  }

  function formatMs(ms) {
    return ms >= 1000 ? (ms / 1000).toFixed(ms >= 10000 ? 1 : 2) + ' 秒' : Math.round(ms) + ' ms';
  }

  function renderOrder() {
    const list = $('orderList');
    const nodes = settings.sourceOrder.map((source, index) => {
      const li = document.createElement('li');
      li.className = 'order-row';
      const number = document.createElement('span');
      number.className = 'order-index';
      const copy = document.createElement('span');
      copy.className = 'order-copy';
      const strong = document.createElement('strong');
      strong.textContent = SOURCE_META[source].title;
      const small = document.createElement('small');
      small.textContent = SOURCE_META[source].description;
      copy.append(strong, small);
      const buttons = document.createElement('span');
      buttons.className = 'order-buttons';
      [
        { dir: 'up', text: '↑', label: '上移' + SOURCE_META[source].title, disabled: index === 0 },
        { dir: 'down', text: '↓', label: '下移' + SOURCE_META[source].title, disabled: index === settings.sourceOrder.length - 1 }
      ].forEach((item) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'icon-btn';
        button.dataset.dir = item.dir;
        button.textContent = item.text;
        button.title = item.label;
        button.setAttribute('aria-label', item.label);
        button.disabled = item.disabled;
        buttons.appendChild(button);
      });
      li.append(number, copy, buttons);
      return li;
    });
    list.replaceChildren(...nodes);
  }

  function providerCardTemplate() {
    return [
      '<div class="provider-head">',
      '  <label class="check provider-enabled"><input type="checkbox" data-field="enabled"><span>启用</span></label>',
      '  <input type="text" data-field="name" aria-label="来源名称" placeholder="来源名称" spellcheck="false">',
      '  <span class="provider-actions">',
      '    <button class="icon-btn" type="button" data-act="up" title="上移" aria-label="上移">↑</button>',
      '    <button class="icon-btn" type="button" data-act="down" title="下移" aria-label="下移">↓</button>',
      '    <button class="btn quiet tiny" type="button" data-act="test">测试</button>',
      '    <button class="icon-btn danger" type="button" data-act="delete" title="删除" aria-label="删除">×</button>',
      '  </span>',
      '</div>',
      '<div class="provider-grid">',
      '  <label class="field url-field"><span>请求地址</span><input type="url" data-field="url" placeholder="https://…?q={text}" autocomplete="off" spellcheck="false"></label>',
      '  <label class="field"><span>方法</span><select data-field="method"><option value="GET">GET</option><option value="POST">POST</option></select></label>',
      '  <label class="field path-field"><span>译文取值路径</span><input type="text" data-field="responsePath" placeholder="例如 data.translation" autocomplete="off" spellcheck="false"></label>',
      '</div>',
      '<details class="provider-advanced">',
      '  <summary>请求细节（请求头 / 请求体 / 超时 / 缓存）</summary>',
      '  <div class="advanced-grid">',
      '    <label class="field"><span>请求头（JSON 对象）</span><textarea data-field="headers" rows="3" spellcheck="false"></textarea></label>',
      '    <label class="field"><span>请求体（POST，JSON 对象）</span><textarea data-field="body" rows="3" spellcheck="false"></textarea></label>',
      '  </div>',
      '  <div class="advanced-options">',
      '    <label class="field"><span>超时（毫秒）</span><input type="number" data-field="timeoutMs" min="1000" max="60000" step="500"></label>',
      '    <label class="check"><input type="checkbox" data-field="allowCache"><span>允许在当前页面内缓存结果</span></label>',
      '  </div>',
      '</details>',
      '<div class="test-result" role="status" aria-live="polite"></div>'
    ].join('\n');
  }

  function findProvider(id) {
    return settings.sources.websites.find((item) => item.id === id);
  }

  function renderWebsites() {
    const list = $('websiteList');
    const providers = settings.sources.websites;
    if (!providers.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = '还没有网站翻译源。可以先添加 Google 示例并点击“测试”，或者添加自己的接口。';
      list.replaceChildren(empty);
      return;
    }

    const cards = providers.map((provider, index) => {
      const card = document.createElement('div');
      card.className = 'provider-card';
      card.dataset.id = provider.id;
      card.innerHTML = providerCardTemplate();

      card.querySelectorAll('[data-field]').forEach((input) => {
        const field = input.dataset.field;
        if (input.type === 'checkbox') input.checked = Boolean(provider[field]);
        else input.value = provider[field] === undefined ? '' : String(provider[field]);
      });
      const up = card.querySelector('[data-act="up"]');
      const down = card.querySelector('[data-act="down"]');
      up.disabled = index === 0;
      down.disabled = index === providers.length - 1;
      up.setAttribute('aria-label', '上移 ' + provider.name);
      down.setAttribute('aria-label', '下移 ' + provider.name);
      card.querySelector('[data-act="delete"]').setAttribute('aria-label', '删除 ' + provider.name);
      return card;
    });
    list.replaceChildren(...cards);
  }

  function readForm() {
    const modeInput = document.querySelector('input[name="mode"]:checked');
    const delaySeconds = Number($('hoverDelay').value);
    const aiTimeoutSeconds = Number($('aiTimeout').value);
    const aiFor = {
      academicWord: $('aiForAcademicWord').checked,
      academicSelection: $('aiForAcademicSelection').checked,
      readingSelection: $('aiForReadingSelection').checked
    };
    return Core.normalizeSettings({
      enabled: $('enabled').checked,
      mode: modeInput ? modeInput.value : 'reading',
      hover: {
        enabled: $('hoverEnabled').checked,
        trigger: $('hoverTrigger').value,
        modifier: $('hoverModifier').value,
        delayMs: Number.isFinite(delaySeconds) ? Math.round(delaySeconds * 1000) : DEFAULTS.hover.delayMs
      },
      selection: { enabled: $('selectionEnabled').checked },
      sourceOrder: settings.sourceOrder,
      aiFor,
      sources: {
        ai: {
          endpoint: $('aiEndpoint').value,
          apiKey: $('aiKey').value,
          model: $('aiModel').value,
          allowCache: $('aiAllowCache').checked,
          timeoutMs: Number.isFinite(aiTimeoutSeconds) && aiTimeoutSeconds > 0
            ? Math.round(aiTimeoutSeconds * 1000)
            : DEFAULTS.sources.ai.timeoutMs
        },
        websites: settings.sources.websites
      },
      style: {
        backgroundColor: $('styleBgColor').value,
        backgroundOpacity: Number($('styleOpacity').value) / 100,
        textColor: $('styleTextColor').value,
        borderColor: $('styleBorderColor').value,
        borderWidth: Number($('styleBorderWidth').value),
        fontSize: Number($('styleFontSize').value)
      }
    }, DEFAULTS);
  }

  function fillForm() {
    $('enabled').checked = settings.enabled;
    document.querySelectorAll('input[name="mode"]').forEach((input) => {
      input.checked = input.value === settings.mode;
    });
    $('hoverEnabled').checked = settings.hover.enabled;
    $('hoverTrigger').value = settings.hover.trigger;
    $('hoverModifier').value = settings.hover.modifier;
    $('hoverDelay').value = String(Number((settings.hover.delayMs / 1000).toFixed(3)));
    $('selectionEnabled').checked = settings.selection.enabled;

    $('aiForAcademicWord').checked = settings.aiFor.academicWord;
    $('aiForAcademicSelection').checked = settings.aiFor.academicSelection;
    $('aiForReadingSelection').checked = settings.aiFor.readingSelection;

    $('aiEndpoint').value = settings.sources.ai.endpoint;
    $('aiKey').value = settings.sources.ai.apiKey;
    $('aiModel').value = settings.sources.ai.model;
    $('aiAllowCache').checked = settings.sources.ai.allowCache;
    $('aiTimeout').value = String(Number((settings.sources.ai.timeoutMs / 1000).toFixed(2)));
    $('aiKey').type = 'password';
    $('aiKeyToggle').textContent = '显示';
    setTestResult($('aiTestResult'), '', '');

    $('styleBgColor').value = settings.style.backgroundColor;
    $('styleOpacity').value = String(Math.round(settings.style.backgroundOpacity * 100));
    $('styleTextColor').value = settings.style.textColor;
    $('styleBorderColor').value = settings.style.borderColor;
    $('styleBorderWidth').value = String(settings.style.borderWidth);
    $('styleFontSize').value = String(settings.style.fontSize);

    renderOrder();
    renderWebsites();
    updatePreview();
  }

  function hexToRgba(hex, alpha) {
    const value = hex.replace('#', '');
    return 'rgba(' + parseInt(value.slice(0, 2), 16) + ', ' + parseInt(value.slice(2, 4), 16) + ', ' + parseInt(value.slice(4, 6), 16) + ', ' + alpha + ')';
  }

  function updatePreview() {
    const style = {
      backgroundColor: $('styleBgColor').value,
      backgroundOpacity: Number($('styleOpacity').value) / 100,
      textColor: $('styleTextColor').value,
      borderColor: $('styleBorderColor').value,
      borderWidth: Number($('styleBorderWidth').value),
      fontSize: Number($('styleFontSize').value)
    };
    $('styleBgColorText').textContent = style.backgroundColor;
    $('styleOpacityText').textContent = Math.round(style.backgroundOpacity * 100) + '%';
    $('styleTextColorText').textContent = style.textColor;
    $('styleBorderColorText').textContent = style.borderColor;
    $('styleBorderWidthText').textContent = style.borderWidth + ' px';
    $('styleFontSizeText').textContent = style.fontSize + ' px';
    ['previewReading', 'previewAcademic'].forEach((id) => {
      const el = $(id);
      el.style.backgroundColor = hexToRgba(style.backgroundColor, style.backgroundOpacity);
      el.style.color = style.textColor;
      el.style.borderColor = style.borderColor;
      el.style.borderWidth = style.borderWidth + 'px';
      el.style.fontSize = style.fontSize + 'px';
    });
    $('hoverModifier').disabled = $('hoverTrigger').value !== 'modifier';
  }

  function setTestResult(element, message, state) {
    element.textContent = message;
    element.classList.toggle('ok', state === 'ok');
    element.classList.toggle('fail', state === 'fail');
  }

  async function loadDictInfo() {
    const el = $('dictInfo');
    try {
      const response = await fetch(chrome.runtime.getURL('dict/meta.json'));
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const meta = await response.json();
      const title = document.createElement('strong');
      title.textContent = 'ECDICT 基础词库';
      const count = document.createElement('span');
      count.textContent = Number(meta.entryCount).toLocaleString('zh-CN') + ' 条有译文的词条';
      const pill = document.createElement('span');
      pill.className = 'dict-pill';
      pill.textContent = '本地优先';
      const license = document.createElement('span');
      license.textContent = 'MIT 许可 · 通用英汉词典，专业术语可能缺义项';
      el.replaceChildren(title, count, pill, license);
    } catch (error) {
      el.textContent = '本地词典信息读取失败：' + (error.message || error);
    }
  }

  async function runProviderTest(provider, card) {
    const resultEl = card.querySelector('.test-result');
    const button = card.querySelector('[data-act="test"]');
    const normalized = Core.normalizeWebsite(provider, 0);
    const problems = Core.validateWebsiteProvider(normalized);
    if (problems.length) {
      setTestResult(resultEl, '配置不完整：' + problems.join('；'), 'fail');
      return;
    }
    button.disabled = true;
    setTestResult(resultEl, '正在请求 “Knowledge is power.” …', '');
    try {
      const response = await chrome.runtime.sendMessage({ type: 'qt-test-website', payload: { provider: normalized } });
      if (response && response.ok) {
        setTestResult(resultEl, '测试成功 · ' + formatMs(response.latencyMs) + ' · 译文：' + response.translation, 'ok');
      } else {
        setTestResult(resultEl, '测试失败：' + ((response && response.error && response.error.message) || '没有返回'), 'fail');
      }
    } catch (error) {
      setTestResult(resultEl, '测试失败：' + (error.message || error), 'fail');
    } finally {
      button.disabled = false;
    }
  }

  function validateWebsites() {
    for (const provider of settings.sources.websites) {
      if (!provider.enabled) continue;
      const problems = Core.validateWebsiteProvider(provider);
      if (problems.length) return provider.name + '：' + problems[0];
    }
    return '';
  }

  async function saveSettings() {
    if (saving) return;
    const next = readForm();
    const problem = validateWebsites();
    if (problem) {
      showToast('还没有保存：' + problem, true);
      return;
    }
    saving = true;
    $('saveTop').disabled = true;
    $('saveBottom').disabled = true;
    try {
      await chrome.storage.local.set({ [STORAGE_KEY]: next });
      settings = next;
      dirty = false;
      $('dirtyBadge').hidden = true;
      fillForm();
      showToast('设置已保存，立即生效。');
    } catch (error) {
      showToast('保存失败：' + (error.message || error), true);
    } finally {
      saving = false;
      $('saveTop').disabled = false;
      $('saveBottom').disabled = false;
    }
  }

  function bindEvents() {
    $('saveTop').addEventListener('click', saveSettings);
    $('saveBottom').addEventListener('click', saveSettings);

    $('resetAll').addEventListener('click', async () => {
      if (!window.confirm('恢复全部默认设置？当前 AI 密钥和自定义网站源也会被清除。')) return;
      settings = Core.normalizeSettings({}, DEFAULTS);
      await chrome.storage.local.set({ [STORAGE_KEY]: settings });
      dirty = false;
      $('dirtyBadge').hidden = true;
      fillForm();
      showToast('已恢复默认设置。');
    });

    document.addEventListener('input', (event) => {
      if (!event.target.closest('#websiteList')) markDirty();
      updatePreview();
    });
    document.addEventListener('change', () => {
      updatePreview();
      markDirty();
    });

    $('orderList').addEventListener('click', (event) => {
      const button = event.target.closest('button[data-dir]');
      if (!button) return;
      const index = Array.from($('orderList').children).indexOf(button.closest('.order-row'));
      const target = button.dataset.dir === 'up' ? index - 1 : index + 1;
      if (index < 0 || target < 0 || target >= settings.sourceOrder.length) return;
      const order = settings.sourceOrder.slice();
      [order[index], order[target]] = [order[target], order[index]];
      settings.sourceOrder = order;
      renderOrder();
      markDirty();
    });

    $('websiteList').addEventListener('input', (event) => {
      const card = event.target.closest('.provider-card');
      const field = event.target.dataset.field;
      if (!card || !field) return;
      const provider = findProvider(card.dataset.id);
      if (!provider) return;
      if (event.target.type === 'checkbox') provider[field] = event.target.checked;
      else if (field === 'timeoutMs') provider[field] = Number(event.target.value);
      else provider[field] = event.target.value;
      markDirty();
    });

    $('websiteList').addEventListener('click', (event) => {
      const button = event.target.closest('button[data-act]');
      if (!button) return;
      const card = button.closest('.provider-card');
      const id = card.dataset.id;
      const index = settings.sources.websites.findIndex((item) => item.id === id);
      if (index < 0) return;
      const provider = settings.sources.websites[index];
      const action = button.dataset.act;
      if (action === 'delete') {
        settings.sources.websites.splice(index, 1);
        renderWebsites();
        markDirty();
      } else if (action === 'up' || action === 'down') {
        const target = action === 'up' ? index - 1 : index + 1;
        if (target < 0 || target >= settings.sources.websites.length) return;
        [settings.sources.websites[index], settings.sources.websites[target]] = [settings.sources.websites[target], settings.sources.websites[index]];
        renderWebsites();
        markDirty();
      } else if (action === 'test') {
        runProviderTest(provider, card);
      }
    });

    $('addWebsite').addEventListener('click', () => {
      const provider = Core.normalizeWebsite({
        id: makeId(),
        name: '网站源 ' + (settings.sources.websites.length + 1),
        enabled: true,
        method: 'GET',
        url: '',
        headers: '{}',
        body: '',
        responsePath: '',
        allowCache: false,
        timeoutMs: 8000
      }, settings.sources.websites.length);
      settings.sources.websites.push(provider);
      renderWebsites();
      markDirty();
      const cards = $('websiteList').querySelectorAll('.provider-card');
      const last = cards[cards.length - 1];
      if (last) last.querySelector('[data-field="url"]').focus();
    });

    $('addGoogle').addEventListener('click', () => {
      const provider = Core.normalizeWebsite({
        ...QT_GOOGLE_SAMPLE,
        id: makeId(),
        name: settings.sources.websites.some((item) => item.name === QT_GOOGLE_SAMPLE.name)
          ? QT_GOOGLE_SAMPLE.name + ' ' + (settings.sources.websites.length + 1)
          : QT_GOOGLE_SAMPLE.name
      }, settings.sources.websites.length);
      settings.sources.websites.push(provider);
      renderWebsites();
      markDirty();
    });

    $('aiKeyToggle').addEventListener('click', () => {
      const input = $('aiKey');
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      $('aiKeyToggle').textContent = reveal ? '隐藏' : '显示';
    });

    $('testAI').addEventListener('click', async () => {
      const button = $('testAI');
      const resultEl = $('aiTestResult');
      const ai = readForm().sources.ai;
      button.disabled = true;
      setTestResult(resultEl, '正在测试：上下文中的 “abandon” …', '');
      try {
        const response = await chrome.runtime.sendMessage({ type: 'qt-test-ai', payload: { ai } });
        if (response && response.ok) {
          setTestResult(resultEl, 'AI 可用 · ' + formatMs(response.latencyMs) + ' · 测试译文：' + response.translation, 'ok');
        } else {
          setTestResult(resultEl, 'AI 测试失败：' + ((response && response.error && response.error.message) || '没有返回'), 'fail');
        }
      } catch (error) {
        setTestResult(resultEl, 'AI 测试失败：' + (error.message || error), 'fail');
      } finally {
        button.disabled = false;
      }
    });

    window.addEventListener('beforeunload', (event) => {
      if (!dirty) return;
      event.preventDefault();
      event.returnValue = '';
    });
  }

  async function init() {
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      settings = Core.normalizeSettings(stored[STORAGE_KEY], DEFAULTS);
      fillForm();
      bindEvents();
      loadDictInfo();
    } catch (error) {
      showToast('设置页初始化失败：' + (error.message || error), true);
    }
  }

  init();
})();
