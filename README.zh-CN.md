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

**最后怎么验收？** 假设你决定保留关键词。Advisor 会带你看代码改动，以及小队如何验证清空分类后仍保留关键词和价格排序。审查后如果代码又有变化，重新验证后才能验收。

## 在你的项目里试一次

从你常用的[编程工具](docs/adapters.md#built-in-choices)开始。DeltaSquad 支持 Codex CLI、Claude Code、Antigravity（`agy`）和 GitHub Copilot CLI。

支持 macOS、Linux 和 Windows。[通过 npm 安装](docs/getting-started.md)需要 Node.js 24+。
下文使用 v0.6.0+ 的角色名和参数。[从源码运行](docs/getting-started.md#try-the-source-build)时，将 `dsq` 替换为 `node /绝对路径/dist/cli.js`。

1. 如果安装脚本没有打开向导，运行 `dsq setup`，选择 **Terminal → Custom per-role**。
   核对安装计划，其中 [Herdr Core](https://herdr.dev/core/)（`hc`）负责让会话持续运行。
2. **三个角色可以共用一个 CLI。** 如果账号支持多个模型家族，可以让实现和审查使用不同家族的模型。
   先确认模型权限、计费和数据处理规则。
3. 进入项目根目录，检查诊断结果，用一个新的会话名启动任务。

```sh
dsq doctor
dsq start feature-search
```

可以试试上面的需求。Advisor 会先核对项目约定、代码和测试，标明已有结论的出处，在开工前请你确认尚未明确的行为。其他角色按需启动。

支持此功能的 POSIX 交互终端会在可写的 Advisor 窗口显示审批选项。你可以**通过并继续、查看详情或返回讨论**。
若当前窗口无法安全接收选择，可在[独立终端审批](docs/cli.md)。
[小而可逆的改动](docs/workflow.md#lightweight-alternative)可以合并需求和方案两次确认，仍需检查、独立审查和最终验收。

例如，清空筛选条件后结果有误，小队会一起检查重置表单、恢复已保存搜索等相关路径。同一严重问题在连续三个不同的审查版本中仍未解决时，DSQ 会提醒 Advisor [重新检查修复方案的前提](docs/workflow.md#resolve-findings)。

## 随时回来继续

| 想做什么 | 命令 |
| --- | --- |
| 找到之前的任务 | `dsq sessions` |
| 看下一步该谁做什么 | `dsq status feature-search --local` |
| 回到 Advisor 继续讨论 | `dsq resume feature-search` |
| 停止这个任务的全部角色 | `dsq stop feature-search --include-advisor` |

Advisor 还在线时用 `dsq attach feature-search`，重启后用 `dsq resume feature-search`。只读面板会分开显示 **Persisted (offline)**（已确认事项、工作进度、变化和下一步）与 **Live (Core)**（角色实时状态）。按 Enter 继续，或选择 **View details** 查看差异。v0.8.0 的会话也能直接续接。

中途改需求时，先[核对需要重新审批的内容](docs/workflow.md#change-an-existing-task)。若派工后没收到回执，先[按原 UUID 补查](docs/troubleshooting.md#an-assignment-timed-out)，避免重复派工。

关闭视图后，会话仍在运行。记录保存在仓库之外，实际写入权限取决于所选工具和环境。
验收前请核对代码差异和原始输出。提交、推送、发布都需要另行授权。

[配置](docs/configuration.md) · [适配器](docs/adapters.md) · [排障](docs/troubleshooting.md) · [任务记录模板](docs/field-notes.md) · [架构](ARCHITECTURE.md) · [贡献](CONTRIBUTING.md) · [MIT](LICENSE)
