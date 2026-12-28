<p align="center">
  <img src="./plugin/assets/logo.png" alt="Model Scheduler" width="96" height="96" />
</p>

<h1 align="center">Model Scheduler</h1>

<p align="center">
  一个可视化控制台，把你的内置配额、API 渠道与官方编程 CLI 统一编排——智能分工、自动故障转移、多模型提速，并可选配 Google Colab 算力工作台。
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

---

## 这是什么？

**Model Scheduler** 是一款运行在本地的跨平台多模型调度插件，同时支持 **Google Antigravity** 与 **DeepSeek Harness（`dsh`）**。它帮你把内置账号配额、各家按量 API 以及主流官方编程 CLI（Antigravity、Codex、Claude Code、OpenCode、DeepSeek）整合到同一个优先级队列和可视化控制台中，让不同模型在最擅长的环节协同完成开发任务。

<p align="center">
  <img src="./docs/images/console-routing-zh.png" alt="Model Scheduler 控制台预览 — Google Antigravity" width="100%" />
</p>

## 它能解决什么问题？

- **告别额度见底与中途报错**：在一个看板里随时查看各渠道剩余额度与余额；遇到限流、缺额或服务波动时自动切换备用模型，代码改到一半也能无缝接力。
- **好钢用在刀刃上**：把顶级旗舰模型留给架构设计与最终把关，让响应更快、性价比更高的模型负责细节规划或编码实现，兼顾质量与成本。
- **复杂任务多模型提速**：大需求可拆给多个模型并行处理，也可以让多个模型竞速比快，或同时出方案后择优融合。
- **全图形化管理，免手写配置**：内置 36 套主流服务商预设（并支持自定义渠道），拖拽即可排优先级、一键测 Key、一键安装升级官方 CLI，开箱即用。

## 核心特色

- **清晰的四步协作流**
  1. **需求拆解**：主 Agent 先理清需求、确认改动范围与目标。
  2. **只读出方案**：规划队列里的模型在不改代码的前提下，产出清晰的逐文件修改方案。
  3. **工作区编码**：实施队列里的模型直接在项目里写代码并自测；某个渠道失败时自动切备用渠道继续完成。
  4. **独立验收**：主 Agent 复查全部改动并验证测试通过，再交付结果。
- **4 种灵活调度模式**：随时按需切换 **故障转移**（失败自动切备用）、**多路并发**（大任务分摊提速）、**多模型竞速**（谁快用谁）和 **多模型择优**（对比 2–4 个方案取长补短）。
- **一站式可视化控制台**：
  - **实时额度与余额看板**：统一查看 Antigravity、OpenCode Go、Kimi、MiniMax、DeepSeek、PackyCode 及可选 Google Colab 的剩余额度与余额，每张卡片独立刷新冷却。
  - **拖拽排优先级与思考深度**：自由拖动调整模型顺序、单独设置每个节点的思考强度，支持多把 API Key 自动轮询或顺延。
  - **36 套服务商预设与 CLI 一键装**：覆盖主流国内外与编码套餐渠道（并支持自定义渠道），跨 macOS / Windows / Linux 一键检测、安装和升级官方编程 CLI。
  - **执行追踪、无密钥备份与 6 国语言**：清楚查看每次任务的耗时、模型切换与 Token 消耗；一键导出不含密钥的配置备份（语言偏好保留在本机）；支持在控制台内一键从 GitHub 检查并更新；提供中、英、日、韩、俄、拉丁 6 种界面语言，默认**同步软件语言**（未内置语种默认英文）。
- **贴合日常使用习惯**：
  - 默认按需触发，对话里带上 **`Model Scheduler`** 即启用多模型协作；也可开启 **全局接管**，让编程任务自动调度、日常闲聊问答与纯文档修改保持原样。
  - 切换到 Antigravity 原生 **Orchestrator** 模式时默认自动让位（可按触发模式独立开关），互不冲突。
  - 一次配置，在 Antigravity App、终端 CLI 与 IDE 扩展之间自动互通。图形控制台在 **Antigravity App**（桌面端）中打开，CLI 与 IDE 共享同一份配置执行调度（仅限本地运行，不支持云端 Remote Agents）。

## DeepSeek Harness 版

Model Scheduler 同样原生支持 **DeepSeek Harness（`dsh`）**，在 DeepSeek Harness 内提供一致的可视化路由控制台、额度看板与可选 Google Colab 工作台。

<p align="center">
  <img src="./docs/images/console-dsh-routing-zh.png" alt="Model Scheduler 控制台预览 — DeepSeek Harness" width="100%" />
</p>

- **双内置入口**：支持从 DeepSeek Harness 左侧导航栏打开全页控制台，也支持在会话右侧栏停靠或浮窗伴随面板，并可在插件详情页一键直达。
- **双模式一键切换**：开启 **细节规划与具体实施** 使用完整的四步多模型协作流；关闭后切换为 **直连故障转移网关**，直接在 DeepSeek Harness 对话输入框的模型选择器中暴露 **Auto Failover** 与已配置的第三方模型。
- **内置账号余额置顶与免重启热更**：顶部直接展示已登录的 DeepSeek Harness 账号与 CNY/USD 钱包余额（无账号时自动回退全局 DeepSeek API Key）；内置 SHA-256 校验更新，同时提供可复制的 `dsh plugin` 回退命令。
- **多端配置互通**：一次配置，在 DeepSeek Harness 桌面端、Web 端与无头 CLI 之间无缝共享。

## Google Colab 算力工作台（可选）

需要配合开发流程使用云端 GPU / TPU？随时在 **CLI 环境** 中开启 **Colab** 页签即可使用——默认保持隐藏，不会打扰不需要它的用户。

<p align="center">
  <img src="./docs/images/console-colab-zh.png" alt="Google Colab 工作台 — 运行与执行" width="100%" />
</p>

- **余额实时监控与登录/退出自动同步**：顶部固定概览条实时显示计算单元余额、当前消耗速率与活跃实例数；在终端登录或退出后，控制台会自动检测并同步状态。
- **云端 GPU/TPU 实例管理与代码执行**：支持创建、浏览器打开、复制 SSH、重启内核与停止 CPU、GPU（`T4`、`L4`、`G4`、`A100`、`H100`）及 TPU 实例；可选开启多级硬件自动退级（高峰期抢不到首选显卡时自动顺延），并可直接在控制台运行 Python 代码片段。
- **快捷配置组与 AI 辅助配置**：将对话关键词绑定到固定的显卡/TPU 规格、持久会话与输出设置，提到关键词即可自动按预设调用。点击 **复制 AI 模板** 让 AI 直接帮你生成可导入的 JSON 配置，也支持导入/导出分享，内置重复 ID 与跨组关键词冲突校验。
- **零本地流量直传 Google Drive**：生成的结果直接从 Colab 云端上传到 Google Drive，不占本地带宽与流量；支持使用与 Colab 付费账号**相互独立的 Google 账号**授权 Drive，并在终端完成授权后自动检测就绪。
- **费用与模型权重安全护栏**：支持低余额提醒、空闲提醒与自动停止；停止实例前自动扫描本地大权重文件与未转存产物，防止误删已缓存的大模型权重。

<p align="center">
  <img src="./docs/images/console-colab-presets-zh.png" alt="Google Colab 工作台 — 快捷配置组" width="100%" />
</p>

## 安装

### Google Antigravity

**环境要求：** Node.js `>= 20.0.0`，Google Antigravity（图形控制台需桌面端 App；CLI 与 IDE 共享同一份配置）。

**方式一：一行命令校验安装（推荐）**

macOS / Linux：

```bash
curl -fsSL https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.sh | bash -s -- --platform agy
```

Windows（PowerShell）：

```powershell
& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.ps1"))) -Platform agy
```

**方式二：手动下载预构建包**

1. 前往 [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases) 下载 `model-scheduler-plugin.zip`。
2. 解压到本机 Antigravity 插件目录：
   - **macOS / Linux**：`~/.gemini/config/plugins/model-scheduler/`
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\model-scheduler\`

**方式三：从源码构建部署**

```bash
git clone https://github.com/EncoTime/Model_Scheduler.git
cd Model_Scheduler
npm install
npm run deploy
```

> **提示**：请使用 Releases 中的预构建压缩包（方式一/二）或本地构建产物（方式三），不要直接把仓库链接传给 `agy plugin install`。安装完成后，在 Antigravity 的 **Plugins → Installed** 中确认 **Model Scheduler** 已开启。

### DeepSeek Harness（`dsh`）

**环境要求：** Node.js `>= 24.0.0`，DeepSeek Harness（`dsh`）`>= 0.4.0-rc.1`。

**方式一：一行命令校验安装（推荐）**

macOS / Linux（桌面端请加上 `--profile desktop`）：

```bash
curl -fsSL https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.sh | bash -s -- --platform dsh
```

Windows（PowerShell，桌面端请加上 `-Profile desktop`）：

```powershell
& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.ps1"))) -Platform dsh
```

**方式二：下载发布包直接安装**

前往 [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases) 下载 `dsh-model-scheduler-3.0.0.tgz` 后执行：

```bash
dsh plugin --profile web add ./dsh-model-scheduler-3.0.0.tgz
```

如使用 DeepSeek Harness 桌面端，请将 `--profile web` 替换为 `--profile desktop`。

**方式三：通过自定义插件索引安装（发现页）**

在 DeepSeek Harness 中打开 **插件 → 实验性插件 → 自定义插件索引**，然后进入 **发现 → 添加索引源** 并填入：

```text
https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/adapters/dsh/market/index.json
```

**方式四：从源码打包安装**

```bash
git clone https://github.com/EncoTime/Model_Scheduler.git
cd Model_Scheduler
npm install
npm run pack:dsh
dsh plugin --profile web add ./dist/dsh-model-scheduler-3.0.0.tgz
```

## 快速上手

1. 在 **Antigravity App** 左侧边栏点击 **Plugins → Model Scheduler**（或在 **DeepSeek Harness** 左侧导航栏 / 会话右侧栏打开），也可以在对话里直接说 `打开 Model Scheduler 控制台`。
2. 添加你的模型渠道与 API Key（或复用已登录的官方 CLI），排好「规划」与「实施」的模型顺序。
3. 需要多模型协同开发时，在消息里带上 **`Model Scheduler`** 即可：
   > `用 Model Scheduler 开发：为当前项目增加 --version 参数并补齐单元测试`
4. 如果不想每次都打触发词，可在「触发词」页签开启 **全局接管**——后续实质性编程任务会自动调度，简单问答和纯文档修改仍保持默认单模型。

## 隐私与合规

- **纯本地运行**：插件完全在你的本机运行（不支持云端 Remote Agents）；API Key 仅保存在本地，不随备份导出、日志自动脱敏，且不会暴露给大模型。
- **权限边界清晰**：默认仅在输入触发词时介入（只有手动开启 **全局接管** 才会自动路由）；官方 CLI 的安装与升级操作仅在控制台内手动点击时执行。
- **严格合规**：仅调用你自己的订阅、API Key 与官方 CLI，不提取登录令牌、不共享账号、不劫持官方客户端。可选的 Google Colab 与 Google Drive 功能同样仅使用你本机官方 CLI 的最小权限授权，且不会在备份中保存任何 Google 凭据。
- **免责声明**：本项目为独立社区插件，与 Google、DeepSeek、OpenAI、Anthropic、OpenCode、PackyCode 等厂商无官方隶属或背书关系。

## 许可协议

[Apache-2.0 协议](./LICENSE) · [第三方开源声明](./THIRD_PARTY_NOTICES.md) · 联系作者：`CoffeeOwl@encotime.com`
