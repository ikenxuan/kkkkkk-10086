import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { Script } from 'node:vm'
import { parse } from 'yaml'

interface JsonFiles {
  'package.json': typeof import('../../package.json')
  '.release-please-config.json': typeof import('../../.release-please-config.json')
  '.release-please-manifest.json': typeof import('../../.release-please-manifest.json')
  'tsconfig.json': typeof import('../../tsconfig.json')
  'tests/tsconfig.json': typeof import('../tsconfig.json')
  'contracts/tsconfig.json': typeof import('../../contracts/tsconfig.json')
}

interface WorkflowStep {
  id?: string
  name?: string
  uses?: string
  run?: string
  with?: Record<string, string>
  env?: Record<string, string>
  if?: string
  shell?: string
  'working-directory'?: string
  'continue-on-error'?: boolean
}

interface Workflow {
  on: { push?: { branches: string[] } }
  permissions: Record<string, string>
  jobs: Record<string, {
    steps: WorkflowStep[]
    if?: string
    needs?: string | string[]
    permissions?: Record<string, string>
    strategy?: { matrix: { os: string[] } }
    'continue-on-error'?: boolean
  }>
}

// 本仓 JSONC 只用整行注释，剥掉它们而不误伤字符串里的 `//`。
const readJson = <Path extends keyof JsonFiles>(path: Path): JsonFiles[Path] => JSON.parse(
  readFileSync(path, 'utf8')
    .split('\n')
    .filter(line => !line.trim().startsWith('//'))
    .join('\n')
)
const readWorkflow = (path: string): Workflow => parse(readFileSync(path, 'utf8'))

// 文件名是 check.yml 而不是 ci.yml：GitHub 的 workflow 实体按**路径**存，
// 侧边栏显示的名字只在该路径首次登记时读一次 `name:`。ci.yml 那条实体的名字
// 停在移植时的 'CI'，928a825 把 `name:` 改成中文后再没被重读过（同一现象也
// 落在 release-and-push-build.yml 上，它的实体名还是旧的「发布并推送发布分支」）。
// 换路径等于让 GitHub 建一个新实体、重读一次 name。
const ciPath = '.github/workflows/check.yml'
const previewPath = '.github/workflows/build-push-preview.yml'
const releasePath = '.github/workflows/release-and-push-build.yml'
const issueWorkflowPaths = [
  '.github/workflows/issue_geetings.yml',
  '.github/workflows/issue_welcome.yml',
  '.github/workflows/issue_similarity.yml'
]

const findStep = (workflow: Workflow, jobName: string, predicate: (step: WorkflowStep) => unknown) => {
  const step = workflow.jobs[jobName].steps.find(predicate)
  assert.ok(step, `${jobName}: 找不到指定步骤`)
  return step
}
// `if:` 带不带 `${{ }}` 在 GitHub 上等价，比较前统一剥掉
const expr = (value: unknown) => String(value ?? '').replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').trim()
// 正式版产物不许被盖成 rc：release job 与 gate 的 verify 都不能传 KKK_PUBLISH_VERSION
const assertNoPublishVersion = (step: WorkflowStep, label: string) => assert.equal(
  Object.hasOwn(step.env ?? {}, 'KKK_PUBLISH_VERSION'), false, `${label}: 正式版构建不许传 KKK_PUBLISH_VERSION`
)

/** 提取发布步骤的目标分支：支持 actions-gh-pages 的 with.publish_branch 与原生 git push origin <branch>。 */
const publishBranchOf = (step: WorkflowStep | undefined): string | undefined => {
  if (step?.with?.publish_branch) return step.with.publish_branch
  return step?.run?.match(/\bgit push origin (\S+)/)?.[1]
}

/** 提取发布步骤的待推产物目录：支持 actions-gh-pages 的 with.publish_dir 与原生脚本传入的 $(pwd)/<dir>。 */
const publishDirOf = (step: WorkflowStep | undefined): string | undefined => {
  if (step?.with?.publish_dir) return step.with.publish_dir
  return step?.run?.match(/\$\(pwd\)\/([^\s"']+)/)?.[1]
}

test('B9 CI checkout 读取完整历史', () => {
  const checkout = findStep(readWorkflow(ciPath), 'check', step => step.uses === 'actions/checkout@v7')
  assert.equal(checkout.with?.['fetch-depth'], 0, 'CI checkout 必须设置数值 fetch-depth: 0')
})

test('B9 CI 检查传入事件基准且保留 pnpm check', () => {
  const checks = findStep(readWorkflow(ciPath), 'check', step => step.name === 'Run project checks')
  assert.equal(checks.run, 'pnpm check')
  assert.equal(checks.env?.COMMENT_POLICY_BASE, '$' + '{{ github.event.pull_request.base.sha || github.event.before }}')
})

test('dev publishes preview builds and owns the v4 release-please line', () => {
  assert.equal(existsSync(previewPath), true)
  assert.equal(existsSync(releasePath), true)
  assert.equal(existsSync(ciPath), true)
  // 旧路径不许回来。GitHub 按路径存 workflow 实体，ci.yml 那条实体的名字停在
  // 移植时的 'CI'，改回旧文件名等于把侧边栏那个错标签一起带回来。
  assert.equal(existsSync('.github/workflows/ci.yml'), false)
  // v3 的 release-please.yml 在 master 与 dev 上都已不存在：master 的 .github/workflows 只剩 issue_* 与 stale.yml，
  // dev 的发布线只有 release-and-push-build.yml（v4、manifest 驱动）。
  // 核对：gh api repos/ikenxuan/kkkkkk-10086/contents/.github/workflows?ref=master --jq '.[].name'
  assert.equal(existsSync('.github/workflows/release-please.yml'), false)
  assert.equal(existsSync('.github/workflows/issue_close.yml'), false)
  assert.equal(existsSync('.github/workflows/stale.yml'), true)

  const preview = readWorkflow(previewPath)
  const release = readWorkflow(releasePath)
  const stale = readWorkflow('.github/workflows/stale.yml')

  assert.deepEqual(preview.on.push?.branches, ['dev'])
  assert.equal(Object.hasOwn(preview.on, 'workflow_dispatch'), true)
  assert.equal(preview.permissions.contents, 'write')
  assert.equal(
    preview.jobs['build-and-push'].steps.at(-1)?.with?.publish_branch,
    'preview'
  )

  // A workflow only ever runs from a branch that contains it, and this file exists on dev only.
  // Listening on master here meant the push trigger could never fire at all.
  assert.deepEqual(release.on.push?.branches, ['dev'])
  assert.equal(Object.hasOwn(release.on, 'workflow_dispatch'), true)
  assert.equal(release.permissions.contents, 'write')
  assert.equal(release.permissions['pull-requests'], 'write')
  assert.equal(release.permissions.issues, 'write')
  // 两道 dev 守卫。job 级 if 挡住 workflow_dispatch 从别的分支手点时把那棵树推上 master；
  // target-branch 写死 dev 而不从 github.ref_name 推导，理由相同。
  assert.equal(release.jobs['release-please'].if, "github.ref_name == 'dev'")
  assert.equal(
    release.jobs['release-please'].steps[0].with?.['target-branch'],
    'dev'
  )
  assert.equal(
    release.jobs['release-please'].steps[0].uses,
    'googleapis/release-please-action@v4'
  )
  // 构建产物推到 master：远端只有 dev / docs / master / preview 四条线，dev 走 preview、master 是稳定线。
  const releasePublish = release.jobs['release-please'].steps.at(-1)
  assert.equal(publishBranchOf(releasePublish), 'master')
  // master 推送前必须清空 .git/.github 之外的过期产物，防止旧版删除的文件永久残留在 master
  assert.doesNotMatch(releasePublish?.uses ?? '', /^peaceiris\/actions-gh-pages/, 'master 推送不能复用 keep_files: true 的 actions-gh-pages，会累积历史残留文件')
  assert.match(releasePublish?.run ?? '', /entry === '\.git' \|\| entry === '\.github'/, 'master 推送前必须只保留 .git 与 .github 并清掉其余过期产物')

  assert.equal(stale.jobs.stale.steps[0].uses, 'actions/stale@v10')
  assert.equal(stale.permissions.issues, 'write')
  assert.equal(stale.permissions['pull-requests'], 'write')
})

test('master 的产物提交信息自带上下文，不是 dev 那条 squash 信息', () => {
  const release = readWorkflow(releasePath)
  const publish = release.jobs['release-please'].steps.at(-1)
  assert.ok(publish?.run)
  assert.ok(publish.env)
  assert.doesNotMatch(publish.run, /\$\{\{/, 'master 推送步骤的 run 里不许直接内插表达式，应经 env 传入')
  const envSummary = JSON.stringify(publish.env)

  // 这一步只在 release_created 时执行，那一刻 dev 的 head 必然是 release-please
  // 的「chore(dev): release X.Y.Z (#N)」。直接搬它等于让 master 上每条产物提交都
  // 只写「版本号 PR 被合并了」—— 而 master 上除了产物什么都没有，提交信息是唯一线索。
  assert.doesNotMatch(
    envSummary,
    /github\.event\.head_commit\.message/,
    'master 的产物提交信息不能直接搬 dev 的 head_commit.message'
  )

  // tag / 版本 / 源提交三者都得在：翻 master 历史时要能一眼对上是哪个 tag、
  // 由哪个 dev 提交构建出来的。
  assert.match(envSummary, /steps\.release\.outputs\.tag_name/)
  assert.match(envSummary, /steps\.release\.outputs\.version/)
  assert.match(envSummary, /github\.sha/)
  assert.match(publish.run, /RELEASE_TAG/)
  assert.match(publish.run, /RELEASE_VERSION/)
  assert.match(publish.run, /SOURCE_SHA/)

  // 不许把 changelog 正文塞进提交信息：那是由提交信息/PR 标题拼出来的自由文本，
  // 几十行且内容不可控，而它已经随产物里的 CHANGELOG.md 和 Release 页发出去了。
  assert.doesNotMatch(
    envSummary,
    /steps\.release\.outputs\.body/,
    '不要把 changelog 正文塞进提交信息'
  )

  // 与 master 线不统一：preview 一次运行可能覆盖多个 dev 提交（一次推多个，或上一次被取消），要逐条列出。
  const preview = readWorkflow(previewPath)
  const previewSteps = preview.jobs['build-and-push'].steps
  assert.match(
    previewSteps.at(-1)?.with?.full_commit_message ?? '',
    /^\$\{\{ steps\.message\.outputs\.message \}\}$/,
    'preview 的提交信息必须来自 message 步骤，head_commit 只代表这次推送的最后一个提交'
  )
  const messageStep = previewSteps.find(step => step.id === 'message')
  assert.ok(messageStep, 'preview 缺少 id 为 message 的步骤')
  assert.ok(messageStep.run)
  assert.ok(previewSteps.indexOf(messageStep) < previewSteps.length - 1, 'message 步骤必须排在推送之前')
  // 起点认 preview 上次写下的源提交行；force push 后它不再是祖先，必须检测出来退回单提交。
  assert.match(messageStep.run, /源提交:/)
  assert.match(messageStep.run, /merge-base --is-ancestor/)
  // 正文是自由文本，固定分隔符能被同名的一行越界写输出，所以必须随机。
  assert.doesNotMatch(messageStep.run, /<<\s*['"]?EOF['"]?\s*$/m, '不许用固定的 EOF 分隔符写 $GITHUB_OUTPUT')
  assert.match(messageStep.run, /openssl rand|\$RANDOM|\/dev\/urandom/, '分隔符必须随机生成')
  // 上下文值经 env 传入，run 里直接内插会让值参与 shell 解析。
  assert.doesNotMatch(messageStep.run, /\$\{\{/, 'message 步骤的 run 里不许直接内插表达式')
  assert.match(messageStep.env?.BEFORE_SHA ?? '', /^\$\{\{ github\.event\.before \}\}$/)
})

test('published artifacts are stamped with the branch they ship to, not the branch they build from', () => {
  const buildMetadataSource = readFileSync('src/module/tooling/build-metadata.ts', 'utf8')
  // 压缩包安装（没有 .git）判断发布通道的唯一依据就是这份烘进产物的元数据。
  assert.match(buildMetadataSource, /KKK_PUBLISH_BRANCH/)
  // 必须排在 GITHUB_REF_NAME 之前，否则在 CI 里永远轮不到它生效。
  assert.ok(
    buildMetadataSource.indexOf('KKK_PUBLISH_BRANCH') < buildMetadataSource.indexOf('GITHUB_REF_NAME'),
    'KKK_PUBLISH_BRANCH 必须比 GITHUB_REF_NAME 优先'
  )
  // preview 的 -rc.N 只在推送产物的 package.json 上，烘进元数据的版本号只能从 env 来，且必须压过源码树里的 version
  assert.match(buildMetadataSource, /KKK_PUBLISH_VERSION/)
  assert.ok(
    buildMetadataSource.indexOf('KKK_PUBLISH_VERSION') < buildMetadataSource.indexOf('packageJson.version'),
    'KKK_PUBLISH_VERSION 必须比 packageJson.version 优先'
  )
  const previewVerify = findStep(readWorkflow(previewPath), 'build-and-push', step => step.run === 'pnpm verify')
  assert.match(
    previewVerify.env?.KKK_PUBLISH_VERSION ?? '',
    /^\$\{\{ steps\.rc\.outputs\.version \}\}$/,
    'preview 的构建必须拿到 rc 步骤算出的版本号，否则 build-metadata 与产物 package.json 不一致'
  )
  const release = readWorkflow(releasePath)
  assertNoPublishVersion(findStep(release, 'release-please', step => step.run === 'pnpm verify'), 'release-please job')
  assertNoPublishVersion(findStep(release, 'release-gate', step => step.run === 'pnpm verify'), 'release-gate')

  for (const [path, jobName] of [[previewPath, 'build-and-push'], [releasePath, 'release-please']]) {
    const workflow = readWorkflow(path)
    const job = workflow.jobs[jobName]
    const publishBranch = publishBranchOf(job.steps.at(-1))
    assert.ok(publishBranch)
    const buildStep = findStep(workflow, jobName, step => (step.run ?? '').includes('pnpm verify'))

    assert.ok(buildStep, `${path}: 找不到执行 pnpm verify 的构建步骤`)
    // 两个发布工作流都在 dev 上构建，却把产物推到别的分支。烘进去的分支必须是
    // 「推到哪」而不是 GITHUB_REF_NAME 的「从哪构建」——否则 master 上的产物
    // 自称 dev，稳定版用户的错误卡片上通道全是 Dev。
    assert.equal(
      buildStep.env?.KKK_PUBLISH_BRANCH,
      publishBranch,
      `${path}: 构建步骤烘进去的分支必须等于 publish_branch（${publishBranch}）`
    )
  }
})

test('发布 workflow 删完 devDependencies 后、推送前，对要发的那份 package.json 跑依赖 pin 硬检查', () => {
  for (const [label, job] of [
    ['release-please job', readWorkflow(releasePath).jobs['release-please']],
    ['preview build-and-push job', readWorkflow(previewPath).jobs['build-and-push']]
  ] satisfies [string, Workflow['jobs'][string]][]) {
    const steps = job.steps
    const publish = steps.at(-1)
    assert.ok(publish)
    const publishDir = publishDirOf(publish)
    assert.ok(publishDir, `${label}: 找不到待推送产物目录`)
    const pruneIndex = steps.findIndex(step => step.run === 'pnpm pkg delete devDependencies')
    assert.ok(pruneIndex > 0, `${label}: 找不到删 devDependencies 的步骤`)
    assert.equal(steps[pruneIndex]['working-directory'], publishDir, `${label}: 删 devDependencies 的必须是要推送的那个目录`)

    const checks = steps.filter(step => (step.run ?? '').includes('check-dependency-pins'))
    assert.equal(checks.length, 1, `${label} 里应当恰好有一个依赖 pin 检查步骤`)
    const [check] = checks
    // 检查之后不能再有步骤改写产物，否则查过的就不是推出去的那份
    assert.equal(steps.indexOf(check), steps.length - 2, `${label}: 依赖 pin 检查必须紧贴在推送前`)
    assert.ok(steps.indexOf(check) > pruneIndex, `${label}: 依赖 pin 检查必须排在删 devDependencies 之后`)
    assert.equal(check.run, `node scripts/check-dependency-pins.ts ${publishDir}/package.json`, `${label}: 查的必须是 publish_dir 里那份，且不带 --soft`)
    assert.equal(check['working-directory'], undefined, label)
    assert.equal(check.env, undefined, `${label}: 硬检查不许经环境变量改变行为`)
    assert.equal(check['continue-on-error'], undefined, `${label}: 硬检查失败必须挡住推送`)
    assert.equal(expr(check.if), expr(publish.if), `${label}: 检查与推送的执行条件必须一致，不能出现推送了却跳过检查`)
  }
})

test('待发版时 release-gate 先跑 verify、依赖 pin 硬检查与 files 清单检查，过了 release-please 才建 Release 打 tag', () => {
  const release = readWorkflow(releasePath)
  const releaseJob = release.jobs['release-please']
  const gate = release.jobs['release-gate']
  assert.ok(gate, '缺少 release-gate job')
  // release-please 一跑就建 Release、打 tag（v2.41.0 那次 Release 比 verify 早 35 秒），检查必须在它之前跑完
  assert.ok([releaseJob.needs].flat().includes('release-gate'), 'release-please 必须 needs release-gate')
  assert.doesNotMatch(String(releaseJob.if), /always\(\)|failure\(\)|cancelled\(\)/, 'release-please 的条件不能绕过 gate 的失败')
  assert.equal(gate.if, releaseJob.if, 'gate 与 release-please 的分支条件必须一致')
  assert.equal(gate['continue-on-error'], undefined)
  // gate 跑的是待发版那份依赖的脚本；job 级 permissions 整体替换 workflow 级那三项 write，只留读
  assert.deepEqual(gate.permissions, { contents: 'read' }, 'release-gate 的令牌只能有 contents: read')

  const steps = gate.steps
  assert.ok(
    steps.every(step => !/^(googleapis\/release-please-action|peaceiris\/)/.test(step.uses ?? '')),
    'gate 只做检查，不建 Release、不推送'
  )
  const decideIndex = steps.findIndex(step => step.id === 'gate')
  assert.ok(decideIndex >= 0, 'release-gate 缺少 id 为 gate 的判定步骤')
  for (const step of steps.slice(0, decideIndex + 1)) {
    assert.equal(step.if, undefined, `${step.name}: 判定以前的步骤必须无条件执行`)
    assert.equal(step['continue-on-error'], undefined, `${step.name}: 判定以前的步骤失败必须让 gate 失败`)
  }

  // 判定先置 pending=true，只有读到版本号且 tag 确实存在才改成 false：任何一环出错都停在 true
  const decide = steps[decideIndex]
  assert.equal(decide.shell, 'bash')
  assert.ok(decide.run)
  const lines = decide.run.split('\n').map(line => line.trim()).filter(Boolean)
  const ifIndex = lines.findIndex(line => line.startsWith('if '))
  // 不带 --exit-code 时 ls-remote 查不到 tag 也退出 0，pending 会被误判成 false
  const lsRemoteIndex = lines.findIndex(line => line.includes('git ls-remote --exit-code --tags origin'))
  const falseIndex = lines.indexOf('pending=false')
  assert.equal(lines[0], 'pending=true', '判定步骤第一句必须先把 pending 置成 true')
  assert.equal(lines.filter(line => line.startsWith('pending=')).length, 2, '只许一处把 pending 改成 false')
  assert.ok(ifIndex > 0 && ifIndex <= lsRemoteIndex && lsRemoteIndex < falseIndex, 'tag 查询必须在 if 条件里，pending=false 只能写在它成立的分支')
  assert.equal(lines[falseIndex + 1], 'fi', 'pending=false 所在分支后面不能再有别的语句')
  assert.match(decide.run, /\.release-please-manifest\.json/)
  assert.doesNotMatch(decide.run, /(^|[\s;&|])exit(\s|;|$)/m, '判定步骤不许提前 exit：出错要落到 pending=true')
  assert.doesNotMatch(decide.run, /\$\{\{/, '判定步骤的 run 里不许直接内插表达式')
  assert.equal(lines.at(-1), 'echo "pending=$pending" >> "$GITHUB_OUTPUT"')

  const checks = steps.slice(decideIndex + 1)
  for (const step of checks) {
    // 用 != 'false' 不用 == 'true'：判定步骤没写出输出时也按待发版跑检查
    assert.equal(expr(step.if), "steps.gate.outputs.pending != 'false'", `${step.name}: 判定之后的步骤必须以 pending 为条件`)
    assert.equal(step['continue-on-error'], undefined, `${step.name}: 检查失败必须让 gate 失败`)
  }
  const install = checks.findIndex(step => step.run === 'pnpm install --frozen-lockfile')
  const verify = checks.findIndex(step => step.run === 'pnpm verify')
  const files = checks.findIndex(step => /packageJson\.files/.test(step.run ?? '') && /existsSync/.test(step.run ?? '') && /throw new Error/.test(step.run ?? ''))
  const pins = checks.filter(step => (step.run ?? '').includes('check-dependency-pins'))
  assert.ok(install >= 0 && verify > install, 'gate 里要先装依赖再跑 pnpm verify')
  // lib 由 verify 构建出来，files 清单里有它，所以存在性检查只能排在 verify 之后
  assert.ok(files > verify, 'files 清单存在性检查必须排在 pnpm verify 之后')
  const publishBranch = publishBranchOf(releaseJob.steps.at(-1))
  assert.ok(publishBranch)
  assert.equal(checks[verify].env?.KKK_PUBLISH_BRANCH, publishBranch, 'gate 构建的必须是发布 job 要推的同一份产物')
  assertNoPublishVersion(checks[verify], 'release-gate')
  assert.equal(pins.length, 1, 'gate 里应当恰好有一个依赖 pin 检查步骤')
  assert.equal(pins[0].run, 'node scripts/check-dependency-pins.ts package.json', 'gate 的依赖 pin 检查必须是硬模式')
  assert.equal(pins[0].env, undefined, '硬检查不许经环境变量改变行为')
})

test('release job 只在正式版时构建并推 master，beta 只留 release-please 打的 tag 与 Pre-release', () => {
  const steps = readWorkflow(releasePath).jobs['release-please'].steps
  // action 不输出 prerelease 标志，只能看版本号里有没有 `-`；漏改一步，beta 合并时那一步就会单独执行
  const stableOnly = "steps.release.outputs.release_created && !contains(steps.release.outputs.version, '-')"
  assert.equal(steps[0].id, 'release', 'release-please action 必须是第一步')
  assert.equal(steps[0].if, undefined, 'release-please action 本身必须无条件执行')
  assert.ok(steps.length > 1)
  for (const step of steps.slice(1)) {
    assert.equal(expr(step.if), stableOnly, `${step.name}: 只许在正式版发布时执行`)
  }
  const publish = steps.at(-1)
  assert.ok(publish)
  assert.equal(publish.with?.tag_name, undefined, 'tag 归 release-please 管，推 master 时不许再打')
  assert.doesNotMatch(publish.run ?? '', /\bgit tag\b/, 'tag 归 release-please 管，推 master 时不许再打')
})

test('preview 由 CI 现算 -rc.N，只盖在推送产物上，并随推送打同名 tag', () => {
  const preview = readWorkflow(previewPath)
  const release = readWorkflow(releasePath)
  const steps = preview.jobs['build-and-push'].steps
  const publish = steps.at(-1)
  assert.ok(publish?.with)
  // 从别的分支手点 workflow_dispatch 会把那棵树推上 preview 并留下永久的 rc tag，算号守卫拦不住（号照样更大）
  assert.equal(preview.jobs['build-and-push'].if, "github.ref_name == 'dev'", 'preview job 必须只在 dev 上运行，if 表达式逐字一致')

  const rcSteps = steps.filter(step => step.id === 'rc')
  assert.equal(rcSteps.length, 1, 'preview 里应当恰好有一个 id 为 rc 的步骤')
  const [rc] = rcSteps
  const rcIndex = steps.indexOf(rc)
  const setupNodeIndex = steps.findIndex(step => (step.uses ?? '').startsWith('actions/setup-node@'))
  const installIndex = steps.findIndex(step => step.run === 'pnpm install --frozen-lockfile')
  // 算号只用 git 与 node 内置模块，排在 install 之前：守卫失败时不白跑 install 与 pnpm check
  assert.ok(setupNodeIndex >= 0 && setupNodeIndex < rcIndex && rcIndex < installIndex, 'rc 步骤必须在 setup-node 之后、install 之前')
  assert.equal(rc.shell, 'bash')
  assert.ok(rc.run)

  const rcLines = rc.run.split('\n').map(line => line.trim())
  // 正式 tag 从 HEAD^ 找：正式版合并提交上不论 tag 先到后到都算出 X-rc.N（小于 X）
  const describeLine = rcLines.find(line => line.includes('git describe'))
  assert.ok(describeLine?.includes("--exclude '*-*' HEAD^"), 'describe 必须排除 beta tag 并从 HEAD^ 找正式 tag')
  for (const needle of ['.release-please-manifest.json', 'refs/remotes/origin/preview:package.json', 'git ls-remote --exit-code --tags', 'version=']) {
    assert.ok(rc.run.includes(needle), `rc 步骤缺少 ${needle}`)
  }
  assert.doesNotMatch(rc.run, /\$\{\{/, 'rc 步骤的 run 里不许直接内插表达式')
  // previous 是守卫的比较对象，取不到就必须失败；message 步骤那条 `if git fetch` 能容忍失败，是因为它有回退
  const fetchIndex = rcLines.findIndex(line => line.includes('git fetch'))
  assert.equal(rcLines[fetchIndex], "git fetch --quiet origin '+refs/heads/preview:refs/remotes/origin/preview'", 'rc 步骤的 fetch 必须独占一行、失败即退出')
  const beforeFetch = rcLines.slice(0, fetchIndex)
  assert.equal(beforeFetch.filter(line => /^if\s/.test(line)).length, beforeFetch.filter(line => line === 'fi').length, 'rc 步骤的 fetch 不许包在 if 里')
  // ls-remote --exit-code 只有 2 表示没有这个 tag；0 是已存在、其余是查询失败，放行任何一种都会撞已有 tag 或带病推送
  const lsRemoteIndex = rcLines.findIndex(line => line.startsWith('git ls-remote '))
  assert.deepEqual(rcLines.slice(lsRemoteIndex - 1, lsRemoteIndex + 3), ['set +e', 'git ls-remote --exit-code --tags origin "refs/tags/v$version" > /dev/null', 'status=$?', 'set -e'], 'ls-remote 的退出码必须在关掉 -e 时紧接着原样存进 status')
  assert.equal(rcLines[lsRemoteIndex + 3], 'if [ "$status" -ne 2 ]; then', 'ls-remote 只许退出码 2（tag 不存在）放行，判据必须是 -ne 2')
  assert.equal(rcLines[rcLines.indexOf('fi', lsRemoteIndex) - 1], 'exit 1', 'ls-remote 退出码不是 2 时必须让步骤失败')

  // dev 树里的 package.json 与 manifest 归 release-please 管，盖号只许发生在 preview 的推送目录里
  const stamps = [preview, release].flatMap(workflow => Object.values(workflow.jobs).flatMap(job => job.steps))
    .filter(step => (step.run ?? '').includes('pkg set') && (step.run ?? '').includes('version='))
  assert.equal(stamps.length, 1, '两个 workflow 里应当恰好有一个盖版本号的步骤')
  const [stamp] = stamps
  const stampIndex = steps.indexOf(stamp)
  const pruneIndex = steps.findIndex(step => step.run === 'pnpm pkg delete devDependencies')
  const pinIndex = steps.findIndex(step => (step.run ?? '').includes('check-dependency-pins'))
  assert.ok(stampIndex >= 0, '盖版本号的步骤必须在 preview 里')
  assert.equal(stamp['working-directory'], publish.with.publish_dir, '盖号只许改要推送的那个目录')
  assert.ok(pruneIndex >= 0 && pruneIndex < stampIndex && stampIndex < pinIndex, '盖号必须排在删 devDependencies 之后、依赖 pin 检查之前')
  assert.deepEqual(Object.keys(stamp.env ?? {}), ['KKK_PUBLISH_VERSION'], '盖号步骤只许经 env 拿 rc 版本号')
  assert.ok(stamp.env)
  assert.match(stamp.env.KKK_PUBLISH_VERSION, /^\$\{\{ steps\.rc\.outputs\.version \}\}$/, '盖号步骤的版本号必须来自 rc 步骤')
  // 回读是盖号的唯一校验：它前面任何一行短路、它自己被 `|| true` 吞掉、或整步 continue-on-error，盖错的号都会原样推上 preview
  assert.ok(stamp.run)
  const stampLines = stamp.run.split('\n').map(line => line.trim()).filter(Boolean)
  assert.match(stampLines.at(-1) ?? '', /^node -e "const v = require\('\.\/package\.json'\)\.version; if \(v !== process\.env\.KKK_PUBLISH_VERSION\) throw new Error\([^"]*\)"$/, '盖号步骤最后一行必须是回读校验，且不许带任何短路前后缀')
  assert.deepEqual(stampLines.slice(0, -1), ['pnpm pkg set "version=$KKK_PUBLISH_VERSION"'], '回读之前只许有 pnpm pkg set 这一行，不许有 || true、; true、exit 0 之类的短路')
  assert.equal(stamp['continue-on-error'], undefined, '盖号步骤不许 continue-on-error，回读失败必须拦下推送')

  // rc 后缀与 release-please 的 vX.Y.Z / vX.Y.Z-beta.N 互斥，打在 preview 的提交上，dev 历史里不可达
  assert.match(publish.with.tag_name ?? '', /^v\$\{\{ steps\.rc\.outputs\.version \}\}$/, 'preview 推送必须打 v<rc 版本号> 的 tag')
  assert.match(publish.with.tag_message ?? '', /\$\{\{ steps\.rc\.outputs\.version \}\}/, 'tag 说明里要有 rc 版本号')
  assert.match(publish.with.tag_message ?? '', /\$\{\{ github\.sha \}\}/, 'tag 说明里要有源提交')
})

test('rc 步骤的算号脚本取正式 tag 的 patch+1 与 manifest 核心版本中较大者，并且必须大于 preview 上一版', () => {
  const rc = findStep(readWorkflow(previewPath), 'build-and-push', step => step.id === 'rc')
  assert.ok(rc.run)
  // 直接跑 workflow 里那段 heredoc，不复制实现：复制的话改了 yml 而测试还绿
  const heredoc = /node - <<'NODE'\n([\s\S]*?)\n\s*NODE/.exec(rc.run)
  assert.ok(heredoc, 'rc 步骤里找不到以 NODE 为终止符的 node heredoc')
  const body = heredoc[1].split('\n')
  const indent = Math.min(...body.filter(line => line.trim()).map(line => /^ */.exec(line)?.[0].length ?? 0))
  const input = body.map(line => line.slice(indent)).join('\n')

  const regress = /拒绝倒退/
  const unparsable = /无法解析版本输入/
  const cases: [string, string, string, string, string | RegExp, string][] = [
    ['v2.41.0', '16', '2.41.0', '2.41.0', '2.41.1-rc.16', '今天的实际值'],
    ['v2.41.0', '3', '2.42.0-beta.0', '2.41.1-rc.2', '2.42.0-rc.3', '合 beta PR 后 rc 要大于 beta'],
    ['v2.41.0', '6', '2.42.0', '2.42.0-rc.5', '2.42.0-rc.6', '正式版合并提交上 tag 还没被看见'],
    ['v2.42.0', '1', '2.42.0', '2.42.0-rc.6', '2.42.1-rc.1', '正式 tag 出现后进入下一个 patch'],
    ['v2.42.0', '2', '2.42.0', '2.42.0-rc.7', '2.42.1-rc.2', '合并提交与 tag 之间的竞态下一次自愈'],
    ['v2.41.0', '5', '2.41.0', '2.41.1-rc.5', regress, '同一提交重跑（相等）'],
    ['v2.41.0', '4', '2.41.0', '2.41.1-rc.5', regress, 'force push 后号倒退'],
    ['v2.41.0', '6', '2.42.0', '2.42.0', regress, 'preview 上已是正式版，缺 rc 段按无穷大'],
    ['v2.41.0', '7', '2.41.5', '2.42.0-rc.6', regress, 'Release-As 低于当前 base'],
    ['v2.41', '1', '2.41.0', '2.41.0', unparsable, '坏 STABLE_TAG'],
    ['v2.41.0', '', '2.41.0', '2.41.0', unparsable, '坏 SINCE'],
    ['v2.41.0', '1', 'undefined', '2.41.0', unparsable, 'manifest 读取失败时 node -p 打印 undefined'],
    ['v2.41.0', '1', '2.41.0', '2.42.0-beta.0', unparsable, 'preview 上出现 rc 以外的预发布号']
  ]
  const mismatches: string[] = []
  for (const [STABLE_TAG, SINCE, MANIFEST, PREVIOUS, expected, label] of cases) {
    const result = spawnSync(process.execPath, ['-'], {
      input, encoding: 'utf8', env: { ...process.env, STABLE_TAG, SINCE, MANIFEST, PREVIOUS }
    })
    // 失败行要按原因判：脚本本身语法坏了也是非零退出，只看退出码分不出来
    const ok = typeof expected === 'string'
      ? result.status === 0 && result.stdout.trim() === expected
      : result.status !== 0 && expected.test(result.stderr)
    if (!ok) {
      const error = result.stderr.split('\n').find(line => line.startsWith('Error')) ?? ''
      mismatches.push(`${label}（${STABLE_TAG}|${SINCE}|${MANIFEST}|${PREVIOUS}）：status=${result.status} stdout=${result.stdout.trim()} ${error}`)
    }
  }
  assert.deepEqual(mismatches, [])
})

test('build workflow command layers stay aligned with local validation', () => {
  const ci = readWorkflow(ciPath)
  const preview = readWorkflow(previewPath)
  const release = readWorkflow(releasePath)

  assert.deepEqual(ci.jobs.check.strategy?.matrix.os, [
    'ubuntu-latest',
    'windows-latest'
  ])
  assert.equal(
    findStep(ci, 'check', step => step.uses === 'pnpm/action-setup@v6').with
      ?.version,
    '9.15.9'
  )
  assert.equal(
    findStep(ci, 'check', step => step.uses === 'actions/setup-node@v7').with?.[
      'node-version'
    ],
    'lts/*'
  )
  assert.equal(
    findStep(ci, 'check', step => step.run?.startsWith('pnpm install')).run,
    'pnpm install --frozen-lockfile'
  )
  assert.equal(findStep(ci, 'check', step => step.run === 'pnpm check').run, 'pnpm check')

  for (const [workflow, jobName] of [
    [preview, 'build-and-push'],
    [release, 'release-please'],
    [release, 'release-gate']
  ] satisfies [Workflow, string][]) {
    assert.equal(
      findStep(workflow, jobName, step => step.uses === 'pnpm/action-setup@v6').with
        ?.version,
      '9.15.9'
    )
    assert.equal(
      findStep(workflow, jobName, step => step.uses === 'actions/setup-node@v7')
        .with?.['node-version'],
      'lts/*'
    )
    assert.equal(
      findStep(workflow, jobName, step => step.run?.startsWith('pnpm install')).run,
      'pnpm install --frozen-lockfile'
    )
    assert.equal(
      findStep(workflow, jobName, step => step.run === 'pnpm verify').run,
      'pnpm verify'
    )
  }
})

test('issue automation workflows request the minimum write permission', () => {
  for (const path of issueWorkflowPaths) {
    const workflow = readWorkflow(path)
    assert.deepEqual(workflow.permissions, { issues: 'write' }, path)
  }
})

test('issue 自动化不依赖 actions-cool，全部走官方 github-script', () => {
  // actions-cool/issues-helper 在 2026-05-19 被 GitHub 以违反 ToS 封禁（拉 action 就失败，
  // 三个流程每次都红）。同组织的 issues-similarity-analysis 一并换掉，避免再踩一次。
  for (const path of issueWorkflowPaths) {
    const workflow = readWorkflow(path)
    const uses = Object.values(workflow.jobs).flatMap(job => job.steps.map(step => step.uses))

    for (const entry of uses) {
      assert.doesNotMatch(entry ?? '', /^actions-cool\//, `${path}: 不许再用 actions-cool 的 action`)
    }
    assert.ok(
      uses.includes('actions/github-script@v9'),
      `${path}: 应当用 actions/github-script@v9 自己实现`
    )
  }
})

test('相似度算法能分开真重复对和仅共用模板前缀的无关对', async () => {
  const path = '.github/workflows/issue_similarity.yml'
  const step = readWorkflow(path).jobs['similarity-analysis'].steps[0]

  // 直接跑 workflow 里那段脚本，不复制一份实现 —— 复制的话改了 yml 而测试还绿，
  // 正是这个测试要防的情况。
  assert.ok(step.with?.script)
  const run = new Script(`(async () => {${step.with.script}})()`, { filename: path })

  // 真实标题。前四条是人工标注的重复对，后面是「只共用 issue 模板前缀」的无关对 ——
  // 照抄老 action 依赖的 compare-similarity 时，这些无关对全都过了阈值。
  const titles = {
    97: '[Bug?]: B站动态推送缓存没到24h就被清理导致重复发推送',
    93: 'b站动态存在重复推送问题',
    115: '[Bug?]: 偶现抖音解析错误403',
    106: '[Bug?]: 抖音解析报错',
    109: '[Bug?]: B站动态解析错误',
    100: '[Bug]: #kkk设置目前不能使用',
    84: '[Bug?]: 扫码登录的功能不能使用',
    73: '[Bug?]: ',
    128: 'test action',
    127: '[Bug?]: test'
  }
  const issues = Object.entries(titles).map(([number, title]) => ({
    number: Number(number), title
  }))

  const listForRepo = Symbol('listForRepo')
  const analyze = async (target: { number: number, title: string }): Promise<string | null> => {
    let posted: string | null = null
    const github = {
      paginate: async (fn: symbol) => (fn === listForRepo ? issues : []),
      rest: {
        issues: {
          listForRepo,
          listComments: Symbol('listComments'),
          createComment: async ({ body }: { body: string }) => { posted = body },
          updateComment: async () => {},
          deleteComment: async () => {}
        }
      }
    }
    await run.runInNewContext({
      github,
      context: { repo: { owner: 'o', repo: 'r' }, payload: { issue: target }, issue: { number: target.number } },
      core: { info: () => {}, setFailed: (message: string) => assert.fail(message) },
      process: { env: step.env }
    })
    return posted
  }

  const listed = async (number: number) => {
    const target = issues.find(issue => issue.number === number)
    assert.ok(target)
    const body = await analyze(target)
    return body ? [...body.matchAll(/#(\d+)/g)].map(match => Number(match[1])) : []
  }

  // 命中：#115/#106 是同一个抖音解析报错
  assert.deepEqual(await listed(115), [106])
  assert.deepEqual(await listed(106), [115])

  // 不许命中：这几条只共用模板前缀，语义无关
  for (const number of [109, 100, 84]) {
    assert.deepEqual(await listed(number), [], `#${number} 不该被判定为有相似 issue`)
  }

  // 剥掉模板前缀后内容为空/过短的标题不参与比较，否则它和谁都「相似」
  assert.deepEqual(await listed(73), [], '空标题不该匹配任何 issue')
  assert.deepEqual(await listed(127), [], '过短标题不该匹配任何 issue')
})

test('欢迎流程用 listForRepo 判定首次提 issue，不用最终一致的 search', () => {
  const script = readWorkflow('.github/workflows/issue_welcome.yml')
    .jobs['issue-welcome'].steps[0].with?.script
  assert.ok(script)

  // search 走最终一致的索引，而这个流程在 issues.opened 的瞬间就跑（实测 #128 创建于
  // 05:34:17、workflow 05:34:19 触发，只差 2 秒）。新 issue 还没进索引时，老作者会被算成
  // 「第一次」而重复收到欢迎。listForRepo 读主库，强一致。
  assert.doesNotMatch(
    script,
    /search\.issuesAndPullRequests/,
    '不要用 search 判定首次：索引是最终一致的，开 issue 当场查不到自己'
  )
  assert.match(script, /issues\.listForRepo/)
  assert.match(script, /creator:\s*author/)
  // creator= 会把 PR 一起带回来（PR 也是 issue），必须自己剔掉；且不能靠 user.login
  // 过滤 —— 机器人代开的 PR 那一项是 Copilot 而不是 creator。
  assert.match(
    script,
    /filter\(\s*item\s*=>\s*!item\.pull_request\s*\)/,
    'listForRepo 的结果含 PR，必须按 pull_request 字段剔掉'
  )
})

test('development branch does not enforce generated lib drift', () => {
  const packageJson = readJson('package.json')
  const ci = readWorkflow(ciPath)

  assert.equal(existsSync('src/scripts/check-generated.ts'), false)
  assert.equal(existsSync('lib/scripts/check-generated.js'), false)
  assert.equal(Object.hasOwn(packageJson.scripts, 'verify:generated'), false)
  assert.equal(packageJson.scripts.verify, 'pnpm check')
  assert.equal(
    ci.jobs.check.steps.some(step => step.name === 'Check generated lib for drift'),
    false
  )
})

test('release configuration and package file contract are present', () => {
  const packageJson = readJson('package.json')
  const releaseConfig = readJson('.release-please-config.json')
  const releaseManifest = readJson('.release-please-manifest.json')
  const tsconfig = readJson('tsconfig.json')

  assert.deepEqual(packageJson.files, [
    'index.js',
    'guoba.support.js',
    'package.json',
    'README.md',
    'CHANGELOG.md',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
    'lib',
    'webadapter/index.js',
    'webadapter/kkk.html',
    'resources',
    'config/default_config'
  ])
  assert.equal(releaseConfig.packages['.']['release-type'], 'node')
  // dev 出 beta：不写 versioning 就是默认策略，它不读 prerelease 两个键，照样出正式号
  const releasePackage = releaseConfig.packages['.']
  assert.equal(releasePackage.versioning, 'prerelease')
  assert.equal(releasePackage.prerelease, true)
  assert.equal(releasePackage['prerelease-type'], 'beta.0')
  // 配置里的 release-as 永久生效，此后每次发布都算出同一个号、撞上已有 tag；指定版本只走提交页脚 Release-As
  assert.equal('release-as' in releasePackage, false, 'release-as 不许写进 packages["."]')
  assert.equal('release-as' in releaseConfig, false, 'release-as 不许写进配置顶层')
  assert.equal(releaseManifest['.'], packageJson.version)

  assert.equal(tsconfig.compilerOptions.target, 'ES2024')
  assert.equal(tsconfig.compilerOptions.module, 'ESNext')
  assert.equal(tsconfig.compilerOptions.moduleResolution, 'Bundler')
  // '~/*' 曾经和 '@/*' 指向同一个目录，src/ 里一处都没用过，已删除；
  // 保留一个别名根，外加富文本入口。
  // 注意 '@kkk/richtext' 在 src 侧只能指向 rootDir(./src) 内部的 react-free 核心：
  // 从 src/ import ktr/ 下的 .ts 会 TS6059（emit 落到 outDir 之外）。上游用 pnpm
  // workspace 包绕开这个限制，本仓库是宿主 Yunzai 工作区里的单包插件，不能自己再开
  // workspace root，所以改成同一个说明符按 tsconfig 分别解析，见下一个断言。
  assert.deepEqual(tsconfig.compilerOptions.paths, {
    '@/*': ['./src/*'],
    '@kkk/richtext': ['./src/richtext/index.ts']
  })
  assert.equal(tsconfig.compilerOptions.moduleDetection, 'force')
  assert.equal(tsconfig['tsc-alias'].resolveFullPaths, true)
  assert.equal(packageJson.scripts.build, 'node scripts/cli.ts build')
  assert.match(readFileSync('scripts/cli.ts', 'utf8'), /'tsc-alias'/)
  assert.ok(packageJson.devDependencies['tsc-alias'])

  // vitest.config.ts 明确把 tests/contracts/**/*.test.mjs、*.node.test.ts 与 *.node.test.mts 排除掉交给 node --test，
  // 所以没有这个脚本的话，包括本文件在内的整批契约测试没有任何东西会运行。
  // 它现在是 `check` 的最后一步（tests/ 已经进仓库），排在 build 之后：
  // react-template-dist.node.test.ts 断言的是 lib/ 里的产物。
  assert.equal(packageJson.scripts['test:dist'], 'node --test tests/contracts/*.test.mjs tests/contracts/*.node.test.ts tests/contracts/*.node.test.mts')
})

test('@kkk/richtext resolves to the react-free core on the src side and to the ktr barrel on the template side', () => {
  // 上游把 richtext 做成 pnpm workspace 包 @kkk/richtext，core 和模板都 import 同一个说明符。
  // 本仓库不能开自己的 workspace root（宿主 Yunzai 工作区里的单包插件，bare `pnpm install`
  // 会动到正在运行的 bot 的 node_modules），于是改成：核心留在 rootDir(./src) 内，同一个
  // 说明符按 tsconfig / bundler 分别解析。两边的 import 写法因此和上游完全一致。
  // 编译期：src 侧（会 emit，受 rootDir 约束）指核心，模板侧指 barrel。
  assert.equal(readJson('tsconfig.json').compilerOptions.paths['@kkk/richtext'][0], './src/richtext/index.ts')
  assert.equal(readJson('contracts/tsconfig.json').compilerOptions.paths['@kkk/richtext'][0], '../ktr/richtext/index.ts')
  // tests/tsconfig.json 覆盖 src/ 和 tests/，必须和 vitest 的运行期解析一致，
  // 否则测试里 import React 渲染器会「类型通过、运行期报错」。
  assert.equal(readJson('tests/tsconfig.json').compilerOptions.paths['@kkk/richtext'][0], '../src/richtext/index.ts')

  // 运行期：vitest 解析到核心，ktr 的 vite 构建解析到 barrel。
  assert.match(
    readFileSync('vitest.config.ts', 'utf8'),
    /find:\s*'@kkk\/richtext',\s*replacement:\s*`\$\{srcDir\}\/richtext\/index\.ts`/
  )
  assert.match(
    readFileSync('karin.template.ts', 'utf8'),
    /find:\s*'@kkk\/richtext',\s*replacement:\s*resolve\(root,\s*'ktr\/richtext\/index\.ts'\)/
  )

  // barrel 必须真的建立在核心之上，否则两条解析路径会各自漂移出两套类型。
  assert.match(
    readFileSync('ktr/richtext/index.ts', 'utf8'),
    /export \* from '\.\.\/\.\.\/src\/richtext'/
  )
  // ktr/richtext/react 只允许留 React 渲染器；types/parse 已经搬到 src 侧。
  assert.equal(existsSync('src/richtext/types.ts'), true)
  assert.equal(existsSync('src/richtext/parse/index.ts'), true)
  assert.equal(existsSync('ktr/richtext/types.ts'), false)
  assert.equal(existsSync('ktr/richtext/parse/index.ts'), false)
})

test('tsconfig.json stays comment-free because the template build JSON.parses it', () => {
  // scripts/template-build.ts 会 JSON.parse tsconfig.json、删掉 rootDir 再写回，
  // 用的是原生 JSON.parse，不吃 JSONC。往 tsconfig.json 里加 // 注释会直接把
  // `pnpm template:build`（以及 build / check）打挂，所以这里守住。
  const source = readFileSync('tsconfig.json', 'utf8')
  assert.doesNotThrow(() => JSON.parse(source), 'tsconfig.json 必须是严格 JSON（不能有注释）')
  assert.match(
    readFileSync('scripts/template-build.ts', 'utf8'),
    /JSON\.parse\(original\)/
  )
})
