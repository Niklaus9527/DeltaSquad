# Δ DeltaSquad

**α Lead · β Builder · γ Auditor → Δ DeltaSquad**

DeltaSquad 是基于 Node.js 的 CLI，将角色、CLI 适配器和外部任务会话分别管理。
Lead 负责协调与人工决策，Builder 实现已批准的设计，Auditor 独立审查代码、
架构和测试。任何角色都可以选择任一受支持的适配器及模型。

[English](README.md) · [架构说明](ARCHITECTURE.md) · [仓库约定](AGENTS.md) · [MIT 许可证](LICENSE)

## 安装与配置

从 [v0.3.0 发布页](https://github.com/Niklaus9527/DeltaSquad/releases/tag/v0.3.0)下载所需文件。
执行脚本或安装压缩包前，将文件的 SHA-256 摘要与 [SHA256SUMS](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.3.0/SHA256SUMS)
中对应的条目核对。macOS 可用 `shasum -a 256 <文件名>`，Linux 可用
`sha256sum <文件名>`，PowerShell 可用 `Get-FileHash -Algorithm SHA256 <文件名>`。

**已有 Node.js 20+ 和 npm** 时，下载 [deltasquad-0.3.0.tgz](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.3.0/deltasquad-0.3.0.tgz)，
确认 npm 全局安装目录可写，然后在下载目录中执行以下命令。

```sh
npm install -g ./deltasquad-0.3.0.tgz
dsq --version
dsq setup
dsq doctor
```

**新机器**上，macOS 或 Linux 用户可下载 [install.sh](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.3.0/install.sh)
并运行 `sh ./install.sh`。Windows 用户可下载 [install.ps1](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.3.0/install.ps1)，
在 PowerShell 策略允许执行未签名脚本时运行 `.\install.ps1`。脚本按需准备用户级
Node.js 环境，使用内嵌摘要校验下载的安装包，安装 DeltaSquad 并打开配置向导。
完成配置后运行 `dsq doctor`。

如需从源码生成这四个文件，依次执行 `npm ci`、`npm run build` 和
`node tests/package-smoke.mjs --pack <空输出目录>`。

`dsq` 与 `deltasquad` 是等价入口。交互式配置先选择当前平台支持的界面，再选择
预设或逐角色配置 CLI 和模型。模型发现提供推荐项，也允许手动输入或使用 CLI
默认值。向导随后展示去重依赖计划和只读认证探测结果（`verified` 已验证、
`required` 待登录、`unknown` 未知）。仅在有可安装的缺失工具时询问安装，最后保存
配置。使用 `--yes` 无人值守时，须用 `--install-deps` 显式开启依赖安装。

```sh
dsq setup --preset agy-codex --ui tui --install-deps --yes
```

内置预设为 `agy-codex`（默认）、`claude-codex`、`triple-vendor`、
`copilot-codex`。只传 `--yes` 时使用默认预设，保存配置并运行诊断，不自动安装。
执行 `dsq setup --yes --install-deps` 时，若自动安装失败，命令会先保存配置并
输出诊断，再以非零状态退出。需要手动安装的工具和缺失的可选依赖只作提示。

普通模式需要 `hc`，TUI 增加 `herdr`，GUI 增加桌面应用。
精简的[基础设施清单](assets/install/core.json) 只固定 `hc` 与 `herdr`，核验后的
二进制安装到 `<stateRoot>/bin`。Agent CLI 插件各自声明官方 npm 安装
（前缀为 `<stateRoot>/npm`）或手动步骤；GUI 桌面应用提供手动安装指引。
启动时仅把存在的受管可执行目录添加到 `PATH` 前端，并移除空段；不读取
`tools.json`，也不使用 `DELTASQUAD_EXECUTABLES` 映射。
所选供应商 CLI 通过官方流程登录，账号授权、设备码和组织许可由用户完成。
`doctor` 不接受工作区参数。

## 启动任务

```sh
dsq start feature-search
dsq start --last
dsq sessions
dsq ls --all --json
dsq resume feature-search
dsq resume
dsq attach feature-search
dsq status feature-search
dsq stop feature-search
```

不指定名称的 `dsq start` 会生成时间戳会话。再次指定已有名称会恢复保存的角色
配置，并保留已有需求、设计和审查文档。`--last` 恢复当前工作区最近更新的会话。
可用 `--dir <path>` 指定其他工作区。启动时创建或复用唯一的受管 Lead。
第一次派给某个槽位时才启动对应 Builder 或 Auditor。高级选项
`--with builder=1,auditor=1` 仅后台预热，Worker 随后等待显式派工。

`dsq sessions`（别名 `dsq ls`）列出当前工作区的存活和已停止会话、更新时间及
角色 CLI；`--all` 跨工作区列出，`--json` 输出结构化元数据。
`dsq resume [session]` 恢复保存的 Lead 和角色选择。在交互终端省略名称时显示
会话选择列表；脚本须指定 ID，或使用 `dsq start --last`。
`dsq attach [session]` 同样支持交互选择，并优先显示存活会话。非交互终端省略
名称时，自动附加最近的存活会话；没有存活会话时提示显式提供 ID。

TUI 用户先在项目目录运行 `herdr`，在该 workspace 的 pane 中执行
`dsq start feature-search`。GUI 用户在项目的 space 终端中执行同一命令。
从另一个界面的项目终端执行 `dsq attach feature-search` 可查看同一执行实例。
后台新增角色保留当前焦点。
附加视图默认只读。用 `dsq attach feature-search --write` 显式转移唯一的交互连接，
完成前先等待旧写入方释放。恢复 v0.2.0（原 v1.0.0）的前台会话时，先在原终端结束旧 Lead，
再显式执行 `dsq start feature-search --confirm-legacy-lead-stopped`。

两端名称分别为 `α Lead · feature-search @ project`、
`β Builder 1 · feature-search @ project` 和
`γ Auditor 1 · feature-search @ project`。项目重名时扩展为最短可区分路径尾部，
冲突消失后恢复短名。命名由 start、attach、dispatch、stop 和视图清理事件触发更新。
完整路径和执行地址可通过 `dsq status` 查看。关闭查看窗格会脱离执行端。
Herdr GUI 0.1.20 的 Agents 列表无法表达供应商状态未知；这类执行端保留命名的
终端标签，并在状态信息中记录界面能力错误。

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

### 审批与派工

Worker 启动时加载角色契约，随后等待派工。Lead 用 `dsq approve` 记录每次人工
批准。同一会话内的审批按顺序处理，命令将审批证据和文档的 SHA-256 摘要写入
`approval.json`。

- **Gate 1** 批准需求。重新确认 Gate 1 会清除之前的 Gate 2 和轻量批准。
- **Gate 2** 批准设计和测试矩阵。需求必须与 Gate 1 批准的版本一致。若需求
  发生变化，请依次重新确认两道关卡。
- **轻量批准** 适用于微小、可逆的改动。它会替换原有的 Gate 1 和 Gate 2 批准，绑定当前需求
  与设计，只授权下一次新派工。即使文档未变，轻量流程中的每个新 UUID 也需要
  单独批准。

Gate 3 仍由人工审阅决定。

```sh
dsq approve --session feature-search --gate 1 --evidence "用户已批准需求"
dsq approve --session feature-search --gate 2 --evidence "用户已批准设计和测试矩阵"
# 已获准轻量任务的替代路径：
dsq approve --session small-fix --lightweight --evidence "用户已批准微小修复"
```

每次选择 `--gate 1`、`--gate 2`、`--lightweight` 中的一项，可用 `--approver`
记录批准人。Lead 在 `handoffs/b<slot>.md` 或 `handoffs/a<slot>.md` 的交接首部
写明 `assignment_id`（新 UUID）、角色和槽位。Builder 用 JSON 数组 `files` 列出
互不重叠的工作区相对路径。即使文件尚未创建，路径中也不能包含符号链接。
Auditor 的交接和派工消息须包含一致的轮次 `round`、审查
视角 `lens` 和报告路径 `report`（`reports/r<N>-a<slot>.md`）。

派工支持 `--cwd`、`--cli` 和 `--model` 覆盖；未显式覆盖时保留预热槽位的工作目录、
CLI 和模型，包括独立 worktree。`--timeout <秒>` 设置等待时间，默认 600 秒，
也可通过 `DELTASQUAD_DISPATCH_TIMEOUT_MS` 指定；`--no-wait` 发送后立即返回。

```sh
dsq dispatch --session feature-search --role builder --slot 1 --cwd ../feature-worktree --timeout 1800
dsq dispatch --session feature-search --role auditor --slot 1 --no-wait
dsq dispatch --session feature-search --status <assignment-uuid>
```

Worker 从 `handoffs/dispatch-<uuid>.md`、`handoffs/requirements-<sha256>.md`
和 `handoffs/design-<sha256>.md` 读取交接、已批准需求和设计的快照。派工消息
中的路径都相对于 `DELTASQUAD_SESSION_DIR`。消息长度达到 900 个 UTF-8 字节时，
CLI 会拒绝发送。此时请缩短 `lens` 字段，把详细说明写进交接正文。

### 收集回执

Worker 在终端输出一行 `DSQ_RESULT`，后接包含 `assignment_id`、`role`、`slot`、
`status` 和 `summary` 的 JSON。Auditor 只写指定报告，并在报告中注明 UUID。
`dsq` 校验回执后写入 `handoffs/result-<uuid>.json`，也兼容已有的匹配回执文件。
已记录的 `completed` 和 `failed` 状态不会因终端历史滚动而回退。

**使用 `--no-wait` 后，请及时轮询 `dsq dispatch --session <会话> --status <UUID>`**，
以便在回执滚出终端历史前收集结果。超时（`dispatch_unknown`）、审批变更或交接
文件更新后，也用这条命令查询。交接未变且审批仍有效时，重复派发同一 UUID 只会
查询结果，不会重发。若派工进程在记录发送意图前退出，下次检查会将任务标为
`failed` 并释放槽位。请为替代任务生成新 UUID。

Status 显示会话目录、存活 Worker 和最近事件。`status`、`stop` 和 Worker 命令
未指定会话时选择目标工作区最近的会话。Stop 仅停止相应工作区和会话的 Worker；`--all` 覆盖该工作区的全部
会话。显式执行 `dsq stop feature-search --include-lead` 结束单个完整受管会话。
共享核心继续服务其他会话。

## 配置、状态与隔离

| 数据 | macOS / Linux | Windows |
| --- | --- | --- |
| 配置 | `${XDG_CONFIG_HOME:-$HOME/.config}/deltasquad/config.json` | `%APPDATA%\deltasquad\config.json` |
| 会话状态 | `${XDG_STATE_HOME:-$HOME/.local/state}/deltasquad/<ws6>/<session>/` | `%LOCALAPPDATA%\deltasquad\<ws6>\<session>\` |

`ws6` 是规范化工作区路径的六位哈希。每个外部会话包含 `session.json`、
`events.jsonl`、`01-requirements.md`、`02-design.md`、`03-review.md`、`runtime.json`、
`approval.json`、`handoffs/`、
`reports/`。不生成嵌套 run 目录、项目配置或项目 `.workflow/` 目录。
Windows 环境变量未设置时使用对应的用户 AppData 目录。
可在 `<configDir>/roles/<role>.md` 中覆盖内置角色契约。
状态更新使用 `O_CREAT|O_EXCL` 排他锁，释放时核对持有者令牌。仅在确认持有进程
已退出时，才通过临时 `.reap` 锁依次清理，删除前重新核对原文件的身份与令牌。
这一过程不依赖硬链接，也不创建 `.lock-participants-*`
目录。需要本地排他创建及原子重命名语义，网络文件系统尚未验证。未知或损坏锁
记录会提示核验。运行时分别保存稳定的 `coreId` 和当前 `corePid`；同核心重启时
更新 PID、清理失效执行端，终端外部消失后可自动重建。不同 core ID 仍拒绝跨核心
操作。可写附加终端通过 `fs.watch` 监听 `runtime.json`，并用每秒检查兜底，及时在
写者身份转移时释放输入连接。

## Agent CLI 插件

内置适配器和用户插件统一提供二进制/模型校验、只读认证探测、模型发现、安装
声明和字面 argv 翻译。将声明式 JSON 放入 `<configDir>/adapters/*.json`，即可让
新的 CLI 在 setup、doctor、start 和 dispatch 中可用，无需修改源码。例如
`<configDir>/adapters/my-agent.json`：

```json
{
  "version": 1,
  "id": "my-agent",
  "displayName": "My Agent",
  "familyHint": "my-agent",
  "isolation": "prompt-only",
  "binary": "my-agent",
  "install": { "kind": "manual", "hint": "从官方来源安装 my-agent", "login": "运行 my-agent 完成登录" },
  "models": ["default-model"],
  "argv": { "base": ["my-agent"], "modelFlag": "--model", "lead": ["--prompt", "{PROMPT}"], "builder": ["--prompt", "{PROMPT}"], "auditor": ["--prompt", "{PROMPT}"] }
}
```

插件只包含数据，不加载可执行 JavaScript。ID 不能覆盖内置适配器，二进制名称
不能包含路径，npm 包名须合法，可选文档链接须使用 HTTPS。可选 `auth.args`
执行只读状态探测；未声明时认证状态为 `unknown`。支持的占位符为 `{PROMPT}`、
`{MODEL}`、`{CWD}`、`{WORKSPACE_DIR}`、`{SESSION_DIR}` 和 `{REPORT_DIR}`。
参数通过 `shell: false` 执行；隔离级别是应按所选 CLI 实际能力核验的声明。
无效插件会出现在诊断中，不妨碍内置适配器运行。

| 适配器 | Auditor 声明的隔离方式 |
| --- | --- |
| `agy` | CLI 软策略（`--mode plan`） |
| `codex` | OS 沙箱，以外部报告目录为可写范围 |
| `claude` | 限定到报告目录的工具策略 |
| `copilot` | 限定到报告目录的工具策略 |
| `custom` | 仅提示词约束 |

工具策略、软策略和提示词约束不等于 OS 沙箱。OS 沙箱行为取决于安装的 CLI 和
平台，专用真实沙箱测试会验证它。`doctor` 显示隔离声明和 Lead 特定提示。
为保持审查独立性，建议 Lead、Builder 和 Auditor 尽量选用不同厂商的模型。
这项建议不强制执行。三个角色可以共用同一个 CLI，`doctor` 不会根据 CLI 推断模型厂商。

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
