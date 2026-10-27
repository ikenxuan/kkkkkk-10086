import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const PROBE_PREFIX = 'kkk-preview-message-'
const OWNER_MARKER = '.kkk-preview-message-owner'
const ZERO_SHA = '0'.repeat(40)
const toPosix = (path: string): string => path.replaceAll('\\', '/')
// 直接跑 workflow 里那段 run，不复制实现：复制的话改了 yml 而测试还绿。
const step: { run: string, env?: Record<string, string> } | undefined = parse(readFileSync(join(repositoryRoot, '.github/workflows/build-push-preview.yml'), 'utf8'))
  .jobs['build-and-push'].steps.find((item: { id?: string }) => item.id === 'message')

/**
 * 找能跑这段 step 的 bash：Windows 上 PATH 里的 bash 可能是 WSL 的，只认 Git for Windows 自带那份。
 * @returns bash 可执行文件，找不到为 null
 */
const findBash = (): string | null => {
  let candidate = 'bash'
  if (process.platform === 'win32') {
    const execPath = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout?.trim()
    if (!execPath) return null
    candidate = join(execPath, '../../../bin/bash.exe')
  }
  const probe = spawnSync(candidate, ['-c', 'command -v git && command -v openssl'], { encoding: 'utf8' })
  return probe.status === 0 ? candidate : null
}

/**
 * 只删本次新建的探针：父目录、前缀、owner 标记三者都对上才动手；目录里有任何链接就拒删。
 * @param root 探针目录
 * @param owner 建目录时写进标记文件的随机值
 */
const removeProbe = (root: string, owner: string): void => {
  assert.equal(realpathSync(dirname(root)), realpathSync(tmpdir()), `探针不在系统临时目录：${root}`)
  assert.ok(basename(root).startsWith(PROBE_PREFIX), `探针目录名不对：${root}`)
  assert.equal(readFileSync(join(root, OWNER_MARKER), 'utf8'), owner, `探针 owner 对不上，拒删：${root}`)
  const links = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(name => lstatSync(join(root, name)).isSymbolicLink())
  assert.deepEqual(links, [], `探针里出现了链接，拒删：${root}`)
  rmSync(root, { recursive: true })
}

/**
 * 按 runner 解析 $GITHUB_OUTPUT 的规则读回全部输出；格式非法直接失败，与 runner 让该步骤失败一致。
 * @param text 输出文件全文
 * @returns 输出名到值
 */
const readOutputs = (text: string): Map<string, string> => {
  const lines = text.split('\n')
  const outputs = new Map<string, string>()
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (line === '') continue
    const equals = line.indexOf('=')
    const heredoc = line.indexOf('<<')
    if (heredoc > 0 && (equals < 0 || heredoc < equals)) {
      const delimiter = line.slice(heredoc + 2)
      const end = lines.indexOf(delimiter, index + 1)
      assert.ok(end > index, `$GITHUB_OUTPUT 的分隔符 ${delimiter} 没有闭合`)
      outputs.set(line.slice(0, heredoc), lines.slice(index + 1, end).join('\n'))
      index = end
    } else {
      assert.ok(equals > 0, `$GITHUB_OUTPUT 第 ${index + 1} 行格式非法：${line}`)
      outputs.set(line.slice(0, equals), line.slice(equals + 1))
    }
  }
  return outputs
}

const bash = findBash()

test('preview 提交信息列出本次覆盖的全部 dev 提交，起点认源提交行并防 force push 与分隔符越界', {
  skip: bash ? false : '找不到带 git 与 openssl 的 bash（Windows 需要 Git for Windows 自带的 bash）'
}, async t => {
  assert.ok(step, 'build-push-preview.yml 里找不到 id 为 message 的步骤')
  const owner = randomUUID()
  const root = mkdtempSync(join(tmpdir(), PROBE_PREFIX))
  writeFileSync(join(root, OWNER_MARKER), owner)
  const origin = join(root, 'origin.git')
  const work = join(root, 'work')
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'kkk',
    GIT_AUTHOR_EMAIL: 'kkk@example.invalid',
    GIT_COMMITTER_NAME: 'kkk',
    GIT_COMMITTER_EMAIL: 'kkk@example.invalid'
  }
  const git = (...args: string[]): string => {
    const result = spawnSync('git', ['-C', work, ...args], { env, encoding: 'utf8' })
    assert.equal(result.status, 0, `git ${args.join(' ')} 失败：${result.stderr}`)
    return result.stdout.trim()
  }
  const messageFile = join(root, 'message.txt')
  const commit = (message: string): string => {
    writeFileSync(messageFile, message)
    git('commit', '--allow-empty', '-q', '-F', messageFile)
    return git('rev-parse', 'HEAD')
  }
  const setPreview = (message: string): void => {
    writeFileSync(messageFile, message)
    git('push', '-q', '--force', 'origin', `${git('commit-tree', 'HEAD^{tree}', '-F', messageFile)}:refs/heads/preview`)
  }
  const short = (sha: string): string => git('rev-parse', '--short', sha)
  const run = (before: string): string => {
    const script = join(root, 'step.sh')
    const output = join(root, `output-${randomUUID()}`)
    writeFileSync(script, step.run)
    writeFileSync(output, '')
    // bash 为 null 时整个用例已被 skip，走不到这里
    const result = spawnSync(bash!, ['--noprofile', '--norc', '-eo', 'pipefail', toPosix(script)], {
      cwd: work,
      encoding: 'utf8',
      env: { ...env, ...step.env, BEFORE_SHA: before, GITHUB_SHA: git('rev-parse', 'HEAD'), GITHUB_OUTPUT: toPosix(output) }
    })
    assert.equal(result.status, 0, `message 步骤失败：${result.stderr}`)
    const outputs = readOutputs(readFileSync(output, 'utf8'))
    assert.deepEqual([...outputs.keys()], ['message'], '$GITHUB_OUTPUT 只能有 message 一个输出')
    // 上一条断言已钉死 message 是唯一输出
    return outputs.get('message')!
  }

  try {
    spawnSync('git', ['init', '-q', '--bare', origin], { env })
    spawnSync('git', ['init', '-q', '-b', 'dev', work], { env })
    git('remote', 'add', 'origin', origin)
    const a = commit('chore: 起点')

    await t.test('preview 有源提交行，dev 之后新增 3 个 → 逐条列出且标题含 3', () => {
      setPreview(`build: 旧产物\n\n源提交: ${a}\n`)
      const shas = ['feat: 一', 'fix: 二', 'docs: 三'].map(commit)
      const head = shas.at(-1)
      // before 指向更晚的提交，用来证明源提交行优先于 before。
      const message = run(shas[1])
      t.diagnostic(`多提交样例：\n${message}`)
      assert.equal(message, [
        'build(preview): 合入 dev 的 3 个提交',
        '',
        `- ${short(shas[2])} docs: 三`,
        `- ${short(shas[1])} fix: 二`,
        `- ${short(shas[0])} feat: 一`,
        '',
        `源提交: ${head}`
      ].join('\n'))
    })

    await t.test('只新增 1 个 → 正文是该提交完整信息加源提交行', () => {
      setPreview(`build: 旧产物\n\n源提交: ${git('rev-parse', 'HEAD')}\n`)
      const head = commit('fix(x): 单个\n\n正文第一行\n正文第二行\n')
      const message = run(ZERO_SHA)
      t.diagnostic(`单提交样例：\n${message}`)
      assert.equal(message, `fix(x): 单个\n\n正文第一行\n正文第二行\n\n源提交: ${head}`)
    })

    await t.test('preview 没有源提交行 → 退到 before', () => {
      const before = git('rev-parse', 'HEAD')
      setPreview('fix(upload): 老格式的预览提交\n')
      const shas = ['feat: 四', 'feat: 五'].map(commit)
      const message = run(before)
      assert.match(message, /^build\(preview\): 合入 dev 的 2 个提交\n/)
      assert.equal(message.split('\n').filter(line => line.startsWith('- ')).length, 2)
      assert.ok(message.endsWith(`源提交: ${shas[1]}`))
    })

    await t.test('源提交不是祖先（force push 改写过 dev）→ 只算 1 个', () => {
      git('checkout', '-q', '-b', 'rewritten', a)
      const orphan = commit('feat: 被改写掉的提交')
      git('checkout', '-q', 'dev')
      setPreview(`build: 旧产物\n\n源提交: ${orphan}\n`)
      const head = commit('feat: 改写后的第一个')
      // before 给一个能算出多个提交的祖先：源提交行存在时不许再退到 before。
      assert.equal(run(a), `feat: 改写后的第一个\n\n源提交: ${head}`)
    })

    await t.test('preview 不存在且 before 为空或全零（workflow_dispatch、新分支）→ 只算 1 个', () => {
      setPreview(`build: 旧产物\n\n源提交: ${a}\n`)
      git('fetch', '-q', 'origin', '+refs/heads/preview:refs/remotes/origin/preview')
      const stale = git('rev-parse', 'refs/remotes/origin/preview')
      git('push', '-q', 'origin', '--delete', 'preview')
      // 本地残留的 origin/preview 不能被当成起点：fetch 失败就不读它。
      git('update-ref', 'refs/remotes/origin/preview', stale)
      const head = git('rev-parse', 'HEAD')
      for (const before of ['', ZERO_SHA]) {
        assert.equal(run(before), `feat: 改写后的第一个\n\n源提交: ${head}`)
      }
    })

    await t.test('正文里有与常见分隔符同名的行 → 输出不越界', () => {
      setPreview(`build: 旧产物\n\n源提交: ${git('rev-parse', 'HEAD')}\n`)
      const body = 'fix: 注入\n\nEOF\nEND\nEOM\ninjected=pwned\n'
      const head = commit(body)
      assert.equal(run(''), `${body.trimEnd()}\n\n源提交: ${head}`)
    })

    await t.test('超过 50 个只列最新 50 条并注明省略数', () => {
      setPreview(`build: 旧产物\n\n源提交: ${git('rev-parse', 'HEAD')}\n`)
      const shas = Array.from({ length: 52 }, (_, index) => commit(`chore: 第 ${index + 1} 个`))
      const lines = run('').split('\n')
      assert.equal(lines[0], 'build(preview): 合入 dev 的 52 个提交')
      const listed = lines.filter(line => line.startsWith('- '))
      assert.equal(listed.length, 51)
      assert.equal(listed[0], `- ${short(shas[51])} chore: 第 52 个`)
      assert.equal(listed[49], `- ${short(shas[2])} chore: 第 3 个`)
      assert.match(listed[50], /另有 2 个较早的提交未列出/)
    })
  } finally {
    removeProbe(root, owner)
  }
  assert.equal(existsSync(root), false, `探针没删干净：${root}`)
})
