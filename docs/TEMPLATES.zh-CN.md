# Model Scheduler 开箱即用预设与配置模板库

<p align="center">
  <a href="../README.zh-CN.md">← 返回项目主页</a> · <a href="./GUIDE.zh-CN.md">📖 功能与配置指引</a> · <strong>简体中文</strong> · <a href="./TEMPLATES.md">English</a>
</p>

> 本模板库收录了经过实际运行边界校验的 **10 套通用研发场景预设**（6 套一键核心主包 + 4 套按需专项扩展包）、**1 套轻量默认通用阶段提示词**，以及 **Google Colab MiniMax H3 四档生图与视频快捷配置组**。所有模板均**不绑定特定厂商或模型 ID**、不含任何密钥或私人信息，复制任意 JSON 代码块直接粘贴即可开箱即用。

---

## 目录

- [一、30 秒导入说明与免改兼容机制](#一30-秒导入说明与免改兼容机制)
  - [1.1 一键核心主包 vs 按需单套导入](#11-一键核心主包-vs-按需单套导入)
  - [1.2 为什么所有预设导入后都能直接亮绿标](#12-为什么所有预设导入后都能直接亮绿标)
  - [1.3 提示词编写原则与防成本膨胀建议](#13-提示词编写原则与防成本膨胀建议)
- [二、研发场景预设模板库](#二研发场景预设模板库)
  - [2.1 一键导入：6 套核心通用主包（推荐）](#21-一键导入6-套核心通用主包推荐)
  - [2.2 核心通用系列（支持按需单套导入）](#22-核心通用系列支持按需单套导入)
    - [2.2.1 安全、条款合规与风控审计](#221-安全条款合规与风控审计)
    - [2.2.2 代码深审与沙盒收敛修复](#222-代码深审与沙盒收敛修复)
    - [2.2.3 系统排障与根因修复](#223-系统排障与根因修复)
    - [2.2.4 安全重构与性能优化](#224-安全重构与性能优化)
    - [2.2.5 新功能设计与稳健开发](#225-新功能设计与稳健开发)
    - [2.2.6 界面文案、多语言与文档同步](#226-界面文案多语言与文档同步)
  - [2.3 专项领域扩展系列（合并模式随用随加）](#23-专项领域扩展系列合并模式随用随加)
    - [2.3.1 边界测试与防回归加固](#231-边界测试与防回归加固)
    - [2.3.2 接口契约与数据平滑迁移](#232-接口契约与数据平滑迁移)
    - [2.3.3 跨平台插件与扩展开发](#233-跨平台插件与扩展开发)
    - [2.3.4 游戏系统与实时交互开发](#234-游戏系统与实时交互开发)
- [三、默认通用阶段提示词轻量模板](#三默认通用阶段提示词轻量模板)
  - [3.1 适用时机与防冗余提醒](#31-适用时机与防冗余提醒)
  - [3.2 完整可导入 JSON](#32-完整可导入-json)
- [四、Google Colab 四档生图与视频快捷配置组](#四google-colab-四档生图与视频快捷配置组)
  - [4.1 四档硬件分工与触发口令表](#41-四档硬件分工与触发口令表)
  - [4.2 完整可导入 JSON](#42-完整可导入-json)

---

## 一、30 秒导入说明与免改兼容机制

### 1.1 一键核心主包 vs 按需单套导入

- **第一次使用（推荐）**：直接复制 [2.1 一键导入：6 套核心通用主包](#21-一键导入6-套核心通用主包推荐)，在控制台进入 **「路由与额度」 → 展开「场景预设与阶段提示词」 → 「导入 JSON」**，粘贴并确认导入即可覆盖日常 95% 以上的研发场景，同时还预留 6 个自定义槽位（上限 12 套）。
- **按需扩展（不覆盖已有项）**：任意 [2.2 核心单套](#22-核心通用系列支持按需单套导入) 或 [2.3 专项扩展](#23-专项领域扩展系列合并模式随用随加) 均可独立复制，导入时选择 **「合并（推荐）」** 模式，只会新增或按相同 ID 更新对应预设。
- **跨平台无截断**：6 套核心主包的摘要已做精炼压缩，即使在 OpenAI Codex 平台同时开启全局接管与 4 档 Colab 预设，也能完整注入且零截断。全部 10 套预设的触发关键词两两互斥，互不抢词。

### 1.2 为什么所有预设导入后都能直接亮绿标

- 所有模板默认将首选模型列表留空（跟随你的全局队列）且 `requiresPlanFileTools` 设为 `false`，无论你配置的是官方编程 CLI 还是纯按量 API 直连，导入后都会显示清爽绿色的 **「跟随全局」** 状态。
- 仅在 **「安全、条款合规与风控审计」** 与 **「代码深审与沙盒收敛修复」** 两套高敏预设上使用软偏好「择优（多模型竞优）」；如果你的规划队列当前只有 1 个可用节点，运行时会自动平滑退回顺序执行，绝不报错。

### 1.3 提示词编写原则与防成本膨胀建议

- **精简高信噪比**：插件已内置只读保护、最小改动范围与禁擅自升版提交等硬规则。本库每阶段仅保留 2–3 条场景独有的正向可执行要求，避免冗余堆砌推高无效探索成本。
- **外部实测为唯一准绳**：纯靠模型反复自省容易把对的改错，因此排障与深审模板均强调以**测试/沙盒真实运行退出码**作为修复依据——未能实测复现的怀疑项仅记录为观察说明，不盲目改代码。
- **二选一减少叠加**：如果你已导入本模板库的场景预设，建议将卡片底部的 **「默认通用提示词」保持关闭**，避免重复占用上下文预算。

---

## 二、研发场景预设模板库

### 2.1 一键导入：6 套核心通用主包（推荐）

导入位置：**「路由与额度」 → 展开「场景预设与阶段提示词」 → 「导入 JSON」**

| 顺序 | 预设名称 | 触发关键词（零冲突） | 规划 / 实施软偏好 | 典型适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| `#1` | [安全、条款合规与风控审计](#221-安全条款合规与风控审计) | `合规审查` / `风控审计` / `防封号检查` | 择优 / 顺序 | 厂商条款红线、凭据数据流、限流退避与脱敏审计 |
| `#2` | [代码深审与沙盒收敛修复](#222-代码深审与沙盒收敛修复) | `代码深审` / `迭代修复` / `收敛清查` | 择优 / 顺序 | 全链路缺陷分级、沙盒实测复现与单向收敛修复 |
| `#3` | [系统排障与根因修复](#223-系统排障与根因修复) | `debug` / `排查报错` / `根因修复` | 继承 / 顺序 | 崩溃、报错、回归测试失败与横向同类隐患清查 |
| `#4` | [安全重构与性能优化](#224-安全重构与性能优化) | `安全重构` / `性能优化` / `清理架构` | 继承 / 继承 | 对外行为不变的模块解耦与耗时/内存基准优化 |
| `#5` | [新功能设计与稳健开发](#225-新功能设计与稳健开发) | `新功能开发` / `功能立项` / `特性设计` | 继承 / 继承 | 查阅官方文档与成熟方案后稳健交付新特性 |
| `#6` | [界面文案、多语言与文档同步](#226-界面文案多语言与文档同步) | `界面文案优化` / `多语言本地化` / `同步说明文档` | 继承 / 顺序 | 面向用户去术语化文案、多语种词典与指引同步 |

> 顺序说明：按「窄域高敏优先 → 通用开发靠后」排列，确保同时命中多个主题时由更严格的审查规则优先接管。

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "security-audit",
      "name": "安全、条款合规与风控审计",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["合规审查", "风控审计", "防封号检查"],
      "whenToUse": "核查厂商条款合规、凭据数据流、限流退避与脱敏安全",
      "routingOverride": {
        "planMode": "ensemble",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 先查阅涉及厂商的最新官方文档与条款红线；若仅需审查报告而不改代码，在细节规划核实后直接输出分级结论结束。\n- 汇总多模型方案时按可核实代码证据与严重度去重合成，忽略候选先后顺序与篇幅长短。"
        },
        "plan": {
          "enabled": true,
          "text": "- 沿数据流从入口追踪凭据、外部输入与网络请求至存储和日志落点，逐项核查官方工具调用边界、限流退避、最小权限与脱敏处理。\n- 按阻塞/风险（P0）、边界隐患（P1）、加固建议（P2）输出位置、依据与整改方式。"
        },
        "implement": {
          "enabled": true,
          "text": "- 落实最小权限、温和退避、错误熔断与日志脱敏修改，并补充合规边界回归用例。\n- 运行全量相关校验门禁，逐项汇报实测命令、通过数量与剩余风险项。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    },
    {
      "id": "deep-audit-fix",
      "name": "代码深审与沙盒收敛修复",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["代码深审", "迭代修复", "收敛清查"],
      "whenToUse": "全链路逻辑与边界缺陷清查、沙盒实测复现与单向收敛修复",
      "routingOverride": {
        "planMode": "ensemble",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 先核对近期 Git 记录确立已修基线（若用户仅要求审查体检，则在细节规划核实后直接输出分级报告结束）。\n- 汇总多模型方案时按可核实文件与符号证据交叉去重，忽略候选顺序与篇幅长短。"
        },
        "plan": {
          "enabled": true,
          "text": "- 按阻塞/安全（P0）、真实功能或边界缺陷（P1）、加固建议（P2）定位文件与符号，结构保持紧凑对齐。\n- 每项 P0/P1 均给出最小沙盒复现条件，并与已修基线核对确保单向收敛。"
        },
        "implement": {
          "enabled": true,
          "text": "- 逐项先运行或编写最小沙盒用例验证问题真实可触发，仅对实测复现的 P0/P1 实施最小修复；未能复现的归入观察说明且不改代码。\n- 完成后运行新鲜回归测试，汇报命令、通过数与剩余 P0/P1 计数。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    },
    {
      "id": "systematic-debug",
      "name": "系统排障与根因修复",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["debug", "排查报错", "根因修复"],
      "whenToUse": "定位运行报错、崩溃、测试失败或回归异常并做最小修复",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 收集完整报错信息与故障路径的近期 Git 变更，对照相邻正常实现及同类模块/平台排查同源隐患。\n- 将关键日志、调用栈与核心代码片段整理进规划背景。"
        },
        "plan": {
          "enabled": true,
          "text": "- 沿调用链向上溯源至真实根因而非表象位置，按可能性列出可证伪假设与需要同步核查的同类调用点。\n- 为首要假设设计可失败的最小复现测试与最小修复方案。"
        },
        "implement": {
          "enabled": true,
          "text": "- 先用复现测试确认触发失败，再对已证实位置实施最小根因修复并覆盖相关同类点。\n- 运行新鲜测试并汇报退出状态、实测命令与通过/失败统计。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    },
    {
      "id": "safe-refactor-perf",
      "name": "安全重构与性能优化",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["安全重构", "性能优化", "清理架构"],
      "whenToUse": "保持对外行为不变地解耦模块、消除重复或优化耗时与内存",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 先明确对外接口与行为不变边界；涉及性能优化时先采集当前耗时、内存或体积基准数据。\n- 将直接涉及的签名与基准数据整理进规划背景。"
        },
        "plan": {
          "enabled": true,
          "text": "- 梳理所有调用方、模块职责边界与可回滚的小步改动顺序，聚焦目标瓶颈或耦合点。\n- 明确重构前后用于证明行为一致的回归校验项。"
        },
        "implement": {
          "enabled": true,
          "text": "- 按小步保持对外契约与行为完全兼容，运行回归检查及前后性能对比。\n- 如实汇报改动清单、通过数与实测前后指标变化。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    },
    {
      "id": "feature-blueprint-dev",
      "name": "新功能设计与稳健开发",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["新功能开发", "功能立项", "特性设计"],
      "whenToUse": "结合官方文档与生态成熟方案设计并交付完整新特性",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 先核查目标库或平台的最新官方技术文档与同类成熟开源做法，评估可行性与取舍。\n- 定界直接关联模块，将核心类型、接口签名与验收标准整理进规划背景。"
        },
        "plan": {
          "enabled": true,
          "text": "- 明确数据结构与状态流转，完整覆盖正常路径、空态/加载/错误态、并发竞态与旧版兼容性。\n- 给出清晰可核验的测试用例清单。"
        },
        "implement": {
          "enabled": true,
          "text": "- 同步交付功能实现、界面文案与针对性测试，所有路径保持可移植且无硬编码本机信息。\n- 执行新鲜构建与测试，汇报修改文件及实际结果。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    },
    {
      "id": "ui-i18n-docs",
      "name": "界面文案、多语言与文档同步",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["界面文案优化", "多语言本地化", "同步说明文档"],
      "whenToUse": "优化面向用户的界面提示、多语种母语化词典与配套指引文档",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 先对照最新代码核实真实界面名称、顺序与功能边界；若仅编辑纯 Markdown 文案且无代码/词典/测试改动，可直接在主模型完成而无需额外调用子阶段。"
        },
        "plan": {
          "enabled": true,
          "text": "- 将内部技术用语替换为直观的面向使用者表述，核对多语种词典键值与占位符对称性及母语自然度。\n- 文档规划采用清晰的多级标题目录与有效相对锚点。"
        },
        "implement": {
          "enabled": true,
          "text": "- 同步更新词典、提示文案与对应说明文档，确保不含真实私人信息与本机绝对路径。\n- 运行多语言及文档校验测试，汇报缺失键与死链检查结果。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

### 2.2 核心通用系列（支持按需单套导入）

如果你只想导入其中某 1–2 套，直接复制对应小节的 JSON，在 **「导入 JSON」** 中选择 **「合并」** 模式即可。

#### 2.2.1 安全、条款合规与风控审计

- **触发方式**：关键词或意图（`合规审查`, `风控审计`, `防封号检查`）
- **适用说明**：适合发版前或接入新服务商时，对照最新官方条款排查凭据流、限流退避与账号风控隐患。仅要求出具审计报告时会在规划核实后直接结束，不改动工作区代码。

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "security-audit",
      "name": "安全、条款合规与风控审计",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["合规审查", "风控审计", "防封号检查"],
      "whenToUse": "核查厂商条款合规、凭据数据流、限流退避与脱敏安全",
      "routingOverride": {
        "planMode": "ensemble",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 先查阅涉及厂商的最新官方文档与条款红线；若仅需审查报告而不改代码，在细节规划核实后直接输出分级结论结束。\n- 汇总多模型方案时按可核实代码证据与严重度去重合成，忽略候选先后顺序与篇幅长短。"
        },
        "plan": {
          "enabled": true,
          "text": "- 沿数据流从入口追踪凭据、外部输入与网络请求至存储和日志落点，逐项核查官方工具调用边界、限流退避、最小权限与脱敏处理。\n- 按阻塞/风险（P0）、边界隐患（P1）、加固建议（P2）输出位置、依据与整改方式。"
        },
        "implement": {
          "enabled": true,
          "text": "- 落实最小权限、温和退避、错误熔断与日志脱敏修改，并补充合规边界回归用例。\n- 运行全量相关校验门禁，逐项汇报实测命令、通过数量与剩余风险项。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.2.2 代码深审与沙盒收敛修复

- **触发方式**：关键词或意图（`代码深审`, `迭代修复`, `收敛清查`）
- **适用说明**：适合大型改动后开展全链路缺陷体检——强制先在沙盒中实测复现才动手修代码，并与近期提交记录比对避免同一问题反复修改。

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "deep-audit-fix",
      "name": "代码深审与沙盒收敛修复",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["代码深审", "迭代修复", "收敛清查"],
      "whenToUse": "全链路逻辑与边界缺陷清查、沙盒实测复现与单向收敛修复",
      "routingOverride": {
        "planMode": "ensemble",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 先核对近期 Git 记录确立已修基线（若用户仅要求审查体检，则在细节规划核实后直接输出分级报告结束）。\n- 汇总多模型方案时按可核实文件与符号证据交叉去重，忽略候选顺序与篇幅长短。"
        },
        "plan": {
          "enabled": true,
          "text": "- 按阻塞/安全（P0）、真实功能或边界缺陷（P1）、加固建议（P2）定位文件与符号，结构保持紧凑对齐。\n- 每项 P0/P1 均给出最小沙盒复现条件，并与已修基线核对确保单向收敛。"
        },
        "implement": {
          "enabled": true,
          "text": "- 逐项先运行或编写最小沙盒用例验证问题真实可触发，仅对实测复现的 P0/P1 实施最小修复；未能复现的归入观察说明且不改代码。\n- 完成后运行新鲜回归测试，汇报命令、通过数与剩余 P0/P1 计数。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.2.3 系统排障与根因修复

- **触发方式**：关键词或意图（`debug`, `排查报错`, `根因修复`）
- **适用说明**：适合定位崩溃、报错、偶现异常或测试失败——先向上溯源并横向排查同类组件隐患，再用失败测试锚定最小根因修复。

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "systematic-debug",
      "name": "系统排障与根因修复",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["debug", "排查报错", "根因修复"],
      "whenToUse": "定位运行报错、崩溃、测试失败或回归异常并做最小修复",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 收集完整报错信息与故障路径的近期 Git 变更，对照相邻正常实现及同类模块/平台排查同源隐患。\n- 将关键日志、调用栈与核心代码片段整理进规划背景。"
        },
        "plan": {
          "enabled": true,
          "text": "- 沿调用链向上溯源至真实根因而非表象位置，按可能性列出可证伪假设与需要同步核查的同类调用点。\n- 为首要假设设计可失败的最小复现测试与最小修复方案。"
        },
        "implement": {
          "enabled": true,
          "text": "- 先用复现测试确认触发失败，再对已证实位置实施最小根因修复并覆盖相关同类点。\n- 运行新鲜测试并汇报退出状态、实测命令与通过/失败统计。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.2.4 安全重构与性能优化

- **触发方式**：关键词或意图（`安全重构`, `性能优化`, `清理架构`）
- **适用说明**：适合拆分大模块、去除重复逻辑或优化响应耗时/内存占用，强制先冻结契约并采集基准数据。

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "safe-refactor-perf",
      "name": "安全重构与性能优化",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["安全重构", "性能优化", "清理架构"],
      "whenToUse": "保持对外行为不变地解耦模块、消除重复或优化耗时与内存",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 先明确对外接口与行为不变边界；涉及性能优化时先采集当前耗时、内存或体积基准数据。\n- 将直接涉及的签名与基准数据整理进规划背景。"
        },
        "plan": {
          "enabled": true,
          "text": "- 梳理所有调用方、模块职责边界与可回滚的小步改动顺序，聚焦目标瓶颈或耦合点。\n- 明确重构前后用于证明行为一致的回归校验项。"
        },
        "implement": {
          "enabled": true,
          "text": "- 按小步保持对外契约与行为完全兼容，运行回归检查及前后性能对比。\n- 如实汇报改动清单、通过数与实测前后指标变化。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.2.5 新功能设计与稳健开发

- **触发方式**：关键词或意图（`新功能开发`, `功能立项`, `特性设计`）
- **适用说明**：适合新增完整业务能力——先查官方文档与生态成熟方案评估取舍，再把边界、文案和测试一步交付到位。

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "feature-blueprint-dev",
      "name": "新功能设计与稳健开发",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["新功能开发", "功能立项", "特性设计"],
      "whenToUse": "结合官方文档与生态成熟方案设计并交付完整新特性",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 先核查目标库或平台的最新官方技术文档与同类成熟开源做法，评估可行性与取舍。\n- 定界直接关联模块，将核心类型、接口签名与验收标准整理进规划背景。"
        },
        "plan": {
          "enabled": true,
          "text": "- 明确数据结构与状态流转，完整覆盖正常路径、空态/加载/错误态、并发竞态与旧版兼容性。\n- 给出清晰可核验的测试用例清单。"
        },
        "implement": {
          "enabled": true,
          "text": "- 同步交付功能实现、界面文案与针对性测试，所有路径保持可移植且无硬编码本机信息。\n- 执行新鲜构建与测试，汇报修改文件及实际结果。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.2.6 界面文案、多语言与文档同步

- **触发方式**：关键词或意图（`界面文案优化`, `多语言本地化`, `同步说明文档`）
- **适用说明**：适合调整按钮提示、多语种翻译与配套文档。若本次只修改纯 Markdown 文字（无代码/词典/测试改动），主模型可直接完成而不额外启动子阶段。

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "ui-i18n-docs",
      "name": "界面文案、多语言与文档同步",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["界面文案优化", "多语言本地化", "同步说明文档"],
      "whenToUse": "优化面向用户的界面提示、多语种母语化词典与配套指引文档",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 先对照最新代码核实真实界面名称、顺序与功能边界；若仅编辑纯 Markdown 文案且无代码/词典/测试改动，可直接在主模型完成而无需额外调用子阶段。"
        },
        "plan": {
          "enabled": true,
          "text": "- 将内部技术用语替换为直观的面向使用者表述，核对多语种词典键值与占位符对称性及母语自然度。\n- 文档规划采用清晰的多级标题目录与有效相对锚点。"
        },
        "implement": {
          "enabled": true,
          "text": "- 同步更新词典、提示文案与对应说明文档，确保不含真实私人信息与本机绝对路径。\n- 运行多语言及文档校验测试，汇报缺失键与死链检查结果。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

### 2.3 专项领域扩展系列（合并模式随用随加）

> 以下 4 套专项预设与上方 6 套核心主包的触发关键词**全部互斥无重叠**。需要哪一套就复制粘贴到 **「导入 JSON」**（保持 **「合并」** 模式），最多可 10 套同时启用并仍留有 2 个自定义余量。

#### 2.3.1 边界测试与防回归加固

- **触发关键词**：`补齐测试`, `边界用例`, `回归加固`

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "test-hardening",
      "name": "边界测试与防回归加固",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["补齐测试", "边界用例", "回归加固"],
      "whenToUse": "针对异常分支、并发时序与跨平台边界补齐确定性高价值测试",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 梳理目标模块已有测试与未覆盖的高风险分支，将核心函数签名整理进规划背景。"
        },
        "plan": {
          "enabled": true,
          "text": "- 按输入边界、异常失败路径、并发时序与跨平台路径差异列出确定性测试矩阵，优先验证真实行为而非内部实现细节。"
        },
        "implement": {
          "enabled": true,
          "text": "- 编写独立隔离、可重复执行的测试用例（清理临时目录，避免随机计时抖动）。\n- 运行测试并汇报新增用例数与通过/失败统计。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.3.2 接口契约与数据平滑迁移

- **触发关键词**：`接口升级`, `数据迁移`, `兼容旧配置`

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "api-data-migration",
      "name": "接口契约与数据平滑迁移",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["接口升级", "数据迁移", "兼容旧配置"],
      "whenToUse": "升级配置或数据结构并保障旧数据自动平滑迁移与失败回滚",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "serial",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 明确新旧版本结构差异、受影响调用端及是否需要无损回滚，将关键字段样本整理进规划背景。"
        },
        "plan": {
          "enabled": true,
          "text": "- 设计幂等升级迁移、缺省字段默认值、损坏/高版本拒入保护与失败回滚步骤。"
        },
        "implement": {
          "enabled": true,
          "text": "- 采用原子写入与兼容读取落地迁移逻辑，补齐旧数据、缺失字段及异常中断测试。\n- 运行测试并汇报迁移验证结果。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.3.3 跨平台插件与扩展开发

- **触发关键词**：`插件开发`, `扩展模块`, `开发插件`

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "plugin-sdk-dev",
      "name": "跨平台插件与扩展开发",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["插件开发", "扩展模块", "开发插件"],
      "whenToUse": "开发通用核心与多平台适配层解耦的插件、工具扩展或打包流程",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 先查阅目标平台官方扩展规范与最小权限要求，确认通用层与各平台适配层的职责边界。"
        },
        "plan": {
          "enabled": true,
          "text": "- 逐项列出权限声明、跨平台兼容处理、空态/错误态提示、配置安全与打包产物校验项。"
        },
        "implement": {
          "enabled": true,
          "text": "- 保持核心逻辑与平台适配清晰解耦，避免多余外部依赖或本机路径泄漏。\n- 执行打包、边界校验与测试并汇报结果。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

#### 2.3.4 游戏系统与实时交互开发

- **触发关键词**：`游戏开发`, `玩法设计`, `实时交互系统`

```json
{
  "format": "model-scheduler-scenario-presets-v1",
  "presets": [
    {
      "id": "game-realtime-dev",
      "name": "游戏系统与实时交互开发",
      "enabled": true,
      "matchMode": "keyword_or_intent",
      "keywords": ["游戏开发", "玩法设计", "实时交互系统"],
      "whenToUse": "开发游戏核心循环、状态机、帧率预算控制与表现层解耦功能",
      "routingOverride": {
        "planMode": "inherit",
        "implementMode": "inherit",
        "preferredPlanModels": [],
        "preferredImplementModels": [],
        "mismatchPolicy": "fallback_to_global"
      },
      "stagePrompts": {
        "overall": {
          "enabled": true,
          "text": "- 先明确核心交互循环、目标手感、帧率预算与引擎版本限制，确认涉及的资源目录或配置表。"
        },
        "plan": {
          "enabled": true,
          "text": "- 拆解状态机流转、输入响应、资源释放、数值边界及存档兼容性风险。"
        },
        "implement": {
          "enabled": true,
          "text": "- 保持逻辑与渲染表现解耦，避免在每帧高频循环中反复分配临时对象。\n- 验证核心交互链路与边界数值并汇报实测结果。"
        }
      },
      "compatibility": {
        "requiresPlanFileTools": false,
        "authoredModels": []
      }
    }
  ]
}
```

---

## 三、默认通用阶段提示词轻量模板

### 3.1 适用时机与防冗余提醒

- **推荐二选一**：如果你已经导入上方 [2.1 核心场景预设主包](#21-一键导入6-套核心通用主包推荐)，**建议保持「默认通用提示词」关闭**，避免双层提示词叠加占用上下文预算。
- **仅在不配置场景预设时使用**：如果你只想给所有日常任务加一条极轻量的通用保底要求，可展开「场景预设与阶段提示词」底部的 **「默认通用提示词（无场景预设命中时生效）」**，粘贴下方 JSON 导入。

### 3.2 完整可导入 JSON

```json
{
  "format": "model-scheduler-stage-prompts-v1",
  "stagePrompts": {
    "overall": {
      "enabled": true,
      "text": "- 涉及第三方库或外部接口时，先查阅官方文档核实版本约束。\n- 明确直接相关的目标文件范围与可验证的验收标准后再进入细节规划。"
    },
    "plan": {
      "enabled": false,
      "text": ""
    },
    "implement": {
      "enabled": true,
      "text": "- 按细节规划逐点实施并覆盖错误处理与边界条件。\n- 完成后运行新鲜的针对性校验并汇报实测命令与通过结果。"
    }
  }
}
```

---

## 四、Google Colab 四档生图与视频快捷配置组

### 4.1 四档硬件分工与触发口令表

| 档位 | 配置组名称 | 触发口令 | 首选显卡 | 高峰自动退级顺序 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L1** | MiniMax H3 图片快出（L1 草稿） | `用h3快速生图` / `跑h3草稿图` | `L4` | `T4 High-RAM` → `T4` | 快速出草稿、试提示词与构图，省积分。 |
| **L2** | MiniMax H3 图片精修（L2 高清） | `用h3高清生图` / `跑h3精修图` | `A100` | `G4` → `L4` | 高分辨率精修出图与细节增强。 |
| **L3** | MiniMax H3 视频预览（L3 分镜） | `用h3视频预览` / `跑h3分镜视频` | `A100 High-RAM` | `A100` → `G4` | 低成本验证镜头运动与分镜节奏。 |
| **L4** | MiniMax H3 视频成片（L4 旗舰） | `用h3高清视频` / `跑h3成片视频` | `H100` | `A100 High-RAM` → `A100` → `L4` | 旗舰画质最终视频成片渲染，自动直传云盘。 |

### 4.2 完整可导入 JSON

导入位置：**「Colab」 → 「快捷配置组」 → 「导入 JSON」**（需先在「CLI 环境」开启 Colab 页签）

```json
{
  "format": "model-scheduler-colab-presets-v1",
  "presets": [
    {
      "id": "preset-h3-img-draft",
      "name": "MiniMax H3 图片快出（L1 草稿）",
      "enabled": true,
      "keywords": ["用h3快速生图", "跑h3草稿图", "use minimax-h3 img-draft"],
      "accelerator": "L4",
      "highMem": false,
      "autoFallback": true,
      "fallbackChain": [
        { "accelerator": "T4", "highMem": true },
        { "accelerator": "T4", "highMem": false }
      ],
      "fallbackPolicy": { "mode": "any", "maxAttempts": 2, "maxDurationSec": 60, "retryIntervalSec": 15 },
      "lifecycle": "persistent",
      "sessionName": "mm-h3-img-draft",
      "confirmBeforeStart": true,
      "confirmSavePathBeforeRun": true,
      "autoSaveEveryRound": true,
      "outputMode": "drive_resumable",
      "driveFolderId": "",
      "localOutputDir": "outputs/h3-img-draft",
      "taskPrompt": "用于快速出草稿看构图，输出保存至 /content/outputs/，每轮完成后自动上传至 Google Drive。"
    },
    {
      "id": "preset-h3-img-pro",
      "name": "MiniMax H3 图片精修（L2 高清）",
      "enabled": true,
      "keywords": ["用h3高清生图", "跑h3精修图", "use minimax-h3 img-pro"],
      "accelerator": "A100",
      "highMem": false,
      "autoFallback": true,
      "fallbackChain": [
        { "accelerator": "G4", "highMem": false },
        { "accelerator": "L4", "highMem": false }
      ],
      "fallbackPolicy": { "mode": "any", "maxAttempts": 2, "maxDurationSec": 60, "retryIntervalSec": 15 },
      "lifecycle": "persistent",
      "sessionName": "mm-h3-img-pro",
      "confirmBeforeStart": true,
      "confirmSavePathBeforeRun": true,
      "autoSaveEveryRound": true,
      "outputMode": "drive_resumable",
      "driveFolderId": "",
      "localOutputDir": "outputs/h3-img-pro",
      "taskPrompt": "用于高清图片精修输出，输出保存至 /content/outputs/，每轮完成后自动上传至 Google Drive。"
    },
    {
      "id": "preset-h3-vid-preview",
      "name": "MiniMax H3 视频预览（L3 分镜）",
      "enabled": true,
      "keywords": ["用h3视频预览", "跑h3分镜视频", "use minimax-h3 vid-preview"],
      "accelerator": "A100",
      "highMem": true,
      "autoFallback": true,
      "fallbackChain": [
        { "accelerator": "A100", "highMem": false },
        { "accelerator": "G4", "highMem": false }
      ],
      "fallbackPolicy": { "mode": "any", "maxAttempts": 2, "maxDurationSec": 60, "retryIntervalSec": 15 },
      "lifecycle": "persistent",
      "sessionName": "mm-h3-vid-preview",
      "confirmBeforeStart": true,
      "confirmSavePathBeforeRun": true,
      "autoSaveEveryRound": true,
      "outputMode": "drive_resumable",
      "driveFolderId": "",
      "localOutputDir": "outputs/h3-vid-preview",
      "taskPrompt": "用于视频分镜快速预览，输出保存至 /content/outputs/，每轮完成后自动上传至 Google Drive。"
    },
    {
      "id": "preset-h3-vid-master",
      "name": "MiniMax H3 视频成片（L4 旗舰）",
      "enabled": true,
      "keywords": ["用h3高清视频", "跑h3成片视频", "use minimax-h3 vid-master"],
      "accelerator": "H100",
      "highMem": false,
      "autoFallback": true,
      "fallbackChain": [
        { "accelerator": "A100", "highMem": true },
        { "accelerator": "A100", "highMem": false },
        { "accelerator": "L4", "highMem": false }
      ],
      "fallbackPolicy": { "mode": "any", "maxAttempts": 2, "maxDurationSec": 60, "retryIntervalSec": 15 },
      "lifecycle": "persistent",
      "sessionName": "mm-h3-vid-master",
      "confirmBeforeStart": true,
      "confirmSavePathBeforeRun": true,
      "autoSaveEveryRound": true,
      "outputMode": "drive_resumable",
      "driveFolderId": "",
      "localOutputDir": "outputs/h3-vid-master",
      "taskPrompt": "用于旗舰级高清视频成片渲染，输出保存至 /content/outputs/，每轮完成后自动上传至 Google Drive。"
    }
  ]
}
```
