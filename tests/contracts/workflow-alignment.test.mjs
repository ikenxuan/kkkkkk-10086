import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { parse } from 'yaml'

// tsconfig 是 JSONC：tsc 允许注释，JSON.parse 不允许。这里剥掉整行 `//` 注释再解析
// （本仓库的 tsconfig 只用这一种注释形式，不做块注释/行尾注释处理，避免误伤字符串里的 `//`）。
const readJson = path => JSON.parse(
  readFileSync(path, 'utf8')
    .split('\n')
    .filter(line => !line.trim().startsWith('//'))
    .join('\n')
)
const readWorkflow = path => parse(readFileSync(path, 'utf8'))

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

const findStep = (workflow, jobName, predicate) =>
  workflow.jobs[jobName].steps.find(predicate)
// `if:` 带不带 `${{ }}` 在 GitHub 上等价，比较前统一剥掉
const expr = value => String(value ?? '').replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').trim()

test('dev publishes preview builds and owns the v4 release-please line', () => {
  assert.equal(existsSync(previewPath), true)
  assert.equal(existsSync(releasePath), true)
  assert.equal(existsSync(ciPath), true)
  // 旧路径不许回来。GitHub 按路径存 workflow 实体，ci.yml 那条实体的名字停在
  // 移植时的 'CI'，改回旧文件名等于把侧边栏那个错标签一起带回来。
  assert.equal(existsSync('.github/workflows/ci.yml'), false)
  // release-please.yml (v3, release-type: node) still lives on origin/master and is intentionally
  // NOT carried onto dev — dev's release line is release-and-push-build.yml (v4, manifest-driven).
  // Verify with: git ls-tree -r --name-only origin/master -- .github/workflows/
  assert.equal(existsSync('.github/workflows/release-please.yml'), false)
  assert.equal(existsSync('.github/workflows/issue_close.yml'), false)
  assert.equal(existsSync('.github/workflows/stale.yml'), true)

  const preview = readWorkflow(previewPath)
  const release = readWorkflow(releasePath)
  const stale = readWorkflow('.github/workflows/stale.yml')

  assert.deepEqual(preview.on.push.branches, ['dev'])
  assert.equal(Object.hasOwn(preview.on, 'workflow_dispatch'), true)
  assert.equal(preview.permissions.contents, 'write')
  assert.equal(
    preview.jobs['build-and-push'].steps.at(-1).with.publish_branch,
    'preview'
  )

  // A workflow only ever runs from a branch that contains it, and this file exists on dev only.
  // Listening on master here meant the push trigger could never fire at all.
  assert.deepEqual(release.on.push.branches, ['dev'])
  assert.equal(Object.hasOwn(release.on, 'workflow_dispatch'), true)
  assert.equal(release.permissions.contents, 'write')
  assert.equal(release.permissions['pull-requests'], 'write')
  assert.equal(release.permissions.issues, 'write')
  // The two dev guards. workflow_dispatch defaults to the repo default branch (master) in the
  // Actions UI, so without the job-level `if` one manual run would open a v4 manifest release PR
  // against master, colliding with master's own v3 release-please.yml. `target-branch` is pinned
  // rather than derived from github.ref_name for the same reason.
  assert.equal(release.jobs['release-please'].if, "github.ref_name == 'dev'")
  assert.equal(
    release.jobs['release-please'].steps[0].with['target-branch'],
    'dev'
  )
  assert.equal(
    release.jobs['release-please'].steps[0].uses,
    'googleapis/release-please-action@v4'
  )
  // 构建产物推到 master：远端只有 dev / docs / master / preview 四条线，没有 release 分支
  // （核对方式：`git ls-remote --heads origin`）。dev 走 preview，master 是稳定线。
  assert.equal(
    release.jobs['release-please'].steps.at(-1).with.publish_branch,
    'master'
  )

  assert.equal(stale.jobs.stale.steps[0].uses, 'actions/stale@v10')
  assert.equal(stale.permissions.issues, 'write')
  assert.equal(stale.permissions['pull-requests'], 'write')
})

test('master 的产物提交信息自带上下文，不是 dev 那条 squash 信息', () => {
  const release = readWorkflow(releasePath)
  const message = release.jobs['release-please'].steps.at(-1).with.full_commit_message

  // 这一步只在 release_created 时执行，那一刻 dev 的 head 必然是 release-please
  // 的「chore(dev): release X.Y.Z (#N)」。直接搬它等于让 master 上每条产物提交都
  // 只写「版本号 PR 被合并了」—— 而 master 上除了产物什么都没有，提交信息是唯一线索。
  assert.doesNotMatch(
    message,
    /github\.event\.head_commit\.message/,
    'master 的产物提交信息不能直接搬 dev 的 head_commit.message'
  )

  // tag / 版本 / 源提交三者都得在：翻 master 历史时要能一眼对上是哪个 tag、
  // 由哪个 dev 提交构建出来的。
  assert.match(message, /steps\.release\.outputs\.tag_name/)
  assert.match(message, /steps\.release\.outputs\.version/)
  assert.match(message, /github\.sha/)

  // 不许把 changelog 正文塞进提交信息：那是由提交信息/PR 标题拼出来的自由文本，
  // 几十行且内容不可控，而它已经随产物里的 CHANGELOG.md 和 Release 页发出去了。
  assert.doesNotMatch(
    message,
    /steps\.release\.outputs\.body/,
    '不要把 changelog 正文塞进提交信息'
  )

  // 与 master 线不统一：preview 一次运行可能覆盖多个 dev 提交（一次推多个，或上一次被取消），要逐条列出。
  const preview = readWorkflow(previewPath)
  const previewSteps = preview.jobs['build-and-push'].steps
  assert.match(
    previewSteps.at(-1).with.full_commit_message,
    /^\$\{\{ steps\.message\.outputs\.message \}\}$/,
    'preview 的提交信息必须来自 message 步骤，head_commit 只代表这次推送的最后一个提交'
  )
  const messageStep = previewSteps.find(step => step.id === 'message')
  assert.ok(messageStep, 'preview 缺少 id 为 message 的步骤')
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

  for (const [path, jobName] of [[previewPath, 'build-and-push'], [releasePath, 'release-please']]) {
    const workflow = readWorkflow(path)
    const job = workflow.jobs[jobName]
    const publishBranch = job.steps.at(-1).with.publish_branch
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

test('发布 workflow 删完 devDependencies 后、推送 master 前，对要发的那份 package.json 跑依赖 pin 硬检查', () => {
  const steps = readWorkflow(releasePath).jobs['release-please'].steps
  const publish = steps.at(-1)
  const publishDir = publish.with.publish_dir
  const pruneIndex = steps.findIndex(step => step.run === 'pnpm pkg delete devDependencies')
  assert.ok(pruneIndex > 0, '找不到删 devDependencies 的步骤')
  assert.equal(steps[pruneIndex]['working-directory'], publishDir, '删 devDependencies 的必须是要推送的那个目录')

  const checks = steps.filter(step => (step.run ?? '').includes('check-dependency-pins'))
  assert.equal(checks.length, 1, 'release-please job 里应当恰好有一个依赖 pin 检查步骤')
  const [check] = checks
  // 检查之后不能再有步骤改写产物，否则查过的就不是推出去的那份
  assert.equal(steps.indexOf(check), steps.length - 2, '依赖 pin 检查必须紧贴在推送前')
  assert.ok(steps.indexOf(check) > pruneIndex, '依赖 pin 检查必须排在删 devDependencies 之后')
  assert.equal(check.run, `node scripts/check-dependency-pins.mjs ${publishDir}/package.json`, '查的必须是 publish_dir 里那份，且不带 --soft')
  assert.equal(check['working-directory'], undefined)
  assert.equal(check.env, undefined, '硬检查不许经环境变量改变行为')
  assert.equal(check['continue-on-error'], undefined, '硬检查失败必须挡住推送')
  assert.equal(expr(check.if), expr(publish.if), '检查与推送的执行条件必须一致，不能出现推送了却跳过检查')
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
  assert.equal(checks[verify].env?.KKK_PUBLISH_BRANCH, releaseJob.steps.at(-1).with.publish_branch, 'gate 构建的必须是发布 job 要推的同一份产物')
  assert.equal(pins.length, 1, 'gate 里应当恰好有一个依赖 pin 检查步骤')
  assert.equal(pins[0].run, 'node scripts/check-dependency-pins.mjs package.json', 'gate 的依赖 pin 检查必须是硬模式')
  assert.equal(pins[0].env, undefined, '硬检查不许经环境变量改变行为')
})

test('build workflow command layers stay aligned with local validation', () => {
  const ci = readWorkflow(ciPath)
  const preview = readWorkflow(previewPath)
  const release = readWorkflow(releasePath)

  assert.deepEqual(ci.jobs.check.strategy.matrix.os, [
    'ubuntu-latest',
    'windows-latest'
  ])
  assert.equal(
    findStep(ci, 'check', step => step.uses === 'pnpm/action-setup@v6').with
      .version,
    '9.15.9'
  )
  assert.equal(
    findStep(ci, 'check', step => step.uses === 'actions/setup-node@v7').with[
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
  ]) {
    assert.equal(
      findStep(workflow, jobName, step => step.uses === 'pnpm/action-setup@v6').with
        .version,
      '9.15.9'
    )
    assert.equal(
      findStep(workflow, jobName, step => step.uses === 'actions/setup-node@v7')
        .with['node-version'],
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
  const run = new Function(
    'github', 'context', 'core', 'process',
    `return (async () => {${step.with.script}})()`
  )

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
  const analyze = async target => {
    let posted = null
    const github = {
      paginate: async fn => (fn === listForRepo ? issues : []),
      rest: {
        issues: {
          listForRepo,
          listComments: Symbol('listComments'),
          createComment: async ({ body }) => { posted = body },
          updateComment: async () => {},
          deleteComment: async () => {}
        }
      }
    }
    await run(
      github,
      { repo: { owner: 'o', repo: 'r' }, payload: { issue: target }, issue: { number: target.number } },
      { info: () => {}, setFailed: message => assert.fail(message) },
      { env: step.env }
    )
    return posted
  }

  const listed = async number => {
    const body = await analyze(issues.find(i => i.number === number))
    return body ? [...body.matchAll(/#(\d+)/g)].map(m => Number(m[1])) : []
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
    .jobs['issue-welcome'].steps[0].with.script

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
    'resources',
    'config/default_config'
  ])
  assert.equal(releaseConfig.packages['.']['release-type'], 'node')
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
  assert.match(packageJson.scripts.build, /tsc-alias/)
  assert.ok(packageJson.devDependencies['tsc-alias'])

  // vitest.config.ts 明确把 tests/contracts/**/*.test.mjs 排除掉交给 node --test，
  // 所以没有这个脚本的话，包括本文件在内的整批契约测试没有任何东西会运行。
  // 它现在是 `check` 的最后一步（tests/ 已经进仓库），排在 build 之后：
  // react-template-dist.test.mjs 断言的是 lib/ 里的产物。
  assert.equal(packageJson.scripts['test:dist'], 'node --test tests/contracts/*.test.mjs')
})

test('@kkk/richtext resolves to the react-free core on the src side and to the ktr barrel on the template side', () => {
  // 上游把 richtext 做成 pnpm workspace 包 @kkk/richtext，core 和模板都 import 同一个说明符。
  // 本仓库不能开自己的 workspace root（宿主 Yunzai 工作区里的单包插件，bare `pnpm install`
  // 会动到正在运行的 bot 的 node_modules），于是改成：核心留在 rootDir(./src) 内，同一个
  // 说明符按 tsconfig / bundler 分别解析。两边的 import 写法因此和上游完全一致。
  const corePath = './src/richtext/index.ts'
  const barrelPath = './ktr/richtext/index.ts'

  // 编译期：src 侧（会 emit，受 rootDir 约束）指核心，模板侧指 barrel。
  assert.equal(readJson('tsconfig.json').compilerOptions.paths['@kkk/richtext'][0], corePath)
  assert.equal(readJson('tsconfig.template.json').compilerOptions.paths['@kkk/richtext'][0], barrelPath)
  // tsconfig.test.json 只 include src/ 和 tests/，必须和 vitest 的运行期解析一致，
  // 否则测试里 import React 渲染器会「类型通过、运行期报错」。
  assert.equal(readJson('tsconfig.test.json').compilerOptions.paths['@kkk/richtext'][0], corePath)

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
