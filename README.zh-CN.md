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

<p align="center">
  <a href="./docs/GUIDE.zh-CN.md"><strong>📖 功能与配置指引</strong></a>
  &nbsp;·&nbsp;
  <a href="./docs/TEMPLATES.zh-CN.md"><strong>🧩 预设与配置模板库</strong></a>
  &nbsp;·&nbsp;
  <a href="#安装">安装</a>
  &nbsp;·&nbsp;
  <a href="#快速上手">快速上手</a>
</p>

---

## 这是什么？

**Model Scheduler** 是一款运行在本地的跨平台多模型调度插件，同时支持 **Google Antigravity**、**DeepSeek Harness**、**OpenCode**、**OpenAI Codex**、**Pi Coding Agent** 与 **Hermes Agent**。它帮你把内置账号配额、各家按量 API 以及主流官方编程 CLI（Antigravity、Codex、OpenCode、DeepSeek、Pi）整合到同一个优先级队列和可视化控制台中，让不同模型在最擅长的环节协同完成开发任务。

<p align="center">
  <img src="./docs/images/console-routing-zh.png" alt="Model Scheduler 控制台预览 — Google Antigravity" width="100%" />
</p>

## 它能解决什么问题？

- **告别额度见底与中途报错**：在一个看板里随时查看各渠道剩余额度与余额；遇到限流、缺额或服务波动时自动切换备用模型，代码改到一半也能无缝接力。
- **好钢用在刀刃上**：把顶级旗舰模型留给架构设计与最终把关，让响应更快、性价比更高的模型负责细节规划或编码实现，兼顾质量与成本。
- **复杂任务多模型提速**：大需求可拆给多个模型并行处理，也可以让多个模型竞速比快，或同时出方案后择优融合。
- **全图形化管理，免手写配置**：内置 33 套主流服务商预设（并支持自定义渠道），拖拽即可排优先级、添加密钥后自动校验余额与模型、一键安装升级官方 CLI，开箱即用。

## 核心特色

打开控制台前两个独立页签 **「额度」** 与 **「路由」**，从状态一览到多模型调度一气呵成：

1. **实时额度与自适应 API 渠道额度看板（「额度」页签）**
   一屏查看 Antigravity、OpenAI Codex、OpenCode Go、DeepSeek Harness、DeepSeek、OpenAI、Kimi、MiniMax 以及可选 Google Colab 的剩余额度与余额，未登录渠道自动隐藏保持清爽；支持拖动调整各卡片顺序。下方 **「API 渠道额度」** 采用规则驱动自适应网格，哪怕接入二三十个 API 渠道也能自动均衡列数、折叠多分组标签、一键筛选异常/低额与即时搜索，并支持二维拖拽排序与 `?` 分布规则说明。

<p align="center">
  <img src="./docs/images/console-quotas-zh.png" alt="Model Scheduler 额度看板 — 实时额度与自适应 API 渠道额度" width="100%" />
</p>

2. **细节规划与具体实施双队列（「路由」页签 · 4 种灵活调度模式）**
   让最合适的模型做最擅长的环节——先在**只读不改代码**的规划阶段理清修改方案，再交给实施队列写代码并自测，最后由主模型独立复核验收。随时按需切换：
   - **故障转移**：首选模型限流或报错时自动顺延备用节点，日常最稳最省额度。
   - **多路并发**：把大任务拆成互不重叠的子任务同时推进，显著提速。
   - **多模型竞速**：同时问多个模型，谁先返回可用方案就用谁。
   - **多模型择优**：同时让 2–4 个模型出方案，取长补短整合成更靠谱的计划。
3. **场景预设与阶段提示词（按需生效、互不串味）**
   不同任务本来就需要不同的“工作习惯”——以前把修 Bug、游戏开发、插件开发的要求全写在一起，不仅啰嗦还会互相干扰。现在你可以同时配置多套专属预设（**默认空白零打扰**）：
   - **说口令或自动识别意图**：设置如 `debug`、`游戏开发`、`插件开发` 等关键词与适用说明，对话命中后只加载对应的那一套要求，其余预设不会占用注意力或额度。
   - **模型不符也会自动兜底**：每套预设可按需勾选偏好的模式或模型；如果导入的预设里写了你本机没配的模型，或者某个模型临时限流，运行时会自动平滑回退到你现有的全局队列继续完成任务，不会报错卡住。
   - **AI 帮你生成与一键自动校准**：点 **复制 AI 模板** 就能让 AI 根据你当前真实配置的模型生成可直接导入的配置；以后换代升级模型了，点 **自动校准** 即可一键自动修复并保存参数（如需让 AI 改写提示词正文，也可在编辑器内复制 AI 校准模板）。
   - **想开箱即用？** 前往 [预设与配置模板库 · 6 套核心通用主包](./docs/TEMPLATES.zh-CN.md#21-一键导入6-套核心通用主包推荐) 一键复制导入即可体验。

<p align="center">
  <img src="./docs/images/console-scenario-presets-zh.png" alt="场景预设与阶段提示词 — 多套预设按需加载与自动兼容检查" width="100%" />
</p>

4. **故障转移保护与断点接力**
   自定义额度保留底线、限流与异常冷却时长、跨渠道切换上限与单渠道密钥重试次数；哪怕写代码写到一半遇到突发报错，也会把已修改的文件无缝交接给备用模型继续完成。
5. **Token 消耗统计看板（「统计」页签 · 8 档时间窗口、会话明细与区间清理）**
   按 **5 分钟 / 15 分钟 / 1 小时 / 6 小时 / 12 小时 / 1 天 / 1 月 / 1 年** 实时查看输入、输出、缓存读取与推理 Token 消耗趋势、服务商与模型占比，以及按会话 ID 分组的逐任务消耗明细（按真实已产生消耗累加，含重试与失败分支）。支持按自定义时间范围预览并清理历史统计数据；在非 Antigravity 平台中支持筛选「全部 / 调度流 / 主对话」来源，在 Antigravity 中出于合规要求仅统计本插件调度的任务并附有清晰提示。

<p align="center">
  <img src="./docs/images/console-stats-zh.png" alt="Token 统计看板 — 多时间窗口趋势、模型分布与会话明细" width="100%" />
</p>

### 一站式可视化控制台

- **33 套服务商预设与三列模型筛选**：覆盖主流国内外大模型与编码套餐（如 DeepSeek、OpenAI、Kimi、MiniMax 等，支持单密钥多分组识别与自定义渠道）；添加 API Key 后自动校验余额与模型；模型列表采用整齐的三列等高卡片，支持按关键词筛选以及 **全选所有模型 / 清除已选择** 一键批量勾选。

<p align="center">
  <img src="./docs/images/console-providers-zh.png" alt="渠道与模型 — 33 套预设、三列等高模型列表与批量勾选" width="100%" />
</p>

- **官方 CLI 一键装、执行追踪与无密钥备份**：支持跨 macOS / Windows / Linux 一键检测、安装和升级官方编程 CLI；在「追踪与诊断」中清楚回放每次任务的场景预设命中情况、模型切换链路与 Token 消耗；一键导出不含密钥的配置备份（界面语言保留在本机）；支持在控制台内一键从 GitHub 检查并更新。
- **6 国语言，贴合日常使用习惯**：提供中、英、日、韩、俄、拉丁 6 种界面语言，默认**同步软件语言**（未内置语种自动显示英文）。默认按需触发（消息带 **`Model Scheduler`** 即启用），也可在「触发词」中开启 **全局接管**；切换到 Antigravity 原生 **Orchestrator** 模式时默认自动让位，互不冲突。
- **多端互通**：一次配置，在 Antigravity App、终端 CLI 与 IDE 扩展之间自动互通。图形控制台在 **Antigravity App**（桌面端）中打开，CLI 与 IDE 共享同一份配置执行调度（仅限本地运行，不支持云端 Remote Agents）。

## DeepSeek Harness 版

Model Scheduler 同样原生支持 **DeepSeek Harness**，在 DeepSeek Harness 内提供一致的可视化路由控制台、额度看板与可选 Google Colab 工作台。

<p align="center">
  <img src="./docs/images/console-dsh-routing-zh.png" alt="Model Scheduler 控制台预览 — DeepSeek Harness" width="100%" />
</p>

- **双内置入口**：支持从 DeepSeek Harness 左侧导航栏打开全页控制台，也支持在会话右侧栏停靠或浮窗伴随面板，并可在插件详情页一键直达。
- **独立双开关自由组合（OpenCode / Codex / Pi / Hermes 同样支持）**：**「细节规划与具体实施」**（四步多模型协作流）与 **「接入主对话模型」**（直连故障转移队列，直接在聊天模型选择器中暴露 **Auto Failover** 与已配置的第三方模型）各自独立开关，既可单开其一，也可双开同时使用；检测到 DeepSeek Harness 原生 **Agent Teams** 会话时自动让位，直连模型层按请求隔离上下文并支持多成员并发调用。
- **内置账号余额置顶与免重启热更**：顶部直接展示已登录的 DeepSeek Harness 账号与 CNY/USD 钱包余额（无账号时自动回退全局 DeepSeek API Key）；内置 SHA-256 校验更新，同时提供可复制的 `dsh plugin` 回退命令。
- **多端配置互通**：一次配置，在 DeepSeek Harness 桌面端、Web 端与无头 CLI 之间无缝共享。

## Google Colab 算力工作台（可选）

需要配合开发或创作使用云端显卡算力？随时在 **CLI 环境** 中开启 **Colab** 页签即可使用——默认保持隐藏，不会打扰不需要它的用户。

<p align="center">
  <img src="./docs/images/console-colab-zh.png" alt="Google Colab 工作台 — 运行与执行" width="100%" />
</p>

- **分档快捷配置，按需覆盖不同层次的生图与视频需求**：你可以为每个创作阶段预先配好对应的算力档位——例如用轻快档位快速出草稿看构图（L1 图片快出），再用高配显卡做高清精修（L2 图片精修）与分镜预览（L3 视频预览），最后把旗舰显卡留给高清成片渲染（L4 视频成片）。聊天时只需说出对应的口令，就会自动匹配最合适的显卡与保存位置，草稿省额度、成片保画质。
- **一键复用、高峰自动补位与 AI 辅助配置**：每个配置都能记住常用云端环境，免去反复重装大模型；高峰期首选显卡紧张时可按自定义次数或时长自动顺延到备选档位。不知道怎么填参数时，点一下 **复制 AI 模板** 就能让 AI 帮你生成现成方案直接导入，也支持导出分享并在导入时自动避开重复口令。
- **云端直传 Google Drive，不占本地流量**：生成的图片、视频等大文件直接从云端存进你的 Google Drive，无需绕道本机网络；支持为 Drive 单独绑定另一个 Google 账号（与 Colab 计费账号互不干扰），在终端完成授权后界面会自动刷新就绪状态。
- **额度实时掌握与防误删保护**：顶部随时展示剩余计算单元、当前消耗速率与运行中的云端环境（并直观显示每个活跃实例的运行时间与预计已消耗积分），终端登录或退出后自动同步；支持低余额提醒、空闲提醒与自动关机，并在关机前自动提醒尚未保存的成品文件与已缓存的大模型，避免误删。

<p align="center">
  <img src="./docs/images/console-colab-presets-zh.png" alt="Google Colab 工作台 — 分档生图与视频快捷配置组" width="100%" />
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

### DeepSeek Harness

**环境要求：** Node.js `>= 24.0.0`，DeepSeek Harness `>= 0.4.0-rc.1`。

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

前往 [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases) 下载 `dsh-model-scheduler-3.7.0.tgz` 后执行：

```bash
dsh plugin --profile web add ./dsh-model-scheduler-3.7.0.tgz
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
dsh plugin --profile web add ./dist/dsh-model-scheduler-3.7.0.tgz
```

### OpenCode

**环境要求：** Node.js `>= 20.0.0`，OpenCode v2（`>= 2.0.0`）。

macOS / Linux：

```bash
curl -fsSL https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.sh | bash -s -- --platform opencode
```

Windows（PowerShell）：

```powershell
& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.ps1"))) -Platform opencode
```

安装完成后按终端提示将该目录加入 `opencode.jsonc` 的 `plugins` 列表，然后在 OpenCode 中输入 `/ms`（或在桌面端点击顶部栏 **Model Scheduler**）即可打开控制台。

### OpenAI Codex

**环境要求：** Node.js `>= 20.0.0`，OpenAI Codex CLI（`codex`）或 ChatGPT 桌面端。

macOS / Linux：

```bash
curl -fsSL https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.sh | bash -s -- --platform codex
```

Windows（PowerShell）：

```powershell
& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.ps1"))) -Platform codex
```

也可以前往 [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases) 下载 `codex-model-scheduler-3.7.0.zip` 并解压，再通过 `codex plugin marketplace add <解压目录>` 添加安装。

### Pi Coding Agent

**环境要求：** Node.js `>= 22.19.0`，Pi Coding Agent（`pi`）。

**方式一：通过 Pi CLI 直接安装（推荐）**

```bash
pi install git:github.com/EncoTime/Model_Scheduler@dist/pi
```

**方式二：一行命令校验安装**

macOS / Linux：

```bash
curl -fsSL https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.sh | bash -s -- --platform pi
```

Windows（PowerShell）：

```powershell
& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.ps1"))) -Platform pi
```

也可以前往 [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases) 下载 `pi-model-scheduler-3.7.0.tgz` 并解压到固定目录，再执行 `pi install <解压目录>`。安装后在 Pi 中输入 `/ms` 即可打开可视化控制台、查看队列状态或切换模式。

### Hermes Agent

**环境要求：** Node.js `>= 20.0.0`，Python `>= 3.9`，Hermes Agent（`>= 1.1.0`）。

**方式一：一行命令校验安装（推荐）**

macOS / Linux：

```bash
curl -fsSL https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.sh | bash -s -- --platform hermes
```

Windows（PowerShell）：

```powershell
& ([scriptblock]::Create((Invoke-RestMethod "https://raw.githubusercontent.com/EncoTime/Model_Scheduler/main/scripts/install.ps1"))) -Platform hermes
```

**方式二：手动下载预构建包**

1. 前往 [GitHub Releases](https://github.com/EncoTime/Model_Scheduler/releases) 下载 `hermes-model-scheduler-3.7.0.zip` 并解压到 `~/.hermes/plugins/model-scheduler/`。
2. 执行 `hermes plugins enable model-scheduler` 启用插件。
3. 安装后在 Hermes 中输入 `/ms` 即可打开可视化控制台、查看队列状态或切换模式；后续更新请运行 `hermes plugins update model-scheduler`（或重新执行上方安装命令）。

## 快速上手

1. 在 **Antigravity App** 左侧边栏点击 **Plugins → Model Scheduler**（或在 **DeepSeek Harness** 左侧导航栏 / 会话右侧栏打开，或在 OpenCode、Pi、Hermes 中输入 `/ms`），也可以在对话里直接说 `打开 Model Scheduler 控制台`。
2. 添加你的模型渠道与 API Key（或复用已登录的官方 CLI），排好「规划」与「实施」的模型顺序。
3. 需要多模型协同开发时，在消息里带上 **`Model Scheduler`** 即可：
   > `用 Model Scheduler 开发：为当前项目增加 --version 参数并补齐单元测试`
4. 如果不想每次都打触发词，可在「触发词」页签开启 **全局接管**——后续实质性编程任务会自动调度，简单问答和纯文档修改仍保持默认单模型。
5. 想逐个按钮了解详细用法，请看 [📖 功能与配置指引](./docs/GUIDE.zh-CN.md)；想一键复制 **6 套研发场景预设 / 专项扩展 / MiniMax H3 四档生图视频配置** 直接导入，请前往 [🧩 预设与配置模板库](./docs/TEMPLATES.zh-CN.md)。

## 隐私与合规

- **纯本地运行**：插件完全在你的本机运行（不支持云端 Remote Agents）；API Key 仅保存在本地，不随备份导出、日志自动脱敏，且不会暴露给大模型。
- **权限边界清晰**：默认仅在输入触发词时介入（只有手动开启 **全局接管** 才会自动路由）；官方 CLI 的安装与升级操作仅在控制台内手动点击时执行。
- **严格合规**：仅调用你自己的订阅、API Key 与官方 CLI，不提取登录令牌、不共享账号、不劫持官方客户端。可选的 Google Colab 与 Google Drive 功能同样仅使用你本机官方 CLI 的最小权限授权，且不会在备份中保存任何 Google 凭据。
- **免责声明**：本项目为独立社区插件，与 Google、DeepSeek、OpenAI、Anthropic、OpenCode、Nous Research 等厂商无官方隶属或背书关系。

## 许可协议

[Apache-2.0 协议](./LICENSE) · [第三方开源声明](./THIRD_PARTY_NOTICES.md) · 联系作者：`CoffeeOwl@encotime.com`
