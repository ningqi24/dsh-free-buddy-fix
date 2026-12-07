#!/usr/bin/env node
/**
 * Generate the DSH plugin-market index (format 1) for this plugin.
 *
 * DSH's built-in market (`@deepseek-ai/dsh-plugin-market`) ships with an empty
 * `indexes` list: it reads whatever format-1 JSON URLs the user adds on the
 * Plugins → Discover tab. This script produces that document from the local
 * package.json and git state, so the published index always matches a real
 * commit.
 *
 * Usage:
 *   node scripts/make-index.mjs [--out plugins.json] [--repo <url>]
 *
 * The output is written to the repository root by default and committed, so the
 * raw GitHub URL of that file can be used as an index source:
 *   https://raw.githubusercontent.com/ningqi24/dsh-free-buddy-fix/main/plugins.json
 *
 * @module scripts/make-index
 */

import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Commit id the index points at: 40 lowercase hex, as format 1 requires. */
function commitId() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
}

/** Unix seconds of the commit's own timestamp, so the index is reproducible. */
function publishTimestamp() {
  const iso = execFileSync('git', ['log', '-1', '--format=%cI'], { cwd: ROOT, encoding: 'utf8' }).trim()
  return Math.floor(Date.parse(iso) / 1000)
}

/** Read the localized titles/descriptions from locale/*.json. */
async function localized() {
  const read = async name => {
    try {
      return JSON.parse(await readFile(join(ROOT, 'locale', `${name}.json`), 'utf8'))
    } catch {
      return undefined
    }
  }
  const en = await read('en')
  const zh = await read('zh')
  const pick = key => {
    const value = {}
    if (en?.meta?.[key]) value.en = en.meta[key]
    if (zh?.meta?.[key]) value.zh = zh.meta[key]
    return Object.keys(value).length > 0 ? value : undefined
  }
  return { title: pick('title'), description: pick('description') }
}

/** Parse `--flag value` pairs. */
function args(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next
      i += 1
    } else {
      out[key] = true
    }
  }
  return out
}

async function main() {
  const flags = args(process.argv.slice(2))
  const manifest = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  const { title, description } = await localized()
  const repository =
    typeof flags.repo === 'string'
      ? flags.repo
      : 'https://github.com/ningqi24/dsh-free-buddy-fix'

  const document = {
    format: 1,
    title: { en: 'Free buddy channel fix', zh: '免费 buddy 渠道修复' },
    plugins: [
      {
        name: manifest.name,
        ...(title === undefined ? {} : { title }),
        ...(description === undefined ? {} : { description }),
        homepage: manifest.homepage ?? repository,
        repository: { type: 'git', url: repository },
        versions: [
          {
            version: manifest.version,
            publishTimestamp: publishTimestamp(),
            source: {
              type: 'git',
              url: repository,
              commit: commitId(),
            },
            ...(manifest.engines?.dsh === undefined ? {} : { engines: { dsh: manifest.engines.dsh } }),
          },
        ],
      },
    ],
  }

  const out = typeof flags.out === 'string' ? resolve(ROOT, flags.out) : join(ROOT, 'plugins.json')
  await writeFile(out, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
  console.log(`wrote ${out}`)
  console.log(`  ${manifest.name}@${manifest.version} -> ${commitId()}`)
}

await main()
