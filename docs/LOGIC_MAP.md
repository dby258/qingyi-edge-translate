# 轻译逻辑图

当前会话没有可用的 `relatum_logic_map` 工具，这里用 Mermaid 记录等价的模块关系、数据流与关键决策。

## 模块关系

```mermaid
flowchart LR
  subgraph UI["设置与切换"]
    OPT["options.js 设置页"]
    POP["popup.js 弹窗"]
    DEF["shared/defaults.js"]
  end

  subgraph Page["网页内容脚本 content.js"]
    DETECT["取词 / 取句 / 取选区"]
    MODE{"模式与手势"}
    CACHE["页面内 Map 缓存\nkey=操作+原文+所在句"]
    CARD["单一 Shadow DOM 卡片\nTimes New Roman + 宋体"]
  end

  subgraph BG["后台 service worker background.js"]
    ORDER["resolveSourceOrder\n全局顺序 × 操作权限"]
    LOCAL["本地词典\nFNV-1a → 256 个 JSON 分片"]
    WEB["网站模板\nGET/POST + 路径取值"]
    AI["AI Chat Completions"]
  end

  STORE[("chrome.storage.local")]
  SHARDS[("extension/dict/*.json")]
  WEBEXT["用户指定网站接口"]
  AIEXT["用户指定 AI 接口"]

  OPT -->|保存| STORE
  POP -->|启用/模式| STORE
  STORE -->|storage.onChanged| DETECT
  DETECT --> MODE
  MODE -->|"readingWord：固定 AI"| CACHE
  MODE -->|"其他操作"| CACHE
  CACHE -->|未命中| ORDER
  ORDER --> LOCAL
  ORDER --> WEB
  ORDER --> AI
  LOCAL --> SHARDS
  WEB --> WEBEXT
  AI --> AIEXT
  LOCAL --> CARD
  WEB --> CARD
  AI --> CARD
  DEF --> OPT
  DEF --> POP
  DEF --> BG
```

## 一次请求的数据流

```mermaid
sequenceDiagram
  actor U as 用户
  participant P as content.js
  participant S as chrome.storage.local
  participant B as background.js
  participant D as 本地词典分片
  participant W as 网站源
  participant A as AI

  U->>P: 悬停单词／松开鼠标完成划选
  P->>P: 得到原文、所在句（AI 用）、锚点
  alt 本页缓存命中且来源允许缓存
    P-->>U: 立即显示卡片
  else 未命中
    P->>B: qt-translate {action,text,context}
    B->>S: 读取设置
    alt readingWord
      B->>A: 单词 + 本句 → 语境义
    else academicWord
      B->>D: 查本地
      alt 未命中或本地排在后面
        B->>W: 尝试已启用网站
        opt AI 已勾选且顺序轮到 AI
          B->>A: 词性词义
        end
      end
    else 划选
      B->>W: 直接翻译整个选区
      opt 勾选 AI 且顺序轮到 AI
        B->>A: 结合所在句，翻译整个选区
      end
    end
    B-->>P: {text, sourceType, cacheable} 或错误
    opt cacheable
      P->>P: 写入本页 LRU（上限 240）
    end
    P-->>U: 更新同一张卡片
  end
```

## 关键决策与取舍

| 决策 | 原因 |
|---|---|
| 阅读悬停固定 AI，其他操作 AI 需显式允许 | 语境义需要理解整句；用户要求 AI 不默认兜底 |
| 全局顺序可调，但按操作过滤可用来源 | 一个顺序满足偏好；本地词典不误用于句子翻译，划选不使用本地词义 |
| 请求先发、延迟只管显示 | 把模型/网络等待与用户设置的悬停等待重叠，降低感知延迟 |
| 只缓存已请求过的内容，不做全页预翻译 | 大量未使用词会浪费调用、触限流；内存不是首要问题 |
| 缓存仅页面内存、按 provider 开关 | 不长期留存原文，尊重源条款；设置改变自动清空 |
| 词典分片并按需加载 | 普通 JSON 约 36.6 MB，但每页无需加载全书；一次最多保留 16 片；不用 gzip 是为了通过 Edge 商店的嵌套压缩包校验 |
| 本地、网站、AI 只返回首个成功结果 | 避免把多来源不同义项混在一张卡片里误导阅读 |
| 外观只能调列出项，字体和圆角固定 | 用户明确要求；透明度只作用于背景以保可读性 |
| 静态网站模板，不做任意签名代码 | 第一版轻量、安全、可编辑；复杂认证留给适配器 |
