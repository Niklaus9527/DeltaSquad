# Δ DeltaSquad

**v0.1.0 — 插件化、零额外 API 费用的「铁三角」多 Agent 研发协作工作流（BYOS 自带订阅）**

[![CI](https://github.com/Niklaus9527/DeltaSquad/actions/workflows/ci.yml/badge.svg)](https://github.com/Niklaus9527/DeltaSquad/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![OS](https://img.shields.io/badge/OS-macOS%20%7C%20Linux-lightgrey)](#)

[English](./README.md) | 简体中文

---

## 为什么做 DeltaSquad？

许多开发者已经订阅了多家终端 AI 编程工具（**Antigravity**、**Codex**、**Claude Code** 等），但日常 `理解需求 -> 设计方案 -> 编写代码 -> 单元测试 -> 检查代码` 仍要人工复制粘贴串联；而引入重型框架又要额外交 API Key 账单。

**DeltaSquad**（`Δ` = **铁三角** + **`git diff` 代码增量**）运行在 [Herdr](https://herdr.dev)（`herdr` + `hc`）之上，采用**插件化 CLI 适配器架构（`adapters/`）**——不限定 Antigravity 或 Codex，你可以为每个角色自由插拔不同厂商的 CLI 与精确模型 ID：

* **全角色插件化**：内置 **Antigravity (`agy`)**、**Codex (`codex`)**、**Claude Code (`claude`)** 适配器，并提供零代码 **`custom`** 透传适配器直接兼容 Herdr 支持的其他 CLI（OpenCode、Cursor CLI、Pi、Kimi、Qwen、Grok 等）。
* **不污染全局 CLI 配置**：安装仅写入 `~/.config/deltasquad/` 和 `~/.local/bin/{deltasquad,dsq}`；[`roles/`](./roles/README.md) 契约在启动时注入。不安装全局 Skill、Codex Profile，不自动注册 Herdr Hook。
* **清晰三层解耦**：**DeltaSquad**（研发制度与编排胶水）→ **Herdr / `hc`**（常驻终端底座与通信总线）→ **Agent CLIs**（各厂商本地订阅）。
* **单一对话入口**：你全程**只和 Tech Lead 对话**，由 Lead 通过 `hc` 自动调度 `coder` 与 `reviewer`。
* **铁三角职责隔离**：
  * **Tech Lead**：需求澄清、方案设计、制定《必测用例清单》、编排调度——**绝不直接改业务代码**。
  * **Coder**（`workspace-write`）：编码 + 写单测 + 跑绿验证 + 按审查意见修复。
  * **独立 Reviewer**（**遵循只读角色契约**）：审查 Diff、审计架构红线 **并审计单测质量**（专抓漏测、过度 Mock 和顺着 Bug 写的假测试）。
* **3 个强制人工门禁 + 2 轮熔断**：Gate 1（需求边界）→ Gate 2（设计方案、领域边界合规检查与必测清单）→ 自动闭环（最多审查 2 轮）→ Gate 3（最终 Diff 人工终审）。
* **全工作区形态兼容**：同时支持**单 Git 仓库**、**多子仓微服务工作区**（根目录非 Git、子目录各自为独立 Git 仓）和**纯非 Git 目录**（`.workflow/baseline/` 自动基线 Diff）。
* **双层工程约束体系（`rules/`）**：内置语言无关的**后端（Java/Go/Python/Rust 微服务与领域边界）**、**前端**与**算法工程**通用规则包；业务仓库可独立维护私有的 `ARCHITECTURE_RULES.md`，与开源框架完全解耦。
* **合盖睡眠后台运行**：部署到远端 Linux 开发机，本地 Mac 通过 `herdr --remote` 连接，确认 Gate 2 后合盖照跑不误。

### 推荐角色与模型方案（均支持自由插拔）

每个角色都必须绑定 **CLI 适配器 + 精确模型 ID**。安装时 `./scripts/setup.sh` 会交互式引导选择，也可直接套用 [`presets/`](./presets/) 预设：

| 角色 | 默认推荐 | 备选推荐 | 选型侧重点 |
| :--- | :--- | :--- | :--- |
| **Tech Lead** | `agy` · `Gemini 4 Neon (High)` | `claude` · `claude-opus-5-5` | 强架构抽象、大上下文理解与门禁统筹 |
| **Coder** | `codex` · `gpt-6.1-sol` | `claude` · `claude-sonnet-5-5` | 高吞吐代码生成、强终端工具执行与快速 TDD 自修复 |
| **Reviewer** | `codex` · `gpt-6.1-terra` | `claude` · `claude-opus-5-5` *(高危模块可选 `codex` · `gpt-6-astra`)* | 强制**只读**；追求深层逻辑 Bug 检出率、低误报与单测审计 |

```mermaid
flowchart TD
    User["👤 你（只在关键门禁拍板）"] <-->|"全程单一对话入口"| Lead["🧠 Tech Lead\n默认: agy / Gemini 4 Neon\n备选: claude / claude-opus-5-5"]
    Lead --> G1{"🚦 Gate 1\n需求边界确认"}
    G1 -->|"确认通过"| G2{"🚦 Gate 2\n架构与必测清单确认"}
    G2 -->|"拍板开工"| Coder["💻 Coder (workspace-write)\n默认: codex / gpt-6.1-sol\n备选: claude / claude-sonnet-5-5"]
    Coder --> Reviewer["🔍 Reviewer (只读角色)\n默认: codex / gpt-6.1-terra\n备选: claude / claude-opus-5-5"]
    Reviewer -->|"Blocker / Major (第 1 轮)"| Coder
    Reviewer -->|"第 2 轮仍有问题则升级人工处理"| User
    Reviewer -->|"APPROVE"| G3{"🚦 Gate 3\n关键逻辑人工终审与合并"}
```

---

## 快速安装（方向键向导 + 自检）

> 前置工具：Git、`hc`，以及你所选角色对应的 CLI；`herdr` TUI 可选（`agy` / `codex` / `claude` 或自定义）。完整手动安装命令见 [安装指南](./docs/installation.md)。

```bash
# 1. 克隆仓库
git clone https://github.com/Niklaus9527/DeltaSquad.git ~/deltasquad
cd ~/deltasquad

# 2. 交互式安装（↑/↓ 方向键选模型、自定义输入防呆校验、注入会话角色契约、
#    同时安装 `deltasquad` 与短命令 `dsq`，最后自动执行 `dsq doctor` 自检）
./scripts/setup.sh
export PATH="$HOME/.local/bin:$PATH"   # 建议写入 ~/.zshrc 或 ~/.bashrc
```

非交互式一键套用预设（适合开发机批量部署或 CI）：

```bash
./scripts/setup.sh --preset presets/agy-codex.env       # 默认：Antigravity + Codex
./scripts/setup.sh --preset presets/claude-codex.env    # Claude Opus 5.5 Lead + Codex 编测审
./scripts/setup.sh --preset presets/triple-vendor.env   # 三厂商混编：Neon + Sonnet 5.5 + Terra
./scripts/setup.sh --preset presets/claude-only.env     # 纯 Claude Code 订阅
```

在单仓、多仓微服务工作区或普通目录中，直接用短命令 **`dsq`**（等同 `deltasquad`）启动：

```bash
cd /path/to/your-project
# 任意普通终端都可以直接启动，不必先打开 Herdr：
dsq start --reset

# 临时切换某个角色的 CLI 或模型（无需改配置文件）：
dsq start --reset --lead-cli claude --lead-model claude-opus-5-5 --coder-model gpt-6.1-sol
```

```bash
dsq start --reset --session feat1   # coder-feat1 / reviewer-feat1
dsq status                        # 从 .workflow/.workers 读取当前工作进程
dsq stop                          # 停止记录的工作进程
```

在 Herdr 内（`HERDR_ENV=1` 且工作区/窗格上下文有效），启动会把当前标签和
窗格标为 `lead`，后台创建全宽 `coder`、`reviewer` 标签，焦点仍留在 Lead。
三个角色分别显示 `Lead · <cli>`、`Coder · <cli>`、`Reviewer · <cli> (RO)`。
Viewer 通过 `hc events` 实时同步 working、blocked、idle（含 done）和 unknown
（错误或无法分类）；Agent 名称规范化为小写且最多 32 字符。

重复启动复用存活标签，`--reset` 和 `stop` 仅关闭已验证的 Viewer 窗格并清理 Lead 元数据；
空标签由 Herdr 自动移除，用户在同一标签内新增的分屏保持不变；
`dsq status` 显示标签/窗格记录。`--no-panes` 或
`DELTASQUAD_HERDR_PANES=0` 可关闭此增强。普通终端不会调用 Herdr UI，也不会
自动打开 TUI；UI 错误仅告警，不影响 hc Worker 与 Lead 启动。
退出 Viewer 会清理事件监听进程，保留底层 Worker。UI 所有权记录写入用户控制的
`~/.config/deltasquad/herdr-panes/`，按规范化项目路径、会话及精确的 `HERDR_SOCKET_PATH` 确定索引。项目里的
`.workflow/.herdr-panes` 不可信，始终忽略。关闭前核对 Socket 身份、工作区、标签、窗格
关联及创建时捕获的不可变 `terminal_id`；查询或关闭失败会保留记录供重试，不修改 Herdr/厂商全局配置。`dsq -V`、`-v`、`--version` 均可查版本。

`--session`（或 `DELTASQUAD_SESSION`）仅允许字母、数字、下划线和连字符。
进程名在主机上共享；并行工作区请使用不同会话，切换任务或模型时用 `--reset`。
同一目录内的工作流文档仍然共享，并行任务应使用独立目录。

运行时优先级为：启动参数 → `DELTASQUAD_*` 角色环境变量 → 工具级
`~/.config/deltasquad/active.env`。没有 active.env 时才读取仓库里的
`deltasquad.env` + `deltasquad.local.env`。安装时默认配置叠加本机配置，
显式 `--preset` 则取代本机覆盖，最后写入 active.env；修改配置后需重新安装。
项目级 `.deltasquad.env` 独立管理规则包、测试命令和约定文件，不选择 CLI/模型。

Reviewer 隔离分为 Codex `hard`（只读沙箱）、Claude/Antigravity `soft`
（CLI 工具策略）和 custom `prompt`（提示契约）。后两者不是系统沙箱。
三门禁与角色约束由模型遵循；参见 [安全说明](./SECURITY.md)。
Herdr 状态 Hook 需用户单独安装，详见安装指南。

> 👉 **第一次使用？** 建议跟着 **[5 分钟快速入门](./docs/quickstart.md)** 用内置的 Python 3 沙盒 Demo 走一遍完整闭环！

---

## 文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| [架构设计](./docs/architecture.md) | 铁三角职责边界、插件化适配器架构、3 门禁、只读审计与 2 轮熔断 |
| [安装指南](./docs/installation.md) | **Codex / Antigravity / Claude Code / Herdr / `hc`** 完整手动安装 + 交互式向导说明 |
| [5 分钟快速入门](./docs/quickstart.md) | 使用内置 Python 3 沙盒 Demo 走完一次端到端闭环 |
| [项目集成指南](./docs/project-integration.md) | 零侵入默认接入、`.deltasquad.env` 与双层约束（通用规则 + 私有 `ARCHITECTURE_RULES.md`） |
| [通用工程规则包](./rules/README.md) | 语言无关的后端（微服务/DDD）、前端与算法工程通用约束 |
| [远端开发机与合盖后台运行](./docs/remote-sleep.md) | Linux 开发机复制部署、无头 OAuth 登录与 `herdr --remote` 合盖不断线 |
| [排错与卸载](./docs/troubleshooting.md) | 各厂商模型 ID 查询、解救卡住的 Worker、干净卸载还原 |
| [插件化适配器开发](./adapters/README.md) | 11 个函数的适配器契约与隔离级别 |

---

## 内置 Demo 与路线图

* **可运行迷你沙盒（[`examples/sandbox-demo/`](./examples/sandbox-demo/)）**：30 行零依赖 Python 3 项目（标准库 `unittest`），3 分钟安全实跑。
* **完整产物样例（[`examples/sample-run/`](./examples/sample-run/)）**：展示 Round 1 抓出边界越界 Bug + 漏测用例，自动打回修复并在 Round 2 通过的完整过程。
* 路线图与贡献指南见 [ROADMAP.md](./ROADMAP.md) 与 [CONTRIBUTING.md](./CONTRIBUTING.md)，基于 [MIT License](./LICENSE) 开源。
