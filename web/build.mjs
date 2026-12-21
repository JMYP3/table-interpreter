// Bundles the test page into one self-contained file, docs/index.html, with
// no outside scripts. That file is what gets published.
import { build } from 'esbuild'
import { readFile, writeFile, mkdir } from 'node:fs/promises'

const result = await build({
  entryPoints: ['src/app.js'],
  bundle: true,
  format: 'iife',
  target: ['safari16', 'chrome110'],
  minify: true,
  legalComments: 'none',
  loader: { '.md': 'text' },
  write: false,
})
const script = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
const template = await readFile('src/index.html', 'utf8')
if (!template.includes('/*BUNDLE*/')) throw new Error('placeholder missing from src/index.html')
await mkdir('../docs', { recursive: true })
await writeFile('../docs/index.html', template.replace('/*BUNDLE*/', () => script))
console.log(`docs/index.html written, ${(Buffer.byteLength(script) / 1024).toFixed(0)} kB of script`)
