/* global importScripts, chrome, QTCore, QT_DEFAULTS, QT_STORAGE_KEY */
'use strict';

importScripts('shared/core.js', 'shared/defaults.js');

const Core = QTCore;
const SHARD_CACHE_LIMIT = 16;
const shardCache = new Map();
let metaPromise = null;

async function getSettings() {
  const stored = await chrome.storage.local.get(QT_STORAGE_KEY);
  return Core.normalizeSettings(stored[QT_STORAGE_KEY], QT_DEFAULTS);
}

function errorResult(code, message) {
  return { ok: false, error: { code, message } };
}

function failureMessage(error) {
  if (!error) return '未知错误';
  return String(error.message || error).replace(/\s+/g, ' ').slice(0, 260);
}

async function getDictionaryMeta() {
  if (!metaPromise) {
    metaPromise = fetch(chrome.runtime.getURL('dict/meta.json'))
      .then((response) => {
        if (!response.ok) throw new Error('词典元数据读取失败：HTTP ' + response.status);
        return response.json();
      })
      .catch((error) => {
        metaPromise = null;
        throw error;
      });
  }
  return metaPromise;
}

async function getShard(shardId) {
  if (shardCache.has(shardId)) {
    const value = shardCache.get(shardId);
    shardCache.delete(shardId);
    shardCache.set(shardId, value);
    return value;
  }
  const filename = String(shardId).padStart(2, '0') + '.json.gz';
  const response = await fetch(chrome.runtime.getURL('dict/' + filename));
  if (!response.ok) throw new Error('本地词典分片读取失败：HTTP ' + response.status);
  let text;
  try {
    const decompressed = response.body.pipeThrough(new DecompressionStream('gzip'));
    text = await new Response(decompressed).text();
  } catch (error) {
    throw new Error('本地词典分片解压失败：' + failureMessage(error));
  }
  const value = JSON.parse(text);
  shardCache.set(shardId, value);
  while (shardCache.size > SHARD_CACHE_LIMIT) {
    shardCache.delete(shardCache.keys().next().value);
  }
  return value;
}

async function lookupLocal(word) {
  const meta = await getDictionaryMeta();
  for (const key of Core.candidateLookupKeys(word)) {
    const shardId = Core.shardIdForWord(key, meta.chunkCount);
    const shard = await getShard(shardId);
    if (Object.prototype.hasOwnProperty.call(shard, key)) {
      return { text: shard[key], key };
    }
  }
  return null;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      credentials: 'omit',
      cache: 'no-store'
    });
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error('请求超时（' + Math.round(timeoutMs / 1000) + ' 秒）');
    }
    throw new Error('网络请求失败：' + failureMessage(error));
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonResponse(response) {
  const raw = await response.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch (_) {
    const snippet = raw.replace(/\s+/g, ' ').slice(0, 100);
    throw new Error('响应不是有效 JSON' + (snippet ? '：' + snippet : ''));
  }
  if (!response.ok) {
    const detail = data && data.error && (data.error.message || data.error.msg || data.error.code);
    throw new Error('HTTP ' + response.status + (detail ? '：' + String(detail).slice(0, 160) : ''));
  }
  return data;
}

async function callWebsite(provider, text) {
  const request = Core.buildWebsiteRequest(provider, text);
  const response = await fetchWithTimeout(
    request.url,
    { method: request.method, headers: request.headers, body: request.body },
    provider.timeoutMs || 8000
  );
  const data = await readJsonResponse(response);
  return Core.extractTranslatedText(data, provider.responsePath);
}

function validateAI(ai) {
  const missing = [];
  if (!ai.endpoint) missing.push('接口地址');
  if (!ai.apiKey) missing.push('API Key');
  if (!ai.model) missing.push('模型');
  if (missing.length) return 'AI 翻译源未配置完整（缺少：' + missing.join('、') + '）';
  try {
    const url = new URL(ai.endpoint);
    if (!['http:', 'https:'].includes(url.protocol)) return 'AI 接口地址只支持 http/https';
  } catch (_) {
    return 'AI 接口地址不是有效 URL';
  }
  return '';
}

function chatCompletionsUrl(endpoint) {
  const trimmed = endpoint.trim().replace(/\/+$/, '');
  return /\/chat\/completions$/i.test(trimmed) ? trimmed : trimmed + '/chat/completions';
}

function extractChatContent(data) {
  const message = data && data.choices && data.choices[0] && data.choices[0].message;
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

async function callAI(ai, prompt) {
  const response = await fetchWithTimeout(
    chatCompletionsUrl(ai.endpoint),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + ai.apiKey
      },
      body: JSON.stringify({
        model: ai.model,
        messages: prompt.messages,
        max_tokens: prompt.maxTokens,
        stream: false
      })
    },
    ai.timeoutMs || 20000
  );
  const data = await readJsonResponse(response);
  const text = Core.cleanModelText(extractChatContent(data));
  if (!text) throw new Error('AI 返回了空结果');
  return text;
}

async function translate(payload) {
  const action = payload && payload.action;
  const text = String((payload && payload.text) || '').trim();
  const context = String((payload && payload.context) || '').trim().slice(0, 4000);
  if (!Core.ACTIONS.includes(action)) return errorResult('BAD_ACTION', '未知的翻译操作');
  if (!text) return errorResult('EMPTY_TEXT', '没有可翻译的文本');

  let settings;
  try {
    settings = await getSettings();
  } catch (error) {
    return errorResult('SETTINGS_ERROR', '读取设置失败：' + failureMessage(error));
  }
  if (!settings.enabled) return errorResult('DISABLED', '扩展已停用');

  const order = Core.resolveSourceOrder(settings, action);
  const failures = [];

  for (const source of order) {
    if (source === 'local') {
      try {
        const entry = await lookupLocal(text);
        if (entry) {
          return {
            ok: true,
            text: entry.text,
            sourceType: 'local',
            sourceName: 'ECDICT 本地词典',
            cacheable: true
          };
        }
        failures.push('本地词典未收录');
      } catch (error) {
        failures.push('本地词典查询失败：' + failureMessage(error));
      }
      continue;
    }

    if (source === 'website') {
      const providers = settings.sources.websites.filter((provider) => provider.enabled);
      if (!providers.length) {
        failures.push('未配置启用的网站翻译源');
        continue;
      }
      for (const provider of providers) {
        const validation = Core.validateWebsiteProvider(provider);
        if (validation.length) {
          failures.push(provider.name + ' 配置有误：' + validation[0]);
          continue;
        }
        try {
          const translated = await callWebsite(provider, text);
          return {
            ok: true,
            text: translated,
            sourceType: 'website',
            sourceName: provider.name,
            cacheable: Boolean(provider.allowCache)
          };
        } catch (error) {
          failures.push(provider.name + '：' + failureMessage(error));
        }
      }
      continue;
    }

    if (source === 'ai') {
      const aiProblem = validateAI(settings.sources.ai);
      if (aiProblem) {
        failures.push(aiProblem);
        continue;
      }
      try {
        const prompt = Core.buildAIMessages(action, { text, context });
        const translated = await callAI(settings.sources.ai, prompt);
        return {
          ok: true,
          text: translated,
          sourceType: 'ai',
          sourceName: 'AI · ' + settings.sources.ai.model,
          cacheable: Boolean(settings.sources.ai.allowCache)
        };
      } catch (error) {
        failures.push('AI：' + failureMessage(error));
      }
    }
  }

  let prefix = '没有可用的翻译来源';
  if (action === 'readingWord') prefix = '阅读模式悬停单词需要 AI 翻译';
  const detail = failures.length ? '（' + failures.join('；') + '）' : '';
  return errorResult('NO_RESULT', prefix + detail);
}

async function testWebsite(payload) {
  const provider = Core.normalizeWebsite(payload && payload.provider, 0);
  const errors = Core.validateWebsiteProvider(provider);
  if (errors.length) return errorResult('BAD_CONFIG', errors.join('；'));
  const started = Date.now();
  try {
    const translation = await callWebsite(provider, 'Knowledge is power.');
    return { ok: true, translation, latencyMs: Date.now() - started, sourceName: provider.name };
  } catch (error) {
    return errorResult('TEST_FAILED', failureMessage(error));
  }
}

async function testAI(payload) {
  const ai = Core.normalizeSettings(
    { sources: { ai: payload && payload.ai } },
    QT_DEFAULTS
  ).sources.ai;
  const problem = validateAI(ai);
  if (problem) return errorResult('BAD_CONFIG', problem);
  const started = Date.now();
  try {
    const prompt = Core.buildAIMessages('readingWord', {
      text: 'abandon',
      context: 'They had to abandon the plan because it was too expensive.'
    });
    const translation = await callAI(ai, prompt);
    return { ok: true, translation, latencyMs: Date.now() - started, sourceName: ai.model };
  } catch (error) {
    return errorResult('TEST_FAILED', failureMessage(error));
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return undefined;
  let task;
  if (message.type === 'qt-translate') task = translate(message.payload);
  else if (message.type === 'qt-test-website') task = testWebsite(message.payload);
  else if (message.type === 'qt-test-ai') task = testAI(message.payload);
  else return undefined;

  task
    .then(sendResponse)
    .catch((error) => sendResponse(errorResult('INTERNAL', failureMessage(error))));
  return true;
});
