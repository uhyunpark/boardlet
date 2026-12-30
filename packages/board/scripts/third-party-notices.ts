// Writes THIRD_PARTY_NOTICES: every package whose code the build puts in `dist`, with its license.
// It bundles what `tsdown.config.ts` does, into a folder it throws away, and asks the bundler which
// modules ended up in the output, so nothing is listed by hand but what was copied into `src/`.
//
//   node scripts/third-party-notices.ts            write it
//   node scripts/third-party-notices.ts --check    exit 1 when the one here is out of date
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, type Rolldown } from 'tsdown'
import config, { page } from '../tsdown.config.ts'

type Manifest = { name: string; version: string; license?: string; author?: string | { name?: string }; repository?: string | { url?: string } }

const root = fileURLToPath(new URL('../', import.meta.url))
const target = join(root, 'THIRD_PARTY_NOTICES')

/** What's copied into this package's own source, by the package it came from. */
const COPIED: Record<string, string> = { 'ajv-formats': 'src/contract/data-values.ts' }

/** Its text, for a package that says MIT and ships none. */
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`

/** The folder of the package a module is in: the nearest `package.json` above it with a name and a version. */
function packageOf(module: string): string | null {
  const path = module.replace(/^\0/, '').replace(/\?.*$/, '')
  if (!path.includes('/node_modules/')) return null
  for (let folder = dirname(path); folder !== dirname(folder); folder = dirname(folder)) {
    const manifest = join(folder, 'package.json')
    if (existsSync(manifest) && (JSON.parse(readFileSync(manifest, 'utf8')) as Partial<Manifest>).version) return folder
  }
  return null
}

/** The packages in what `tsdown` would write. */
async function bundled(): Promise<Set<string>> {
  const found = new Set<string>()
  const outDir = mkdtempSync(join(tmpdir(), 'board-notices-'))
  const record: Rolldown.Plugin = {
    name: 'board:third-party',
    generateBundle(_, output) {
      for (const chunk of Object.values(output)) {
        if (chunk.type !== 'chunk') continue
        for (const [id, { renderedLength }] of Object.entries(chunk.modules)) {
          const folder = renderedLength > 0 ? packageOf(id) : null
          if (folder) found.add(folder)
        }
      }
    },
  }
  try {
    const [library] = config as unknown as [Record<string, unknown>]
    // Without the page's plugin, which would write the page into `dist`, and without types, which are the same packages'.
    await build({ ...library, config: false, cwd: root, dts: false, plugins: [record], outDir: join(outDir, 'dist'), logLevel: 'error' })
    await build({ ...page, plugins: [record], outDir: join(outDir, 'page'), logLevel: 'error' })
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
  return found
}

function entry(folder: string, where: string): { name: string; text: string } {
  const manifest = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as Manifest
  const repository = typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url
  const author = typeof manifest.author === 'string' ? manifest.author : manifest.author?.name
  const files = readdirSync(folder).filter((file) => /^(licen[cs]e|copying|notice)/i.test(file)).sort()
  const said = manifest.license ?? 'no license in its package.json'
  if (files.length === 0 && manifest.license !== 'MIT') throw new Error(`${manifest.name} says ${said} and ships no license text: say here what its text is`)
  const license = files.length
    ? files.map((file) => readFileSync(join(folder, file), 'utf8').replaceAll('\r\n', '\n').trim()).join('\n\n')
    : `Its package.json says MIT, and it ships no license text and no copyright line.${author ? ` It names ${author} as its author.` : ''}\nThe MIT License says:\n\n${MIT}`
  const lines = [`${manifest.name} ${manifest.version}`, `License: ${said}`, ...(repository ? [`Source: ${repository.replace(/^git\+/, '')}`] : []), `In: ${where}`]
  return { name: manifest.name, text: `${lines.join('\n')}\n\n${license}` }
}

const entries = [...(await bundled())].map((folder) => entry(folder, 'dist'))
for (const [name, file] of Object.entries(COPIED)) entries.push(entry(join(root, 'node_modules', name), `dist, copied into ${file}`))
entries.sort((a, b) => (a.text < b.text ? -1 : 1))
if (!entries.some(({ name }) => name === 'react') || !entries.some(({ name }) => name === 'experimental-a2')) {
  throw new Error('the bundler named no react or no experimental-a2: this script reads its output wrong')
}

const rule = `\n\n${'-'.repeat(80)}\n\n`
const text = `Third-party notices for cf-board

The build of cf-board, its \`dist\` folder, has code from the packages below. Each is
under its own license, which follows its name. scripts/third-party-notices.ts wrote this.

The brand marks in src/contract/logos.ts are from Simple Icons, which is CC0. The
marks belong to their owners.${rule}${entries.map((each) => each.text).join(rule)}\n`

if (process.argv.includes('--check')) {
  if (!existsSync(target) || readFileSync(target, 'utf8') !== text) {
    console.error('THIRD_PARTY_NOTICES is out of date: run `pnpm --filter cf-board notices`')
    process.exit(1)
  }
  console.log(`THIRD_PARTY_NOTICES is up to date: ${entries.length} packages`)
} else {
  writeFileSync(target, text)
  console.log(`wrote THIRD_PARTY_NOTICES: ${entries.length} packages`)
}
