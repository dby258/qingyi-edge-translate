'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const extensionDir = path.resolve(__dirname, '..', 'extension');
const Core = require(path.join(extensionDir, 'shared', 'core.js'));
const { QT_DEFAULTS, QT_GOOGLE_SAMPLE } = require(path.join(extensionDir, 'shared', 'defaults.js'));

function freshSettings(overrides) {
  return Core.normalizeSettings(overrides || {}, QT_DEFAULTS);
}

test('默认来源策略：AI 只在固定需要或显式允许时参与', () => {
  const settings = freshSettings();
  assert.deepEqual(Core.resolveSourceOrder(settings, 'readingWord'), ['ai']);
  assert.deepEqual(Core.resolveSourceOrder(settings, 'academicWord'), ['local', 'website']);
  assert.deepEqual(Core.resolveSourceOrder(settings, 'academicSelection'), ['website']);
  assert.deepEqual(Core.resolveSourceOrder(settings, 'readingSelection'), ['website']);
});

test('优先级可调整，AI 可逐操作开启', () => {
  const settings = freshSettings({
    sourceOrder: ['ai', 'website', 'local'],
    aiFor: { academicWord: true, academicSelection: true, readingSelection: false }
  });
  assert.deepEqual(Core.resolveSourceOrder(settings, 'academicWord'), ['ai', 'website', 'local']);
  assert.deepEqual(Core.resolveSourceOrder(settings, 'academicSelection'), ['ai', 'website']);
  assert.deepEqual(Core.resolveSourceOrder(settings, 'readingSelection'), ['website']);
  assert.deepEqual(Core.resolveSourceOrder(settings, 'readingWord'), ['ai']);
});

test('设置归一化：补全顺序、限制外观数值、过滤非法来源', () => {
  const settings = freshSettings({
    enabled: false,
    mode: 'academic',
    hover: { delayMs: -100, trigger: 'modifier', modifier: 'nope' },
    sourceOrder: ['website', 'wat', 'website'],
    sources: { websites: [QT_GOOGLE_SAMPLE] },
    style: { backgroundOpacity: 4, borderWidth: 99, fontSize: 1, textColor: 'red' }
  });
  assert.equal(settings.enabled, false);
  assert.equal(settings.mode, 'academic');
  assert.equal(settings.hover.delayMs, 0);
  assert.equal(settings.hover.modifier, 'ctrl');
  assert.deepEqual(settings.sourceOrder, ['website', 'local', 'ai']);
  assert.equal(settings.sources.websites.length, 1);
  assert.equal(settings.style.backgroundOpacity, 1);
  assert.equal(settings.style.borderWidth, 8);
  assert.equal(settings.style.fontSize, 12);
  assert.equal(settings.style.textColor, QT_DEFAULTS.style.textColor);
});

test('GET 请求：URL 编码、请求头与通配路径拼接', () => {
  const provider = Core.normalizeWebsite(QT_GOOGLE_SAMPLE, 0);
  assert.deepEqual(Core.validateWebsiteProvider(provider), []);
  const request = Core.buildWebsiteRequest(provider, 'A & B "quoted"');
  assert.equal(request.method, 'GET');
  assert.match(request.url, /q=A%20%26%20B%20%22quoted%22/);
  const fakeGoogle = [[['知识就是力量。', 'Knowledge is power.'], ['第二段', 'second']], null, 'en'];
  assert.equal(Core.extractTranslatedText(fakeGoogle, provider.responsePath), '知识就是力量。第二段');
});

test('POST 请求：JSON 占位符注入后仍是合法 JSON，响应取值支持数组下标', () => {
  const provider = Core.normalizeWebsite({
    name: 'POST 示例',
    method: 'POST',
    url: 'https://example.test/translate?from=en',
    headers: '{"X-Test":"qt"}',
    body: '{"q":"{text}","target":"zh","nested":[{"v":"{text}"}]}',
    responsePath: 'data.translations[0].translatedText'
  }, 0);
  assert.deepEqual(Core.validateWebsiteProvider(provider), []);
  const text = 'He said: "Hi"\nnext line & \\';
  const request = Core.buildWebsiteRequest(provider, text);
  assert.equal(request.method, 'POST');
  assert.equal(request.headers['X-Test'], 'qt');
  assert.equal(request.headers['Content-Type'], 'application/json');
  const body = JSON.parse(request.body);
  assert.equal(body.q, text);
  assert.equal(body.nested[0].v, text);
  assert.equal(Core.extractTranslatedText({ data: { translations: [{ translatedText: '你好' }] } }, provider.responsePath), '你好');
});

test('无效网站配置给出明确错误', () => {
  const provider = { name: '', method: 'GET', url: 'not a url', headers: '[]', responsePath: '' };
  const problems = Core.validateWebsiteProvider(provider);
  assert.ok(problems.length >= 3);
  assert.ok(problems.some((message) => message.includes('名称')));
  assert.ok(problems.some((message) => message.includes('{text}')));
  assert.ok(problems.some((message) => message.includes('请求头')));
});

test('AI 提示词按操作区分，并限制输出长度', () => {
  const word = Core.buildAIMessages('readingWord', { text: 'bank', context: 'We sat on the river bank.' });
  assert.match(word.messages[0].content, /最贴切简体中文释义/);
  assert.match(word.messages[1].content, /river bank/);
  assert.equal(word.maxTokens, 160);
  const selection = Core.buildAIMessages('readingSelection', { text: 'a long sentence', context: 'context' });
  assert.match(selection.messages[0].content, /完整翻译/);
  assert.ok(selection.maxTokens >= 240);
  const academic = Core.buildAIMessages('academicWord', { text: 'take', context: '' });
  assert.match(academic.messages[0].content, /词性/);
  assert.doesNotMatch(academic.messages[0].content, /词根拓展/);
});

test('模型输出清理不会改动中文释义', () => {
  assert.equal(Core.cleanModelText('```text\n放弃\n```'), '放弃');
  assert.equal(Core.cleanModelText('"放弃"'), '放弃');
  assert.equal(Core.cleanModelText('放弃'), '放弃');
});

test('分片词典：哈希一致、词条数完整、能找到常见与专业词', () => {
  const dictDir = path.join(extensionDir, 'dict');
  const meta = JSON.parse(fs.readFileSync(path.join(dictDir, 'meta.json'), 'utf8'));
  assert.equal(meta.chunkCount, 256);
  let total = 0;
  for (let i = 0; i < meta.chunkCount; i += 1) {
    const file = path.join(dictDir, String(i).padStart(2, '0') + '.json');
    assert.ok(fs.existsSync(file), '缺少分片 ' + file);
    total += Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).length;
  }
  assert.equal(total, meta.entryCount);
  assert.equal(meta.entryCount, 770238);
  assert.equal(meta.encoding, 'json');
  assert.equal(fs.readdirSync(dictDir).filter((name) => name.endsWith('.gz')).length, 0, '商店包不能包含嵌套压缩文件');
  assert.equal(fs.readdirSync(dictDir).filter((name) => /^\d{2,3}\.json$/.test(name)).length, meta.chunkCount);

  for (const word of ['abandon', 'take', 'taken', 'liquidity', 'mutex', 'coagulation']) {
    const shard = Core.shardIdForWord(word, meta.chunkCount);
    const file = path.join(dictDir, String(shard).padStart(2, '0') + '.json');
    const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(typeof entries[Core.normalizeWordKey(word)], 'string', '找不到词条 ' + word);
  }
  const takeShard = Core.shardIdForWord('take', meta.chunkCount);
  const takeEntries = JSON.parse(fs.readFileSync(path.join(dictDir, String(takeShard).padStart(2, '0') + '.json'), 'utf8'));
  const take = takeEntries.take;
  assert.match(take, /vt\./);
  assert.match(take, /\n/);
  assert.doesNotMatch(take, /\\n/);
  assert.ok(Core.candidateLookupKeys("abandon's").includes('abandon'));
});
