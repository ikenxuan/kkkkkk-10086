import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))

const targetSourceFiles = Object.freeze([
  'src/module/utils/ApiCache.ts',
  'src/module/utils/Base.ts',
  'src/module/utils/Common.ts',
  'src/module/utils/Config.ts',
  'src/module/utils/imagePayload.ts',
  'src/module/utils/RequestGuard.ts',
  'src/module/utils/Version.ts',
  'src/module/utils/YamlReader.ts'
])

const plannedSourceFiles = [
  'src/module/utils/ApiCache.ts',
  'src/module/utils/Base.ts',
  'src/module/utils/Common.ts',
  'src/module/utils/Config.ts',
  'src/module/utils/imagePayload.ts',
  'src/module/utils/RequestGuard.ts',
  'src/module/utils/Version.ts',
  'src/module/utils/YamlReader.ts'
]

const runtimeRecordImport = /^\s*import\s+(?!type\b)[^;\r\n]*?\sfrom\s+['"](\.\/record(?:\.[^/'"]+)?)['"]/gm

test('contract targets only the eight planned record importers', () => {
  assert.deepEqual(targetSourceFiles, plannedSourceFiles)
})

test('planned record runtime imports use extensionless relative specifiers', async () => {
  for (const file of targetSourceFiles) {
    const source = await readFile(join(root, file), 'utf8')
    const specifiers = Array.from(source.matchAll(runtimeRecordImport), match => match[1])

    assert.deepEqual(
      specifiers,
      ['./record'],
      `${file} must have exactly one extensionless relative record runtime import`
    )
  }
})
