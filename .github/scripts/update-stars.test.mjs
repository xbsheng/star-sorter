import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const updater = new URL('./update-stars.mjs', import.meta.url).href

// Run the production entry point in a temporary directory with every fetch mocked.
function run(t, pages, replies, previous) {
  const dir = mkdtempSync(join(tmpdir(), 'star-sorter-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const output = join(dir, 'public/data/stars.json')
  const previousFile = join(dir, 'previous.json')
  if (previous) {
    mkdirSync(join(dir, 'public/data'), { recursive: true })
    writeFileSync(output, JSON.stringify(previous))
    writeFileSync(previousFile, JSON.stringify(previous))
  }

  const child = spawnSync(process.execPath, ['--input-type=module'], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      OWNER: 'fixture',
      DEEPSEEK_API_KEY: 'fixture',
      AI_BASE_URL: 'https://ai.invalid',
      PREV_FILE: previousFile,
    },
    input: `
      const pages = ${JSON.stringify(pages)}
      const replies = ${JSON.stringify(replies)}
      globalThis.setTimeout = (callback) => queueMicrotask(callback)
      globalThis.fetch = async (input, options) => {
        const url = new URL(input)
        if (url.hostname === 'api.github.com') {
          const page = Number(url.searchParams.get('page'))
          console.log('PAGE ' + page)
          return Response.json((pages[page - 1] ?? []).map((name) => ({
            repo: { full_name: name, stargazers_count: 20 },
          })))
        }
        if (url.href !== 'https://ai.invalid/chat/completions') throw new Error('Unexpected URL')
        const { messages } = JSON.parse(options.body)
        console.log('PROMPT ' + messages[0].content)
        const reply = replies.shift()
        if (!reply) throw new Error('Unexpected AI call')
        return Response.json({ choices: [{ message: { content: JSON.stringify({ categories: reply }) } }] })
      }
      await import(${JSON.stringify(updater)})
    `,
    encoding: 'utf8',
    timeout: 10000,
  })
  if (child.error) throw child.error
  return { ...child, read: () => readFileSync(output, 'utf8') }
}

const item = (fullName) => ({ fullName, summaryZh: '中文简介', summaryEn: 'English summary' })
const category = (repos, nameEn = 'Tools') => ({ nameZh: '工具', nameEn, repos })

test('retries incomplete, duplicate or out-of-batch classifications and preserves the snapshot on failure', (t) => {
  const previous = { total: 1, categories: [category([item('fixture/old')])] }
  const result = run(t, [['fixture/old', 'fixture/a', 'fixture/b']], [
    [category([item('fixture/a')])],
    [category([item('fixture/a'), item('fixture/a')])],
    [category([item('fixture/a'), item('fixture/b'), item('fixture/unknown')])],
  ], previous)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /AI 返回格式异常/)
  assert.equal(result.stdout.match(/^PROMPT /gm)?.length, 3)
  assert.equal(result.read(), JSON.stringify(previous))
})

test('fetches multiple pages, shares category names between batches, and reuses the snapshot', (t) => {
  const names = Array.from({ length: 101 }, (_, i) => 'fixture/repo-' + i)
  const pages = [names.slice(0, 100), [names[99], names[100]]]
  const result = run(t, pages, [
    [category(names.slice(0, 59).map(item))],
    [category(names.slice(0, 60).map(item))],
    [category(names.slice(60).map(item), 'Renamed')],
  ])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(result.stdout.match(/^PAGE .+$/gm), ['PAGE 1', 'PAGE 2', 'PAGE 3'])
  const prompts = result.stdout.match(/^PROMPT .+$/gm)
  assert.equal(prompts?.length, 3)
  assert.match(prompts[2], /"nameEn":"Tools"/)
  const data = JSON.parse(result.read())
  assert.equal(data.total, 101)
  assert.deepEqual(data.categories, [category(data.categories[0].repos)])
  assert.deepEqual(data.categories[0].repos.map((repo) => repo.fullName), names)

  // Old snapshots may contain duplicate assignments produced by the previous updater.
  data.categories.push({ nameZh: '其他', nameEn: 'Other', repos: [item(names[0])] })
  const rerun = run(t, [[names[0], names[100]]], [], data)
  assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr)
  assert.doesNotMatch(rerun.stdout, /^PROMPT /m)
  const updated = JSON.parse(rerun.read())
  assert.equal(updated.total, 2)
  assert.deepEqual(updated.categories, [category([data.categories[0].repos[0], data.categories[0].repos[100]])])
})
