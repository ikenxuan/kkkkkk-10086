import { createHash } from 'node:crypto'

import ts from 'typescript'

type ProtectedTag = 'param' | 'returns' | 'throws'
type TagCounts = Record<ProtectedTag, number>
type SyntaxTree = [ts.SyntaxKind, SyntaxTree[] | string]

/** 一段注释的原文与分类；pos/end 沿用 parser 给的范围 */
export interface CommentInfo extends ts.CommentRange {
  text: string
  jsdoc: boolean
  singleLine: boolean
  tags: TagCounts
}

/** 命名声明或带受保护标签的非命名归属 */
export interface Owner {
  file: string
  key: string
  name: string | undefined
  named: boolean
  line: number
  comments: CommentInfo[]
  declarationStyle: boolean
  fingerprint: string | undefined
  /** 遮自身名字并保留导入身份与变量声明上下文，避免误配 */
  renameFingerprint: string | undefined
}

/** 单个文件的分析结果 */
export interface SourceAnalysis {
  file: string
  masked: string
  comments: CommentInfo[]
  declarations: Owner[]
  anchors: Map<string, Owner>
  taggedAnchors: Owner[]
  parseErrors: string[]
  syntax: string
}

/** 文件 + 声明 key */
interface DeclarationRef {
  file: string
  key: string
}

/** comment-policy-moves.json 的三类登记；JSON 读进来没有类型保证，所以下面照旧逐项校验 */
export interface AuditOptions {
  fileMoves?: { from: string, to: string, reason: string }[]
  declarationMoves?: { from: DeclarationRef, to: DeclarationRef, reason: string }[]
  commentMoves?: { from: DeclarationRef & { comment: number }, to: DeclarationRef, reason: string, commentSha256?: string }[]
  comparisonAvailable?: boolean
}

type DeclarationMove = NonNullable<AuditOptions['declarationMoves']>[number]
type CommentMove = NonNullable<AuditOptions['commentMoves']>[number]

/** 一条保持性失败 */
interface Loss {
  file: string
  key: string
  line: number
  rule: string
  afterFile: string
  afterKey: string
  afterLine: number
  before?: number
  after?: number
}

/** 一处声明前多行非 JSDoc 注释 */
interface StyleViolation {
  file: string
  key: string
  line: number
  comments: string[]
}

/** 一次比较的完整结果 */
export interface AuditResult {
  beforeFiles: number
  afterFiles: number
  changedFiles: string[]
  historicalChangedFiles: string[]
  commentOnlyFiles: string[]
  pairs: { before: Owner, after: Owner, reason: string }[]
  losses: Loss[]
  mappingErrors: string[]
  styleViolations: StyleViolation[]
  existingStyleViolations: StyleViolation[]
  uncoveredStyleViolations: StyleViolation[]
  parseErrors: string[]
  removedDeclarations: Owner[]
  appliedDeclarationMoves: DeclarationMove[]
  inactiveDeclarationMoves: DeclarationMove[]
  appliedCommentMoves: CommentMove[]
  inactiveCommentMoves: CommentMove[]
}

/** 比较基准从哪来；读不到时带上原因 */
export interface HistorySource {
  requestedBase: string
  baseCommit?: string
  unavailableReason?: string
}

const protectedTags: ProtectedTag[] = ['param', 'returns', 'throws']
const isProtectedTag = (name: string): name is ProtectedTag => protectedTags.some(tag => tag === name)

/**
 * parser 的语法诊断挂在 SourceFile 上，但 typescript.d.ts 没把这个字段公开；几份契约都靠它判「源码能完整解析」。
 * @param source createSourceFile 的结果
 * @returns 解析期诊断，没有就是空数组
 */
export const parseDiagnosticsOf = (source: ts.SourceFile): readonly ts.DiagnosticWithLocation[] =>
  (source as ts.SourceFile & { parseDiagnostics: ts.DiagnosticWithLocation[] }).parseDiagnostics

const namedKinds = new Set([
  ts.SyntaxKind.VariableDeclaration, ts.SyntaxKind.Parameter, ts.SyntaxKind.BindingElement,
  ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ClassDeclaration, ts.SyntaxKind.ClassExpression,
  ts.SyntaxKind.InterfaceDeclaration, ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.TypeParameter, ts.SyntaxKind.PropertyDeclaration, ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.MethodDeclaration, ts.SyntaxKind.MethodSignature,
  ts.SyntaxKind.GetAccessor, ts.SyntaxKind.SetAccessor,
  ts.SyntaxKind.EnumDeclaration, ts.SyntaxKind.EnumMember, ts.SyntaxKind.ModuleDeclaration,
  ts.SyntaxKind.PropertyAssignment, ts.SyntaxKind.ShorthandPropertyAssignment,
  ts.SyntaxKind.ImportClause, ts.SyntaxKind.ImportSpecifier,
  ts.SyntaxKind.NamespaceImport, ts.SyntaxKind.ImportEqualsDeclaration, ts.SyntaxKind.ExportSpecifier
])

const isJSDocNode = (node: ts.Node): boolean => node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode
const identity = (owner: DeclarationRef): string => `${owner.file}::${owner.key}`
const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
const normalizeComment = (text: string): string => text.replaceAll('\r\n', '\n')

const syntaxTree = (node: ts.Node, source: ts.SourceFile, masked: string, hiddenName?: ts.Node): SyntaxTree => {
  if (node === hiddenName) return [ts.SyntaxKind.Identifier, '#name']
  const children = node.getChildren(source).filter(child => !isJSDocNode(child))
  if (children.length || node.kind > ts.SyntaxKind.LastToken) {
    return [node.kind, children.map(child => syntaxTree(child, source, masked, hiddenName))]
  }
  return [node.kind, masked.slice(node.getStart(source), node.end)]
}

const commentInfo = (range: ts.CommentRange, text: string): CommentInfo => {
  const raw = text.slice(range.pos, range.end)
  const jsdoc = raw.startsWith('/**')
  const tags: TagCounts = { param: 0, returns: 0, throws: 0 }
  if (jsdoc && raw.includes('@')) {
    const parsed = ts.createSourceFile('comment.ts', `${raw}\nfunction anchor() {}`, ts.ScriptTarget.Latest, true)
    // jsDoc 是 parser 挂上去的内部字段，公开 API 只有 getJSDocTags 一类按种类过滤的读法
    const anchor = parsed.statements[0] as (ts.Statement & { jsDoc?: ts.JSDoc[] }) | undefined
    for (const doc of anchor?.jsDoc ?? []) {
      for (const tag of doc.tags ?? []) {
        if (isProtectedTag(tag.tagName.text)) tags[tag.tagName.text]++
      }
    }
  }
  return { ...range, text: raw, jsdoc, singleLine: jsdoc && !/[\r\n]/.test(raw), tags }
}

/**
 * 在完整 parser 的节点边界取 trivia，不能让模板、正则或 JSX 正文变成注释。
 * @param file 只用于语法种类和定位，不会加载模块
 * @param text 源码原文，允许包含 NUL
 * @returns 注释、命名声明、非命名归属和完整语法指纹
 */
export const analyzeSource = (file: string, text: string): SourceAnalysis => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const ranges = new Map<number, ts.CommentRange>()
  const tokens: { start: number, end: number }[] = []
  const collect = (node: ts.Node): void => {
    if (isJSDocNode(node)) return
    for (const range of [
      ...ts.getLeadingCommentRanges(text, node.pos) ?? [],
      ...ts.getTrailingCommentRanges(text, node.end) ?? []
    ]) ranges.set(range.pos, range)
    const children = node.getChildren(source).filter(child => !isJSDocNode(child))
    if (!children.length && node.kind <= ts.SyntaxKind.LastToken) {
      tokens.push({ start: ts.isJsxText(node) ? node.pos : node.getStart(source), end: node.end })
    }
    for (const child of children) collect(child)
  }
  collect(source)
  tokens.sort((a, b) => a.start - b.start)
  let tokenIndex = 0
  const comments = [...ranges.values()].sort((a, b) => a.pos - b.pos).filter(range => {
    while (tokenIndex < tokens.length && tokens[tokenIndex].end <= range.pos) tokenIndex++
    return !tokens[tokenIndex] || tokens[tokenIndex].start >= range.end
  }).map(range => commentInfo(range, text))
  let previous = 0
  const pieces = []
  for (const comment of comments) {
    pieces.push(text.slice(previous, comment.pos), comment.text.replace(/[^\r\n]/g, ' '))
    previous = comment.end
  }
  pieces.push(text.slice(previous))
  const masked = pieces.join('')
  const cleanSource = ts.createSourceFile(file, masked, ts.ScriptTarget.Latest, true)
  const parseErrors = parseDiagnosticsOf(source).map(error => {
    const { line, character } = source.getLineAndCharacterOfPosition(error.start ?? 0)
    return `${file}:${line + 1}:${character + 1}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`
  })
  const commentByPosition = new Map(comments.map(comment => [comment.pos, comment]))
  const declarations: Owner[] = []
  const anchors = new Map<string, Owner>()
  const occurrences = new Map<string, number>()
  const claimedComments = new Set<number>()
  const candidates: Owner[] = []
  const calleeIdentity = (node: ts.Node): string => {
    if (ts.isIdentifier(node) || node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword) return node.getText(source)
    if (ts.isPropertyAccessExpression(node)) return `${calleeIdentity(node.expression)}.${node.name.text}`
    if (ts.isElementAccessExpression(node)) return `${calleeIdentity(node.expression)}[${node.argumentExpression.getText(source)}]`
    if (ts.isCallExpression(node)) return `${calleeIdentity(node.expression)}()`
    if (ts.isNewExpression(node)) return `new ${calleeIdentity(node.expression)}()`
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return calleeIdentity(node.expression)
    return `${ts.SyntaxKind[node.kind]}:${node.getText(source)}`
  }
  const visit = (node: ts.Node, namedParent = '', anchorParent = ''): void => {
    if (isJSDocNode(node)) return
    // namedKinds 里每种节点都有可选的 name；在这里取一次，不对每个 kind 单独收窄
    const declarationName = (node as ts.NamedDeclaration).name
    const named = namedKinds.has(node.kind) && Boolean(declarationName)
    const name = named && declarationName
      ? ('text' in declarationName ? declarationName.text : undefined) ?? declarationName.getText(source)
      : undefined
    let label = ts.SyntaxKind[node.kind]
    if (named) label += `:${name}`
    else {
      const expression = ts.isExpressionStatement(node) ? node.expression : node
      if (ts.isCallExpression(expression) || ts.isNewExpression(expression)) label += `:call:${calleeIdentity(expression.expression)}`
    }
    const callback = !named && (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isCallExpression(node.parent)
    if (callback) {
      const call = node.parent
      const literal = call.arguments.find(argument => ts.isStringLiteralLike(argument))
      label = `callback:${calleeIdentity(call.expression)}:${literal ? JSON.stringify(literal.text) : call.arguments.indexOf(node)}`
    }
    const prefix = named || callback ? namedParent : anchorParent
    const stem = `${prefix ? prefix + '/' : ''}${named ? '' : '@'}${label}`
    const ordinal = (occurrences.get(stem) ?? 0) + 1
    occurrences.set(stem, ordinal)
    const key = `${stem}#${ordinal}`
    let commentOwner: ts.Node = node
    if (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) && ts.isVariableStatement(node.parent.parent)) {
      commentOwner = node.parent.parent
    }
    const leading = (ts.getLeadingCommentRanges(text, commentOwner.pos) ?? [])
      .map(range => commentByPosition.get(range.pos)).filter((comment): comment is CommentInfo => Boolean(comment))
    const start = node.getStart(source)
    let renameFingerprint: string | undefined
    if (named && ts.isImportSpecifier(node)) {
      const clause = node.parent.parent
      renameFingerprint = digest(JSON.stringify([
        node.kind,
        (clause.parent.moduleSpecifier as ts.StringLiteral).text,
        (node.propertyName ?? node.name).text,
        clause.isTypeOnly || node.isTypeOnly
      ]))
    } else if (named) {
      const tree = syntaxTree(node, source, masked, declarationName)
      renameFingerprint = digest(JSON.stringify(
        ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent)
          ? [...tree, node.parent.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const), node.parent.parent.kind]
          : tree
      ))
    }
    const owner = {
      file,
      key,
      name,
      named,
      line: source.getLineAndCharacterOfPosition(start).line + 1,
      comments: leading,
      declarationStyle: named && !ts.isPropertyAssignment(node) && !ts.isShorthandPropertyAssignment(node),
      fingerprint: named ? JSON.stringify(syntaxTree(node, source, masked)) : undefined,
      renameFingerprint
    }
    anchors.set(key, owner)
    if (named) {
      declarations.push(owner)
      for (const comment of leading) claimedComments.add(comment.pos)
    } else if (!ts.isSourceFile(node) && !ts.isVariableStatement(node) && !ts.isVariableDeclarationList(node)) {
      candidates.push(owner)
    }
    // 命名祖先链不混入语句下标；非命名归属另外保留结构链，插入 g() 不会占用 f() 的序号。
    const nextNamed = named || callback ? key : namedParent
    const nextAnchor = named ? key : ts.isSourceFile(node) ? '' : key
    ts.forEachChild(node, child => visit(child, nextNamed, nextAnchor))
  }
  visit(source)
  const taggedAnchors = []
  for (const owner of candidates) {
    const owned = owner.comments.filter(comment => !claimedComments.has(comment.pos))
    if (owned.some(comment => protectedTags.some(tag => comment.tags[tag] > 0))) {
      owner.comments = owned
      taggedAnchors.push(owner)
      for (const comment of owned) claimedComments.add(comment.pos)
    }
  }
  return {
    file,
    masked,
    comments,
    declarations,
    anchors,
    taggedAnchors,
    parseErrors,
    syntax: JSON.stringify(syntaxTree(cleanSource, cleanSource, masked))
  }
}

export const sameSyntax = (before: string, after: string, file = 'sample.ts'): boolean => {
  const left = analyzeSource(file, before)
  const right = analyzeSource(file, after)
  return left.parseErrors.length === 0 && right.parseErrors.length === 0 && left.syntax === right.syntax
}

/**
 * 映射只改变身份，不豁免注释；一个旧归属新增的标签不能补偿另一个归属的删除。
 * @param before 比较基准的完整文件集合
 * @param after 当前文件集合，包含未跟踪目标
 * @param options 已核文件迁移、声明拆分与逐注释归位记录
 * @returns 保持性、风格和实际配对覆盖结果
 */
export const auditCommentPolicy = (before: Map<string, string>, after: Map<string, string>, options: AuditOptions = {}): AuditResult => {
  const left = new Map([...before].map(([file, text]) => [file, analyzeSource(file, text)]))
  const right = new Map([...after].map(([file, text]) => [file, analyzeSource(file, text)]))
  const result: AuditResult = {
    beforeFiles: before.size,
    afterFiles: after.size,
    changedFiles: [...new Set([...before.keys(), ...after.keys()])].filter(file => before.get(file) !== after.get(file)).sort(),
    historicalChangedFiles: [...before.keys()].filter(file => before.get(file) !== after.get(file)).sort(),
    commentOnlyFiles: [...before.keys()].filter(file => after.has(file) && before.get(file) !== after.get(file) && left.get(file)?.syntax === right.get(file)?.syntax),
    pairs: [],
    losses: [],
    mappingErrors: [],
    styleViolations: [],
    existingStyleViolations: [],
    uncoveredStyleViolations: [],
    parseErrors: [...left.values(), ...right.values()].flatMap(source => source.parseErrors),
    removedDeclarations: [],
    appliedDeclarationMoves: [],
    inactiveDeclarationMoves: [],
    appliedCommentMoves: [],
    inactiveCommentMoves: []
  }
  const aliases = new Map<string, string>()
  for (const move of options.fileMoves ?? []) {
    if (!move.from || !move.to || !move.reason?.trim() || aliases.has(move.from)) {
      result.mappingErrors.push(`文件迁移记录无效或重复：${JSON.stringify(move)}`)
    } else aliases.set(move.from, move.to)
  }
  const canonicalFile = (file: string): string => {
    const visited = new Set<string>()
    while (aliases.has(file) && !visited.has(file)) {
      visited.add(file)
      file = aliases.get(file) ?? file
    }
    if (visited.has(file)) result.mappingErrors.push(`文件迁移形成循环：${file}`)
    return file
  }
  const oldDeclarations = [...left.values()].flatMap(source => source.declarations)
  const newDeclarations = [...right.values()].flatMap(source => source.declarations)
  const newById = new Map(newDeclarations.map(owner => [identity(owner), owner]))
  const oldById = new Map(oldDeclarations.map(owner => [identity(owner), owner]))
  const moves: DeclarationMove[] = []
  const moveSources = new Set<string>()
  for (const move of options.declarationMoves ?? []) {
    if (!move.from?.file || !move.from?.key || !move.to?.file || !move.to?.key || !move.reason?.trim()) {
      result.mappingErrors.push(`声明迁移记录缺少端点或理由：${JSON.stringify(move)}`)
      continue
    }
    const sourceId = identity({ file: canonicalFile(move.from.file), key: move.from.key })
    if (moveSources.has(sourceId)) {
      result.mappingErrors.push(`声明迁移来源重复：${sourceId}`)
      continue
    }
    moveSources.add(sourceId)
    const origin = oldDeclarations.find(owner => canonicalFile(owner.file) === canonicalFile(move.from.file) && owner.key === move.from.key)
    if (!origin) {
      result.inactiveDeclarationMoves.push(move)
      continue
    }
    const targetId = identity({ file: canonicalFile(move.to.file), key: move.to.key })
    if (!newById.has(targetId)) {
      result.mappingErrors.push(`声明迁移目标不存在：${targetId}`)
      continue
    }
    moves.push(move)
    result.appliedDeclarationMoves.push(move)
  }
  const used = new Set<string>()
  const addPair = (oldOwner: Owner, newOwner: Owner, reason: string): void => {
    if (used.has(identity(newOwner))) {
      result.mappingErrors.push(`两个旧声明指向同一目标：${identity(newOwner)}`)
      return
    }
    used.add(identity(newOwner))
    result.pairs.push({ before: oldOwner, after: newOwner, reason })
  }
  const unmatched: Owner[] = []
  for (const owner of oldDeclarations) {
    const candidates = moves.filter(move => move.from?.key && canonicalFile(move.from.file) === canonicalFile(owner.file) &&
      (owner.key === move.from.key || owner.key.startsWith(move.from.key + '/')))
      .sort((a, b) => b.from.key.length - a.from.key.length)
    const move = candidates[0]
    const target = move
      ? { file: canonicalFile(move.to.file), key: move.to.key + owner.key.slice(move.from.key.length) }
      : { file: canonicalFile(owner.file), key: owner.key }
    const destination = newById.get(identity(target))
    if (destination) addPair(owner, destination, move?.reason ?? (owner.file === target.file ? '同路径声明身份' : '已核文件迁移'))
    else unmatched.push(owner)
  }
  // 只对完整语法相等且两端唯一的声明自动认搬迁，不按注释文本找替身。
  const candidatesByFingerprint = new Map<string, Owner[]>()
  for (const owner of newDeclarations) {
    if (used.has(identity(owner))) continue
    const key = `${owner.key}\0${owner.fingerprint}`
    const candidates = candidatesByFingerprint.get(key) ?? []
    candidates.push(owner)
    candidatesByFingerprint.set(key, candidates)
  }
  const oldFingerprintCounts = new Map<string, number>()
  for (const owner of unmatched) {
    const key = `${owner.key}\0${owner.fingerprint}`
    oldFingerprintCounts.set(key, (oldFingerprintCounts.get(key) ?? 0) + 1)
  }
  const leftovers: Owner[] = []
  for (const owner of unmatched) {
    const key = `${owner.key}\0${owner.fingerprint}`
    const candidates = candidatesByFingerprint.get(key) ?? []
    if (candidates.length === 1 && oldFingerprintCounts.get(key) === 1) addPair(owner, candidates[0], '完整声明语法唯一匹配')
    else leftovers.push(owner)
  }
  const mappedParents = new Map(result.pairs.filter(pair => pair.before.file === pair.after.file)
    .map(pair => [identity(pair.before), pair.after]))
  const renameCandidates = new Map<string, Owner[]>()
  for (const owner of newDeclarations) {
    if (used.has(identity(owner))) continue
    const key = `${owner.file}\0${owner.key.slice(0, owner.key.lastIndexOf('/') + 1)}\0${owner.renameFingerprint}`
    const candidates = renameCandidates.get(key) ?? []
    candidates.push(owner)
    renameCandidates.set(key, candidates)
  }
  const levels = new Map<number, Owner[]>()
  for (const owner of leftovers) {
    const depth = owner.key.split('/').length
    const owners = levels.get(depth) ?? []
    owners.push(owner)
    levels.set(depth, owners)
  }
  for (const [, owners] of [...levels].sort(([a], [b]) => a - b)) {
    const renameGroups = new Map<string, Owner[]>()
    for (const owner of owners) {
      let key = owner.key
      let end = key.lastIndexOf('/')
      while (end >= 0) {
        const parent = key.slice(0, end)
        const mapped = mappedParents.get(identity({ file: owner.file, key: parent }))
        if (mapped) {
          key = mapped.key + key.slice(end)
          break
        }
        end = parent.lastIndexOf('/')
      }
      const destination = newById.get(identity({ file: owner.file, key }))
      if (destination && !used.has(identity(destination))) {
        addPair(owner, destination, '随父声明改名')
        mappedParents.set(identity(owner), destination)
      } else {
        const group = `${owner.file}\0${key.slice(0, key.lastIndexOf('/') + 1)}\0${owner.renameFingerprint}`
        const candidates = renameGroups.get(group) ?? []
        candidates.push(owner)
        renameGroups.set(group, candidates)
      }
    }
    for (const [key, oldCandidates] of renameGroups) {
      const candidates = (renameCandidates.get(key) ?? []).filter(owner => !used.has(identity(owner)))
      if (oldCandidates.length === 1 && candidates.length === 1) {
        addPair(oldCandidates[0], candidates[0], '同体改名')
        mappedParents.set(identity(oldCandidates[0]), candidates[0])
      }
    }
  }
  result.removedDeclarations.push(...leftovers.filter(owner => !mappedParents.has(identity(owner))))
  const namedPairs = [...result.pairs]
  for (const source of left.values()) {
    for (const owner of source.taggedAnchors) {
      const parent = namedPairs.filter(pair => pair.before.file === owner.file && owner.key.startsWith(pair.before.key + '/'))
        .sort((a, b) => b.before.key.length - a.before.key.length)[0]
      const file = parent ? parent.after.file : canonicalFile(owner.file)
      const key = parent ? parent.after.key + owner.key.slice(parent.before.key.length) : owner.key
      const destination = right.get(file)?.anchors.get(key)
      if (destination) result.pairs.push({ before: owner, after: destination, reason: '非命名标签归属' })
    }
  }
  const transferred = new Map<string, boolean>()
  const requirements = new Map<string, { target: Owner, sources: Owner[], singleLine: boolean, tags: TagCounts }>()
  const requireComments = (oldOwner: Owner, newOwner: Owner, comments: CommentInfo[]): void => {
    if (!comments.length) return
    const key = identity(newOwner)
    const requirement = requirements.get(key) ?? { target: newOwner, sources: [], singleLine: false, tags: { param: 0, returns: 0, throws: 0 } }
    requirement.sources.push(oldOwner)
    requirement.singleLine ||= oldOwner.named && comments.some(comment => comment.singleLine)
    for (const comment of comments) {
      for (const tag of protectedTags) requirement.tags[tag] += comment.tags[tag]
    }
    requirements.set(key, requirement)
  }
  for (const move of options.commentMoves ?? []) {
    if (!move.from?.file || !move.from?.key || !move.to?.file || !move.to?.key || !move.reason?.trim() || !Number.isInteger(move.from.comment)) {
      result.mappingErrors.push(`注释归位记录缺少明确 key、注释序号或理由：${JSON.stringify(move)}`)
      continue
    }
    const oldOwner = oldById.get(identity(move.from)) ?? oldDeclarations.find(owner =>
      canonicalFile(owner.file) === canonicalFile(move.from.file) && owner.key === move.from.key)
    if (!oldOwner) {
      result.inactiveCommentMoves.push(move)
      continue
    }
    const comment = oldOwner.comments[move.from.comment]
    if (!comment) {
      result.mappingErrors.push(`注释归位序号越界：${identity(move.from)}::${move.from.comment}`)
      continue
    }
    if (move.commentSha256 && digest(normalizeComment(comment.text)) !== move.commentSha256) {
      result.inactiveCommentMoves.push(move)
      continue
    }
    const destination = newById.get(identity({ file: canonicalFile(move.to.file), key: move.to.key }))
    if (!destination) {
      result.mappingErrors.push(`注释归位目标不存在：${identity(move.to)}`)
      continue
    }
    const transferKey = `${identity(oldOwner)}::${move.from.comment}`
    if (transferred.has(transferKey)) {
      result.mappingErrors.push(`同一注释不能归位两次：${transferKey}`)
      continue
    }
    transferred.set(transferKey, true)
    requireComments(oldOwner, destination, [comment])
    result.appliedCommentMoves.push(move)
  }
  for (const pair of result.pairs) {
    requireComments(pair.before, pair.after, pair.before.comments.filter((comment, index) =>
      !transferred.has(`${identity(pair.before)}::${index}`)))
  }
  for (const requirement of requirements.values()) {
    const original = requirement.sources[0]
    const loss = (rule: string): Loss => ({
      file: original.file,
      key: original.key,
      line: original.line,
      rule,
      afterFile: requirement.target.file,
      afterKey: requirement.target.key,
      afterLine: requirement.target.line
    })
    if (requirement.singleLine && requirement.target.comments.length === 0) result.losses.push(loss('single-line-jsdoc'))
    for (const tag of protectedTags) {
      const current = requirement.target.comments.reduce((sum, comment) => sum + comment.tags[tag], 0)
      if (current < requirement.tags[tag]) result.losses.push({ ...loss(`tag:${tag}`), before: requirement.tags[tag], after: current })
    }
  }
  const oldByNew = new Map(namedPairs.map(pair => [identity(pair.after), pair.before]))
  const regularGroups = (owner: Owner | undefined, text: string | undefined): string[][] => {
    const groups: CommentInfo[][] = []
    for (const comment of owner?.comments ?? []) {
      const group = groups.at(-1)
      const previousComment = group?.at(-1)
      const gap = previousComment ? (text ?? '').slice(previousComment.end, comment.pos) : ''
      if (group && !comment.jsdoc && previousComment && gap.split(/\r\n|[\r\n]/).length <= 2) group.push(comment)
      else groups.push(comment.jsdoc ? [] : [comment])
    }
    return groups.filter(group => group.reduce((sum, comment) => sum + comment.text.split(/\r\n|[\r\n]/).length, 0) > 1)
      .map(group => group.map(comment => normalizeComment(comment.text)))
  }
  for (const owner of newDeclarations) {
    if (!owner.declarationStyle) continue
    const previousOwner = oldByNew.get(identity(owner))
    const previousGroups = regularGroups(previousOwner, previousOwner && before.get(previousOwner.file)).map(group => JSON.stringify(group))
    for (const comments of regularGroups(owner, after.get(owner.file))) {
      const violation = { file: owner.file, key: owner.key, line: owner.line, comments }
      const index = previousGroups.indexOf(JSON.stringify(comments))
      if (options.comparisonAvailable === false) result.uncoveredStyleViolations.push(violation)
      else if (index >= 0) {
        previousGroups.splice(index, 1)
        result.existingStyleViolations.push(violation)
      } else result.styleViolations.push(violation)
    }
  }
  return result
}

export const historyCoverage = (result: AuditResult, history: HistorySource) => {
  const coverage = {
    requestedBase: history.requestedBase,
    baseCommit: history.baseCommit,
    beforeFiles: result.beforeFiles,
    afterFiles: result.afterFiles,
    pairedDeclarations: result.pairs.filter(pair => pair.before.named).length,
    pairedTaggedAnchors: result.pairs.filter(pair => !pair.before.named).length,
    changedFiles: result.changedFiles.length,
    historicalChangedFiles: result.historicalChangedFiles.length
  }
  if (!history.baseCommit || history.unavailableReason) {
    return { ...coverage, status: 'unavailable', message: `历史注释丢失检查未覆盖：${history.unavailableReason ?? '没有可读的本地比较提交'}；合成自测仍运行。` }
  }
  if (!coverage.historicalChangedFiles) {
    return { ...coverage, status: 'no-difference', message: '历史注释丢失检查未覆盖：基准与当前既有代码没有实际差分，配对数不代表 CI 已保护本提交的注释删除；合成自测仍运行。' }
  }
  return { ...coverage, status: 'covered', message: `本地历史注释保持检查：${history.baseCommit} → 工作树；只覆盖实际读到的代码集合，不代表 CI 一定有历史基准。` }
}
