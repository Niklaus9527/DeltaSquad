<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg">
    <img src=".github/assets/banner-light.svg" width="100%" alt="DeltaSquad — You decide. Your squad delivers. 你做决定，小队交付。">
  </picture>
</h1>

<p align="center">
  <strong>面向软件开发的多智能体编排</strong><br>
  你和 Advisor 一起理清需求、敲定方案。<br>
  小队分工协作，把方案变成可运行的代码，交给你按约定验收。
</p>

<p align="center">
  <a href="https://github.com/Niklaus9527/DeltaSquad/actions/workflows/pr.yml"><img alt="PR 检查" src="https://github.com/Niklaus9527/DeltaSquad/actions/workflows/pr.yml/badge.svg?event=pull_request"></a>
  <a href="https://github.com/Niklaus9527/DeltaSquad/releases/latest"><img alt="最新正式版" src="https://img.shields.io/github/v/release/Niklaus9527/DeltaSquad?color=0e9271"></a>
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="docs/getting-started.md">安装指南</a> ·
  <a href="docs/workflow.md">协作示例</a> ·
  <a href="docs/cli.md">命令参考</a>
</p>

从你已经想清楚的部分说起。比如，你想改进商品搜索，但还没想好几个筛选条件之间该怎么联动。

> 商品列表加上关键词搜索和分类筛选，保留价格排序。先和我确认清空筛选时的行为。

| 角色 | 这次如何分工 |
| --- | --- |
| **α&nbsp;Advisor** | 先问你「清空分类时，要保留关键词吗？」再提出改动范围和测试方案，获批后派工。 |
| **β&nbsp;Builder** | 在约定范围内实现筛选，测试清空分类后能否保留关键词和价格排序。 |
| **γ&nbsp;Reviewer** | 独立核对代码差异和测试结果，检查搜索结果为空时清空分类的行为。 |

**最后怎么验收？** 假设你决定保留关键词。Advisor 会先说明清空分类后关键词和价格排序是否保留、有哪些例外、哪些情况还没验证。[Gate 3](docs/workflow.md#accept-delivery) 另列检查来源、检查项数、测试用例数、独立审查和遗留风险。你可以打开详情，对照本次请求封存的交付稿和证据。审查后如果代码有变化，需要重新验证。

**验收后还有调整？** [在同一会话中继续](docs/workflow.md#continue-after-acceptance)。即使上轮代码还没提交，也只需审批本轮要改的文件。用 `dsq status --details` 查看各工作区的验收状态、累计变更和本地目标分支记录。

## 在你的项目里试一次

从你常用的[编程工具](docs/adapters.md#built-in-choices)开始。DeltaSquad 支持 Codex CLI、Claude Code、Antigravity（`agy`）和 GitHub Copilot CLI。

支持 macOS、Linux 和 Windows。[通过 npm 安装](docs/getting-started.md)需要 Node.js 24+。
[从源码运行](docs/getting-started.md#try-the-source-build)时，将 `dsq` 替换为 `node /绝对路径/dist/cli.js`。

1. 如果安装脚本没有打开向导，运行 `dsq setup`，选择 **Terminal → Custom per-role**。
   核对安装计划，其中 [Herdr Core](https://herdr.dev/core/)（`hc`）负责让会话持续运行。
2. **三个角色可以共用一个 CLI。** 如果账号支持多个模型家族，可以让实现和审查使用不同家族的模型。
   先确认模型权限、计费和数据处理规则。
3. 进入项目根目录，检查诊断结果，然后选择 **New session** 新建会话。

```sh
dsq doctor
dsq
```

想自己命名时，也可以用 `dsq start feature-search` 开始任务。
试试上面的需求。Advisor 会先核对项目约定、代码和测试，标明已有结论的出处，在开工前请你确认尚未明确的行为。其他角色按需启动。

支持此功能的 POSIX 交互终端会在可写的 Advisor 窗口显示审批选项。你可以**通过并继续、查看详情或返回讨论**。
若当前窗口无法安全接收选择，可在[独立终端审批](docs/cli.md#review-a-pending-decision)。
[小而可逆的改动](docs/workflow.md#lightweight-alternative)可以合并需求和方案两次确认，仍需检查、独立审查和最终验收。

若方案标明[连续执行](docs/workflow.md#continuous-execution)，在当前窗口批准后，DSQ 会依次安排实现、验证和独立审查。审批前，Advisor 会说明哪些检查自动运行、哪些需要你逐次授权。返修后，Reviewer 可以对照前后两次检查和文件变化。

例如，Reviewer 发现恢复已保存的搜索时，清空的分类又出现了。Advisor 会在已批准的范围内协调修复和复审，无需你再次确认方案。
日常只在需求分析、方案设计和最终验收时请你决策。保持可写窗口打开，Advisor 会处理派工、进度查询、收回执、验证和最多[三轮自动修复](docs/workflow.md#resolve-findings)。涉及危险操作、新授权或账号登录时仍会停下。
若同一任务的 Worker 持续报告受阻，窗口会提示一次，同时继续等待原任务。先查看 Worker 的实际提示，再决定是否需要操作。

Advisor 会在首次提交方案前识别需要写入权限的检查。有独立审查的方案默认在交互式 Gate 2 一并批准[本机检查](docs/workflow.md#trusted-local-checks)。请核对命令和权限。脚本将以你的系统权限运行，包括后续修复产生的新代码。授权限本次可写窗口，旧方案不会自动获得权限。其余报告由 Advisor 收集，无需逐项确认。

## 随时回来继续

在项目中再次执行 `dsq`，选择任务即可继续和 Advisor 对话。若连接状态不明，可先查看诊断。知道会话名称时，也可以直接使用下面的命令。

| 想做什么 | 命令 |
| --- | --- |
| 找到之前的任务 | `dsq ls` |
| 看下一步该谁做什么 | `dsq status feature-search` |
| 回到 Advisor 继续讨论 | `dsq resume feature-search` |
| 停止这个任务的全部角色 | `dsq stop feature-search --include-advisor` |

通过 npm 全局安装后，可在小队工作时用 [`dsq update`](docs/cli.md#check-or-install-an-update) 升级到兼容版本。进行中的会话继续使用原版本，新会话使用新版本。
自定义[角色契约](docs/configuration.md)仍会覆盖内置版本。升级后请对照新版契约，尤其留意 Gate 3 交付稿的要求。

中途改需求时，先[核对需要重新审批的内容](docs/workflow.md#change-an-existing-task)。若派工后没收到回执，Advisor 可[补查原任务](docs/troubleshooting.md#an-assignment-timed-out)。

关闭视图后，会话仍在运行。记录保存在仓库之外，实际写入权限取决于所选工具和环境。
验收前请核对代码差异和原始输出。提交、推送、发布都需要另行授权。

[配置](docs/configuration.md) · [适配器](docs/adapters.md) · [排障](docs/troubleshooting.md) · [任务记录模板](docs/field-notes.md) · [架构](ARCHITECTURE.md) · [贡献](CONTRIBUTING.md) · [MIT](LICENSE)
