import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  matchesGlob,
  isToolNameProtected,
  getFilePathsFromParameters,
  isFilePathProtected,
  isToolProtected,
  createToolSignature,
} from '../lib/patterns.js'

test('matchesGlob supports *, **, **/, ?, and Windows separators', () => {
  assert.equal(matchesGlob('src/auth/login.ts', 'src/**/*.ts'), true)
  assert.equal(matchesGlob('src/login.ts', 'src/**/*.ts'), true)
  assert.equal(matchesGlob('src\\auth\\login.ts', 'src/**/*.ts'), true)
  assert.equal(matchesGlob('src/auth/login.js', 'src/**/*.ts'), false)
  assert.equal(matchesGlob('a.env', '*.env'), true)
  assert.equal(matchesGlob('dir/a.env', '*.env'), false)
  assert.equal(matchesGlob('mcp__github_search', 'mcp__*'), true)
  assert.equal(matchesGlob('file1.txt', 'file?.txt'), true)
  assert.equal(matchesGlob('file12.txt', 'file?.txt'), false)
})

test('isToolNameProtected keeps substring matching for plain entries and globs for wildcards', () => {
  assert.equal(isToolNameProtected('fs.edit', ['write', 'edit', 'apply_patch']), true)
  assert.equal(isToolNameProtected('fs.read', ['write', 'edit', 'apply_patch']), false)
  assert.equal(isToolNameProtected('mcp__slack_post', ['mcp__*']), true)
  assert.equal(isToolNameProtected('bash', ['mcp__*']), false)
})

test('getFilePathsFromParameters handles apply_patch, unified diff, multiedit, standard keys, and fallback', () => {
  assert.deepEqual(
    getFilePathsFromParameters('apply_patch', {
      patchText: '*** Begin Patch\n*** Update File: src/a.ts\n*** Delete File: src/old.ts\n*** End Patch',
    }),
    ['src/a.ts', 'src/old.ts'],
  )
  assert.deepEqual(
    getFilePathsFromParameters('patch', {
      patch: '--- a/foo.js\n+++ b/foo.js\n@@ -1 +1 @@',
    }),
    ['foo.js'],
  )
  assert.deepEqual(
    getFilePathsFromParameters('multiedit', {
      filePath: 'src/top.ts',
      edits: [{ filePath: 'src/one.ts' }, { file_path: 'src/two.ts' }],
    }),
    ['src/top.ts', 'src/one.ts', 'src/two.ts'],
  )
  assert.deepEqual(getFilePathsFromParameters('read', { path: 'README.md', pattern: '*.ts' }), ['README.md'])
  assert.deepEqual(getFilePathsFromParameters('glob', { pattern: 'src/**/*.ts' }), ['src/**/*.ts'])
})

test('isFilePathProtected matches basenames when pattern has no slash', () => {
  assert.equal(isFilePathProtected(['/repo/sub/AGENTS.md'], ['AGENTS.md']), true)
  assert.equal(isFilePathProtected(['/repo/app/.env'], ['*.env']), true)
  assert.equal(isFilePathProtected(['/repo/src/index.ts'], ['*.env']), false)
})

test('isToolProtected combines tool name and file path checks', () => {
  assert.equal(isToolProtected('fs.read', { path: '/repo/AGENTS.md' }, ['write'], ['AGENTS.md']), true)
  assert.equal(isToolProtected('fs.write', { path: '/repo/src/a.ts' }, ['write'], []), true)
  assert.equal(isToolProtected('fs.read', { path: '/repo/src/a.ts' }, ['write'], ['*.env']), false)
})

test('createToolSignature canonicalizes object key order and drops null/undefined', () => {
  const s1 = createToolSignature('fs.read', { b: 2, a: { y: 1, x: null }, c: undefined })
  const s2 = createToolSignature('fs.read', { a: { y: 1 }, b: 2 })
  assert.equal(s1, s2)
  assert.notEqual(
    createToolSignature('fs.read', { a: 1 }),
    createToolSignature('fs.write', { a: 1 }),
  )
  assert.equal(createToolSignature('bash', undefined, '{bad'), 'bash\u0000{bad')
})
