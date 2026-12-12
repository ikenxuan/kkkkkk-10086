# GitHub Actions 本地验证

本文说明本仓库 GitHub Actions 在本地可验证的范围、当前机器的验证结果，以及不能由本地环境忠实复现的 GitHub 托管能力。

## 当前结论

截至 2026-10-27，当前 Windows 开发环境为：

- Node.js：`v24.22.1`；
- pnpm：`9.15.9`；
- `act`：未安装；
- Docker：未安装；
- `actionlint`：未安装。

因此，**当前不能在本机完整运行 GitHub Actions job**。不过，可以执行两层有效验证：

1. 检查关键 workflow 的 runner、Node、pnpm、安装命令、验证命令和最小权限；
2. 在包含当前未提交改动的临时副本中，执行与 CI 相同的 pnpm 命令层。

`tests/**` 已纳入源码分支。`pnpm check` 依次执行 lint、四套类型检查、构建、运行时依赖审计、Vitest 和 Node 契约测试。两套测试在构建后运行，渲染类测试读取本次生成的 `lib/`。

测试分两个入口：`pnpm test` 运行 Vitest；`pnpm test:dist` 通过 `node --test` 运行 `tests/contracts/*.test.mjs`、`tests/contracts/*.node.test.ts` 和 `tests/contracts/*.node.test.mts`。这三类契约由 Vitest 明确排除，单跑 `pnpm test` 不会覆盖它们。

本地命令层通过不代表整个 GitHub Actions workflow 已通过；第三方 `uses:` Action、GitHub 事件上下文、令牌权限、Issue API、Release API 和分支推送仍需在 GitHub 测试仓库或真实 workflow 中验证。

## Workflow 可验证范围

| Workflow | 本地可验证 | 仍需 GitHub 验证 |
| --- | --- | --- |
| `check.yml` | YAML 检查；Windows 上执行 `pnpm install --frozen-lockfile` 与 `pnpm check` | `ubuntu-latest` runner 的真实行为、`actions/checkout`、pnpm/Node setup Action、缓存 |
| `build-push-preview.yml` | YAML 检查；临时副本执行 `pnpm verify`；发布文件准备步骤可单独复现 | Ubuntu runner、`GITHUB_TOKEN`、向 `preview` 分支推送、GitHub 事件字段 |
| `release-and-push-build.yml` | YAML 检查；临时副本执行 `pnpm verify`；发布文件准备步骤可单独复现 | release-please 输出、Release/PR/Issue API、条件步骤、向 `master` 分支推送 |
| `issue_geetings.yml` | YAML 检查；`issues: write` 最小权限 | `issues:labeled` 事件、评论和 reaction API、第三方 Action |
| `issue_welcome.yml` | YAML 检查；`issues: write` 最小权限 | `issues:opened` 事件、欢迎评论、第三方 Action |
| `issue_similarity.yml` | YAML 检查；`issues: write` 最小权限 | Issue 搜索/评论 API、相似度 Action 的运行结果 |
| `stale.yml` | YAML 检查；Issue/PR 写权限 | 定时事件、Issue/PR API、第三方 Action |

## 安全的本地验证命令

### 1. Workflow 契约检查

在已安装依赖的隔离副本根目录执行：

```powershell
node --test tests/contracts/workflow-alignment.node.test.mts
```

该本地测试会通过 `yaml` 解析关键 workflow，并验证：

- CI 同时声明 `ubuntu-latest` 与 `windows-latest`；
- CI 使用 Node `lts/*`、pnpm 9.15.9、冻结锁文件安装和 `pnpm check`；
- Preview/Release 使用 Node `lts/*`、pnpm 9.15.9、冻结锁文件安装和 `pnpm verify`；
- Issue 自动化仅请求 `issues: write`；
- 直接执行 YAML 中的版本算号与相似度脚本，用有限固定样本检查结果；GitHub API 使用替身，不发网络请求；
- 发布推送目标分支（`release-and-push-build.yml` 推 `master`、`build-push-preview.yml` 推 `preview`）、release-please、stale 权限和项目发布契约保持一致。

### 2. 在临时副本复现 CI 命令层

`pnpm check` 会通过 `pnpm build` 删除并重建 `lib/**`。**不要在含有待保留 `lib/**` 改动的原工作树直接执行 `pnpm check` 或 `pnpm verify`。**

先按本批批准的文件清单准备新的隔离目录，不递归复制原工作树。清单包含当前未提交源码、测试及构建所需文件，并逐项核对副本与原树一致。

- 保留`<隔离根>/candidate/plugins/kkkkkk-10086`的宿主／插件布局；只准备测试所需的最小宿主文件，不复制整个宿主。
- 不复制或链接真实配置、凭据、数据库、日志、renderers、原运行`lib`或`node_modules`。清单中的`config/default_config`可复制，`config/config`不复制；测试数据和`TEMP`／`TMP`限定在隔离根。
- Git上下文只准备验证所需的历史对象及元数据。`COMMENT_POLICY_BASE`固定为本批比较基准，并确认该提交可读；空仓库的`git init`不能代替历史基准，“历史注释丢失检查未覆盖”也不算通过。
- 安装单独按本批授权执行，在明确的隔离宿主／插件目录使用原锁文件。获准离线安装时用`pnpm install --frozen-lockfile --offline`，缺包即停，不自行改成联网安装，不在原运行树安装。

准备完成后，在隔离插件根目录执行，并保留命令的真实退出码；不要接`tee`、`tail`等管道：

```powershell
pnpm check
```

只有明确要求删除时才清理隔离目录。下例的`$container`必须是本批准备步骤记录的独立隔离根；先确认目标位于系统临时目录，检查不通过就保留目录：

```powershell
$resolvedContainer = (Resolve-Path -LiteralPath $container).Path
$resolvedTemp = (Resolve-Path -LiteralPath $env:TEMP).Path
$insideTemp = $resolvedContainer.StartsWith(
  $resolvedTemp.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar,
  [StringComparison]::OrdinalIgnoreCase
)

if (-not $insideTemp) {
  throw "拒绝删除非临时目录：$resolvedContainer"
}

Remove-Item -LiteralPath $resolvedContainer -Recurse -Force
```

该过程只复现当前 Windows 主机上的命令层。CI 的 Ubuntu matrix 项仍必须由 GitHub runner 验证。

## 关于 `act`

即使之后安装 `act`，仍需要 Docker 才能运行其 Linux runner 镜像。`act` 不能忠实模拟 `windows-latest`，也不会天然提供真实仓库事件、GitHub 托管令牌、受保护分支或完整 API 权限。

若未来安装 `act` 与 Docker，建议只把它作为 Linux job 的额外冒烟测试，并继续保留：

- 本仓库的 workflow 契约测试；
- 临时副本中的 Windows 命令层测试；
- GitHub 测试仓库中的 `workflow_dispatch` 或分支触发测试。

涉及发布或 Issue 写入时，应使用专用测试仓库和最小权限令牌，不要在本地模拟中使用生产凭据。
