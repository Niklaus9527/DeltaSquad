# Δ DeltaSquad

**α Lead · β Builder · γ Auditor → Δ DeltaSquad**

面向订阅制 Agent CLI 的 Bash 工作流引擎。Lead 负责需求、设计和调度，
Builder 实现并验证，Auditor 独立审查。三个明确的人工关卡让你掌握
范围、设计和最终交付的决定权。

[English](README.md) · [快速开始](docs/quickstart.md) ·
[架构](docs/architecture.md) · [安全边界](SECURITY.md)

## 工作流程

```text
DeltaSquad → Herdr / hc → Agent CLIs
             持久工作进程   agy / codex / claude / custom
                            仅本次启动生效的角色指令
```

1. Lead 编写需求，你批准 **Gate 1**。
2. Lead 编写架构与必测矩阵，你批准 **Gate 2**。
3. Builder 实现并执行验证，Auditor 审查代码、架构和测试质量。
4. Lead 汇总交付证据，你批准 **Gate 3**。

自动审查与修复最多三轮。第三轮仍有 Blocker/Major 时，Lead 必须给出
**Design & Root-Cause Retrospective**，检查需求与设计，再等待人工决定。
角色契约是模型指令，并非强制执行关卡的独立监督器。

## 安装

需要 Bash 3.2+、Git、SHA-256 工具、`hc` 和所选 Agent CLI。
Herdr 是可选界面，普通终端也能运行工作进程。Python 与 ShellCheck
用于开发测试；运行时不依赖 Python、Node 或 jq。
完整前置条件与配置方法见[安装文档](docs/installation.md)。

```bash
git clone https://github.com/Niklaus9527/DeltaSquad.git
cd DeltaSquad
./scripts/setup.sh
export PATH="$HOME/.local/bin:$PATH"
dsq doctor
```

安装写入 `~/.config/deltasquad/` 和 `~/.local/bin/` 下的命令链接。
供应商配置目录及仓库原有的 Agent 指导文件保持原样。
命令帮助统一使用 `dsq`，可通过 `dsq help` 查看所有入口。

## 开始任务

```bash
cd /path/to/workspace
dsq start                    # 延续当前任务；首次自动创建
dsq start --new              # 自动命名的新任务
dsq start --new payments     # 命名新任务，重新启动工作进程
dsq start --resume last      # 最近一个非当前的历史任务
dsq start --resume pay       # 精确 ID 或唯一前缀；省略则显示交互选择器
```

名称只允许字母、数字、`_` 和 `-`，`last` 为保留字。名称与现有目录
同名时使用 `--new=payments`。每个规范工作区路径对应一个小队；
并行任务应使用不同的 Git worktree。

```bash
dsq status                   # 产物、审查结论、耗时与进程状态
dsq runs                     # 任务归档、标题、结论与总耗时
dsq stop                     # 停止进程和已验证归属的可选查看面板
dsq start                    # 在同一个任务上重新启动进程
dsq gc --keep 20 --dry-run    # 预览归档清理
```

## 任务与计时

归档位于 `.workflow/runs/<run_id>/`，`.workflow/current` 是指向当前任务
的相对符号链接。自动 ID 格式为 `YYMMDD-HHMM-<rand4>`。元数据包含
工作区类型、工作进程 ID 和仅供参考的 Git 分支；恢复任务不切换分支。
任务产物包括需求、设计和审查报告。

```bash
dsq mark build start initial
dsq mark build done pass
```

Lead 使用追加式 `timeline.tsv` 记录关卡、实现、审查、修复和复盘时间。
Status 累加多轮成对阶段事件的耗时；runs 展示首末事件间的总时长。
计时记录和文件存在均不代表人工关卡已获批准。
时间来自操作系统 UTC 时钟，备注会清理控制字符并限制长度。

## 配置与适配器

通过安装向导或预设选择 CLI 和模型：

```bash
./scripts/setup.sh --preset presets/claude-codex.env
dsq models
dsq start --lead-cli claude --lead-model '<model-id>'
```

运行优先级：CLI 参数 → `DELTASQUAD_<ROLE>_{CLI,MODEL}` 环境变量 →
`~/.config/deltasquad/active.env` → 仓库 `deltasquad.env`。
仓库默认值与预设作为安装输入，机器配置仅保存在 active.env。
适配器参数和 Auditor 隔离等级见[适配器文档](adapters/README.md)。

仓库 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md` 提供编码规范。
可选的 `dsq init --with-arch-rules` 生成 `.deltasquad.env`，声明
测试、检查命令和规范路径，已有文件不会被覆盖。
三种工作区类型见[项目集成](docs/project-integration.md)。

## 可选界面与验证

在 Herdr 中启动时会创建 Builder/Auditor 查看标签页，底层仍由 `hc`
持有工作进程。`--no-panes` 关闭查看界面。Hook 由用户自行安装，
`dsq doctor` 提示缺失项。归属验证保护用户自己创建的分屏。

```bash
shellcheck bin/deltasquad* scripts/*.sh adapters/*.sh lib/*.sh tests/*.sh
/bin/bash ./tests/smoke.sh
python3 -m unittest discover -s examples/sandbox-demo -v
```

模块化 smoke 套件覆盖 T1–T15，使用真实核心逻辑与临时 HOME；
只替换外部 hc、Herdr 和 Agent CLI。可继续阅读
[沙盒演示](examples/sandbox-demo/README.md)、
[任务样例](examples/sample-run/README.md)、
[故障排查](docs/troubleshooting.md)与[远程运行](docs/remote-sleep.md)。
