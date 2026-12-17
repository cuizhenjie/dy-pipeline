import { build } from 'esbuild'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'

const here = import.meta.dirname
const plugin = resolve(here, '../..')
const bundle = await build({
  absWorkingDir: here, entryPoints: ['index.jsx'], outfile: join(plugin, 'dashboard/creator.js'),
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', jsx: 'automatic',
  minify: true, legalComments: 'inline', metafile: true, write: false,
  // Semi's root import pulls in every component stylesheet via side effects.
  // Resolve only this workspace's controls and preserve their own CSS imports.
  plugins: [{
    name: 'semi-controls',
    setup(context) {
      context.onResolve({ filter: /^@douyinfe\/semi-ui$/ }, () => ({ path: join(here, 'controls.mjs') }))
    },
  }],
  mainFields: ['browser', 'module', 'main'], define: { 'process.env.NODE_ENV': '"production"' },
})

// Ship notices only for code retained after tree shaking, as in the Explore bundle.
const roots = new Set()
for (const output of Object.values(bundle.metafile.outputs)) {
  for (const [file, info] of Object.entries(output.inputs)) {
    if (!info.bytesInOutput) continue
    const path = file.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+\//)?.[0]
    if (path) roots.add(resolve(here, path))
  }
}
const notices = []
for (const root of [...roots].sort()) {
  const { name, version, license } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const files = (await readdir(root)).filter(f => /^(?:license|licence|copying|notice)(?:[.\-].*)?$/i.test(f)).sort()
  if (!files.length) throw Error('请核对依赖许可证 ' + name + ' ' + license)
  notices.push(name + '@' + version, ...await Promise.all(files.map(f => readFile(join(root, f), 'utf8'))))
}
await writeFile(join(plugin, 'licenses/creator.txt'), notices.join('\n\n'))
for (const file of bundle.outputFiles) {
  await writeFile(file.path, file.contents)
  console.log(file.path.slice(plugin.length + 1), file.contents.length)
}
