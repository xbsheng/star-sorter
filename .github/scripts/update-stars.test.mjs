import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const updater = new URL('./update-stars.mjs', import.meta.url).href

// Run the production entry point in a temporary directory with every fetch mocked.
function run(t, pages, replies, previous, { baseline, requireBaseline = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'star-sorter-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const output = join(dir, 'public/data/stars.json')
  const previousFile = join(dir, 'previous.json')
  if (previous) {
    mkdirSync(join(dir, 'public/data'), { recursive: true })
    writeFileSync(output, JSON.stringify(previous))
  }
  if (baseline !== undefined) writeFileSync(previousFile, baseline)
  else if (previous) writeFileSync(previousFile, JSON.stringify(previous))

  const child = spawnSync(process.execPath, ['--input-type=module'], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      OWNER: 'fixture',
      DEEPSEEK_API_KEY: 'fixture',
      AI_BASE_URL: 'https://ai.invalid',
      PREV_FILE: previous || requireBaseline ? previousFile : '',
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

test('an explicitly configured missing baseline aborts before fetching', (t) => {
  const result = run(t, [['fixture/a']], [[category([item('fixture/a')])]], undefined, {
    requireBaseline: true,
  })
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /PREV_FILE/)
  assert.doesNotMatch(result.stdout, /^PAGE /m)
})

test('invalid historical baselines preserve the snapshot without fetching', (t) => {
  const previous = { total: 1, categories: [category([item('fixture/old')])] }
  for (const baseline of ['', '{', '{"categories":[{"repos":null}]}']) {
    const result = run(t, [['fixture/a']], [[category([item('fixture/a')])]], previous, { baseline })
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stderr, /PREV_FILE/)
    assert.doesNotMatch(result.stdout, /^PAGE /m)
    assert.equal(result.read(), JSON.stringify(previous))
  }
})

test('the workflow loader distinguishes an absent branch from an unreadable baseline', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'star-sorter-git-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const origin = join(dir, 'origin')
  const checkout = join(dir, 'checkout')
  const baseline = join(dir, 'previous.json')
  const script = fileURLToPath(new URL('./load-star-baseline.sh', import.meta.url))
  const git = (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  const load = () => spawnSync('bash', [script, baseline], { cwd: checkout, encoding: 'utf8' })

  mkdirSync(origin)
  mkdirSync(checkout)
  git(origin, 'init', '-b', 'main')
  git(checkout, 'init', '-b', 'main')
  git(checkout, 'remote', 'add', 'origin', origin)
  assert.equal(load().status, 0)
  assert.equal(existsSync(baseline), false)

  git(origin, 'switch', '-c', 'output')
  const commit = () => git(origin, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture')
  writeFileSync(join(origin, 'README'), 'no baseline')
  git(origin, 'add', 'README')
  commit()
  assert.notEqual(load().status, 0)

  mkdirSync(join(origin, 'data'))
  writeFileSync(join(origin, 'data/stars.json'), '{"categories":[]}')
  git(origin, 'add', 'data/stars.json')
  commit()
  assert.equal(load().status, 0)
  assert.equal(readFileSync(baseline, 'utf8'), '{"categories":[]}')

  writeFileSync(join(origin, 'stars.json'), '')
  git(origin, 'add', 'stars.json')
  commit()
  assert.equal(load().status, 0)
  assert.equal(readFileSync(baseline, 'utf8'), '')

  git(checkout, 'remote', 'set-url', 'origin', join(dir, 'missing-origin'))
  assert.notEqual(load().status, 0)
})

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
