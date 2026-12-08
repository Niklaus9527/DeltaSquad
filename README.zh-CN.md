# Δ DeltaSquad

**α Lead · β Builder · γ Auditor → Δ DeltaSquad**

DeltaSquad 是基于 Node.js 的 CLI，将角色、CLI 适配器和外部任务会话分别管理。
Lead 负责协调与人工决策，Builder 实现已批准的设计，Auditor 独立审查代码、
架构和测试。任何角色都可以选择任一受支持的适配器及模型。

[English](README.md) · [架构说明](ARCHITECTURE.md) · [仓库约定](AGENTS.md) · [MIT 许可证](LICENSE)

## 安装与配置

需要 Node.js 20+，并确保 `hc` 在 `PATH` 中。请另外安装所选的智能体 CLI。
`herdr` 和 `herdr-app` 可选；DeltaSquad 不安装供应商钩子，也不修改供应商配置。

```sh
npm install -g deltasquad
dsq setup
dsq doctor
```

`dsq` 与 `deltasquad` 是等价入口。交互式配置支持预设和逐角色选择，会发现可用
模型、优先显示推荐模型，也允许手动输入模型 ID 或使用 CLI 默认值。
非交互式配置：

```sh
dsq setup --preset agy-codex --yes
```

内置预设为 `agy-codex`（默认）、`claude-codex`、`triple-vendor`、
`copilot-codex`。只传 `--yes` 时使用默认预设。诊断会显示缺失依赖及安装提示；
可选依赖缺失只作提示。`doctor` 不接受工作区参数。

## 启动任务

```sh
dsq start feature-search
dsq start feature-search --with builder=1,auditor=1
dsq start --last
dsq status feature-search
dsq stop feature-search
```

不指定名称的 `dsq start` 会生成时间戳会话。再次指定已有名称会恢复保存的角色
配置，并保留已有需求、设计和审查文档。`--last` 恢复当前工作区最近更新的会话。
`start`、`worker`、`status`、`stop` 都可用 `--dir <path>` 指定其他工作区。

优先级为 **命令行参数 → 已保存会话 → 全局配置**。Start 会保存生效的角色配置。
切换 CLI 时必须显式指定模型；`""` 清除原模型，改用新 CLI 的默认值：

```sh
dsq start feature-search --builder-cli claude --builder-model ""
dsq start feature-search --auditor-model gpt-6.1-terra
```

三个角色分别支持 `--lead-cli`/`--lead-model`、`--builder-cli`/`--builder-model`、
`--auditor-cli`/`--auditor-model`。自定义命令使用完整的参数字符串，例如
`my-agent --prompt "{PROMPT}"`。分词器保留引号中的参数，不执行变量展开、
命令替换或管道。需要 shell 功能时，请提供独立的可执行包装程序。

## 查看和管理 Worker

```sh
dsq worker start --session feature-search --role builder --slot 1
dsq worker start --session feature-search --role auditor --slot 1
dsq worker list --session feature-search
dsq worker stop --session feature-search --role builder --slot 1
dsq status --all
dsq stop --all
```

Worker 支持 `--session`、`--role`、`--slot`、`--cwd`、`--cli`、`--model`、`--dir`。
启动时默认为 Builder 的第 1 槽，槽位范围为 1–99。切换 Worker CLI 同样必须指定
`--model`；这些覆盖只影响本次 Worker 启动。匹配的存活 Worker 会被复用；CLI、
模型或工作目录变化会触发替换。六个标签标识工作区、会话、角色、槽位、CLI 和模型。

Worker 启动只加载角色契约，随后等待任务。Lead 先写好各槽位的
`handoffs/b<slot>.md` 或 `handoffs/a<slot>.md`，再用
`hc send --wait <worker> "..."` 派发任务。Auditor 的派发消息和交接文件必须
写明一致的轮次、槽位、审查视角和确切的 `reports/r<N>-a<slot>.md` 报告路径。

Status 显示会话目录、存活 Worker 和最近事件。未指定会话时，命令选择目标工作区
最近的会话。Stop 仅停止相应工作区和会话的 Worker；`--all` 覆盖该工作区的全部
会话，不会停止用户共享的 `hc` 服务。

## 配置、状态与隔离

| 数据 | macOS / Linux | Windows |
| --- | --- | --- |
| 配置 | `${XDG_CONFIG_HOME:-$HOME/.config}/deltasquad/config.json` | `%APPDATA%\deltasquad\config.json` |
| 会话状态 | `${XDG_STATE_HOME:-$HOME/.local/state}/deltasquad/<ws6>/<session>/` | `%LOCALAPPDATA%\deltasquad\<ws6>\<session>\` |

`ws6` 是规范化工作区路径的六位哈希。每个外部会话包含 `session.json`、
`events.jsonl`、`01-requirements.md`、`02-design.md`、`03-review.md`、`handoffs/`、
`reports/`。不生成嵌套 run 目录、项目配置或项目 `.workflow/` 目录。
Windows 环境变量未设置时使用对应的用户 AppData 目录。
可在 `<configDir>/roles/<role>.md` 中覆盖内置角色契约。

| 适配器 | Auditor 声明的隔离方式 |
| --- | --- |
| `agy` | CLI 软策略（`--mode plan`） |
| `codex` | OS 沙箱，以外部报告目录为可写范围 |
| `claude` | 限定到报告目录的工具策略 |
| `copilot` | 限定到报告目录的工具策略 |
| `custom` | 仅提示词约束 |

工具策略、软策略和提示词约束不等于 OS 沙箱。OS 沙箱行为取决于安装的 CLI 和
平台，专用真实沙箱测试会验证它。`doctor` 显示隔离声明和 Lead 特定提示。
Builder 与 Auditor 使用同一模型家族时，会显示关于独立性的提示，不作为错误。

内置 [Lead](assets/roles/lead.md)、[Builder](assets/roles/builder.md)、
[Auditor](assets/roles/auditor.md) 契约定义工作边界。标准和复杂任务需要人工
Gate 1（需求）、Gate 2（设计与测试矩阵）、Gate 3（独立审查）；微小、可逆任务
可使用轻量流程。同类缺陷第二次出现时，暂停并审查整个缺陷类别及设计不变量。
最多自动修复三轮，若仍有 Blocker/Major，必须进行 Design & Root-Cause Retrospective。
契约是对智能体的工作指令，并不是强制执行的权限监管程序。提交、推送和部署都
需要明确授权。

## 从源码构建

```sh
npm ci
npm run build
npm test
```

实现细节见[架构说明](ARCHITECTURE.md)，贡献规则见[仓库约定](AGENTS.md)。
