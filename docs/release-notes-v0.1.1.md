# 轻译 v0.1.1 · 首个公开版本

**由 `deepseek-flash` 在 DSH（DeepSeek Harness）上完成实现、界面设计、测试与文档。**

轻译是一个极简的 Edge 英汉翻译扩展：阅读时给出单词在当前句里的语义，学术查词时显示词头、词性和词义。

## 主要功能

- 阅读模式：悬停单词由 AI 给出本句语境义；划选文本翻译整个选区。
- 学术模式：悬停单词显示词头、词性、词义；本地 ECDICT 词库优先，划选同样翻译整个选区。
- AI 不默认兜底：阅读悬停固定用 AI，其余操作需显式允许 AI 参与；全局来源顺序可调整。
- 网站直翻：支持自定义 GET/POST 模板、请求头/请求体、`{text}` 占位符和响应取值路径，并附 Google 示例。
- 内置 ECDICT 基础词库（770,238 条有译文词条），256 个压缩分片按需加载，不需要单独下载词库。
- 直接悬停或按住 Ctrl/Alt/Shift 才悬停；可调延迟、背景色和透明度、文字颜色、边框粗细/颜色、字号。
- 界面预览与实际卡片尺寸对齐；外观字体固定 Times New Roman + 宋体，圆角固定。

## 安装

1. 下载本 Release 的 `qingyi-edge-translate-v0.1.1.zip` 并解压。
2. 打开 `edge://extensions`，启用“开发人员模式”。
3. 点击“加载解压缩的扩展”，选择解压后的 `extension` 文件夹。

## 验证

- 核心逻辑与完整词库分片测试 9 项通过。
- 在隔离的 Edge 中通过端到端测试：设置页、弹窗、悬停/划词、来源优先级、AI 显式启用、修饰键悬停、样式即时生效和预览一致性。
- Google 示例网页接口实测可访问；真实 AI 效果取决于你在设置中配置的模型与 Key。

## 许可与来源

- 本项目代码：MIT，见仓库 `LICENSE`。
- 本地词库：[ECDICT](https://github.com/skywind3000/ECDICT)，MIT，许可原文随扩展保留在 `extension/third_party/ECDICT-LICENSE`。
- 相关问题与讨论：<https://github.com/dby258/qingyi-edge-translate/issues>

**SHA-256（压缩包）**：`8781fa862f452f233442edff3184d5c10f94ccd439ee4b4eb0c5c45de505007a`

**相关项目**：[DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) · [DeepSeek](https://www.deepseek.com)
