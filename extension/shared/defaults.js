(function (root) {
  'use strict';

  const QT_STORAGE_KEY = 'qtSettings';
  const QT_DEFAULTS = {
    enabled: true,
    mode: 'reading',
    hover: {
      enabled: true,
      trigger: 'always',
      modifier: 'ctrl',
      delayMs: 300
    },
    selection: {
      enabled: true
    },
    // 全局来源顺序；每个操作再决定自己的可用来源。
    sourceOrder: ['local', 'website', 'ai'],
    // AI 只在这一操作被显式允许时参与；阅读悬停单词固定走 AI，不在此列。
    aiFor: {
      academicWord: false,
      academicSelection: false,
      readingSelection: false
    },
    sources: {
      ai: {
        endpoint: '',
        apiKey: '',
        model: '',
        allowCache: true,
        timeoutMs: 20000
      },
      websites: []
    },
    style: {
      backgroundColor: '#1f2126',
      backgroundOpacity: 0.94,
      textColor: '#f5f5f4',
      borderColor: '#a8a29e',
      borderWidth: 1,
      fontSize: 16
    }
  };

  const QT_GOOGLE_SAMPLE = {
    name: 'Google 网页接口示例',
    enabled: true,
    method: 'GET',
    url: 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q={text}',
    headers: '{}',
    body: '',
    responsePath: '0[*][0]',
    allowCache: false,
    timeoutMs: 8000
  };

  if (typeof module === 'object' && module.exports) {
    module.exports = { QT_STORAGE_KEY, QT_DEFAULTS, QT_GOOGLE_SAMPLE };
  } else {
    root.QT_STORAGE_KEY = QT_STORAGE_KEY;
    root.QT_DEFAULTS = QT_DEFAULTS;
    root.QT_GOOGLE_SAMPLE = QT_GOOGLE_SAMPLE;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
