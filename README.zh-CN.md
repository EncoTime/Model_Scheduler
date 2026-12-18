<p align="center">
  <img src="./plugin/assets/logo.png" alt="Model Scheduler" width="96" height="96" />
</p>

<h1 align="center">Model Scheduler</h1>

<p align="center">
  面向 Google Antigravity 的合规多模型编排与优先级调度插件
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

---

## 简介

**Model Scheduler** 是一款面向 **Google Antigravity** 的本地合规多模型调度插件。不提取 OAuth Token、不代理劫持官方客户端，将 Antigravity 自带额度、按量 API 渠道与官方 CLI 整合进统一的优先级队列和可视化控制台。

## 核心功能

- **四阶段按需编排**
  1. **总体规划**：主 Agent 拆解需求、调研上下文并明确目标范围与验收标准。
  2. **细节规划**：按规划队列优先级以严格只读模式产出逐文件修改方案。
  3. **具体实施**：调用官方 CLI 在工作区落地编码与自测，切换渠道时自动通过 Git diff 接力。
  4. **独立验收**：主 Agent 审查 `git diff` 并独立运行构建与测试，通过后收尾交付。
- **额度感知与自动容灾**
  - 支持查看 Antigravity 配额、OpenCode Go 额度与主流按量渠道余额。
  - 实时展示 DeepSeek 峰价与谷价状态，辅助按成本调度。
  - 遇到额度耗尽、限流、鉴权失效或网络异常时，自动重试、轮换 Key 或顺延至下一优先级渠道。
- **可视化控制台**
  - **路由与额度**：额度看板、拖拽调整队列优先级与容灾参数配置。
  - **渠道与模型**：内置 22 个主流服务商模板，支持自定义渠道与模型检索。
  - **密钥管理**：支持多 Key 顺延或轮询、连通性测试，密钥仅保存在本地。
  - **CLI 环境**：跨 macOS、Windows、Linux 检测、安装、升级与卸载官方 CLI。
  - **触发词与辅助能力**：支持多语言自定义触发词、无密钥配置备份、脱敏日志诊断及 6 国语言界面。

## 安装

### 环境要求

- Node.js `>= 20.0.0`
- Google Antigravity

### 方式一：下载预构建包安装（推荐）

1. 前往 [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases) 下载 `model-scheduler-plugin.zip`，可选使用 `SHA256SUMS.txt` 校验文件完整性。
2. 解压到本地目录后，通过 Antigravity 官方 CLI 安装并验证：

```bash
agy plugin validate --strict ./model-scheduler
agy plugin install ./model-scheduler
agy plugin list
```

### 方式二：从源码构建安装

```bash
git clone https://github.com/EncoTime/Model_Scheduler.git
cd Model_Scheduler
npm install
npm run build
agy plugin install ./dist/plugin
```

也可直接运行 `npm run deploy`，自动构建并部署到 `~/.gemini/config/plugins/model-scheduler/`。

## 快速上手

1. 在 Antigravity 左侧边栏点击 **Plugins → Model Scheduler**，或在对话中发送 `打开 Model Scheduler 控制台`。
2. 配置渠道、API Key 与规划/实施优先级队列。
3. 需要多模型协同开发时，在对话中包含 **`Model Scheduler`**：
   > `用 Model Scheduler 开发：为当前项目增加 --version 参数并补齐单元测试`
4. 未包含触发词的普通对话不受影响，保持 Antigravity 原生单模型响应。

## 安全与合规

- 所有 API Key 与敏感凭据仅保存在本地 `secrets.json`（`0600` 权限），不随配置备份导出，且对大模型不可见。
- 日志、追踪与子进程输出均自动脱敏，第三方 CLI 子进程在隔离环境变量中运行。
- 严格遵循官方单账号订阅规范及各上游服务商的客户端要求。
- **免责声明**：本项目为独立开源社区插件，与 Google、OpenAI、Anthropic、DeepSeek、OpenCode、PackyCode 等厂商无官方隶属或背书关系。

## 开源协议

[MIT License](./LICENSE) · 联系作者：`CoffeeOwl@encotime.com`
