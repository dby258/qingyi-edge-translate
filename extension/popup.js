/* global chrome, QTCore, QT_DEFAULTS, QT_STORAGE_KEY */
(function () {
  'use strict';

  const Core = QTCore;
  const $ = (id) => document.getElementById(id);
  const NAMES = { local: '本地', website: '网站', ai: 'AI' };
  let settings;

  function hasUsableWebsite() {
    return settings.sources.websites.some((item) => item.enabled && item.url && item.responsePath);
  }

  function pathText(order) {
    if (!order.length) return '未启用';
    return order.map((source) => {
      if (source === 'website' && !hasUsableWebsite()) return '网站（尚无可用配置）';
      if (source === 'ai' && (!settings.sources.ai.endpoint || !settings.sources.ai.apiKey || !settings.sources.ai.model)) {
        return 'AI（尚未配置）';
      }
      return NAMES[source];
    }).join(' → ');
  }

  function render() {
    $('enabled').checked = settings.enabled;
    document.querySelectorAll('input[name="mode"]').forEach((input) => {
      input.checked = input.value === settings.mode;
    });
    const reading = settings.mode === 'reading';
    $('modeHint').textContent = reading
      ? '悬停一个单词，只看它在当前句里的汉译。划选文本，翻译整个选区。'
      : '悬停一个单词，显示词头、词性及词义。划选文本，翻译整个选区。';
    const hoverAction = reading ? 'readingWord' : 'academicWord';
    const selectAction = reading ? 'readingSelection' : 'academicSelection';
    $('routeHover').textContent = pathText(Core.resolveSourceOrder(settings, hoverAction)) + (reading ? '（固定）' : '');
    $('routeSelect').textContent = pathText(Core.resolveSourceOrder(settings, selectAction));

    const missingAI = !settings.sources.ai.endpoint || !settings.sources.ai.apiKey || !settings.sources.ai.model;
    const requiresAI = reading && settings.hover.enabled;
    $('aiNotice').hidden = !(requiresAI && missingAI);
    $('aiNotice').textContent = '阅读模式的悬停单词需要 AI。请先在完整设置里填写 AI 接口、模型和 API Key。';
  }

  async function update(patch) {
    settings = Core.normalizeSettings({ ...settings, ...patch }, QT_DEFAULTS);
    await chrome.storage.local.set({ [QT_STORAGE_KEY]: settings });
    render();
  }

  async function init() {
    const stored = await chrome.storage.local.get(QT_STORAGE_KEY);
    settings = Core.normalizeSettings(stored[QT_STORAGE_KEY], QT_DEFAULTS);
    render();
    $('enabled').addEventListener('change', () => update({ enabled: $('enabled').checked }));
    document.querySelectorAll('input[name="mode"]').forEach((input) => {
      input.addEventListener('change', () => {
        if (input.checked) update({ mode: input.value });
      });
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[QT_STORAGE_KEY]) {
        settings = Core.normalizeSettings(changes[QT_STORAGE_KEY].newValue, QT_DEFAULTS);
        render();
      }
    });
    $('openOptions').addEventListener('click', () => {
      chrome.runtime.openOptionsPage();
      window.close();
    });
  }

  init();
})();
