import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { copyFile, mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, relative } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const plugin = dirname(here);
const source = resolve(process.argv[2] || process.env.PIPELINE_DDR_HOME || '../douyin-data-review-research/DouyinDataReview');
const require = createRequire(import.meta.url);
const bundler = process.env.ESBUILD_HOME ? createRequire(join(resolve(process.env.ESBUILD_HOME), 'package.json')) : require;
const esbuild = bundler('esbuild');
if (esbuild.version !== '0.28.2') throw Error('构建器需要 esbuild@0.28.2。');
const sourceRequire = createRequire(join(source, 'package.json'));
const localTransport = join(here, 'explore', 'transport.ts');
const relevance = [resolve(plugin, '../src/relevance.mjs'), resolve(plugin, '../douyin-pipeline-backend/src/relevance.mjs')].find(existsSync);
if (!relevance) throw Error('缺少配套后端的 src/relevance.mjs，无法构建作品搜索。');
const upstream = join(source, 'src');
const bundle = await esbuild.build({
  absWorkingDir: source, entryPoints: [join(here, 'explore', 'entry.tsx')], outfile: join(plugin, 'dashboard/explore/explore.js'),
  bundle: true, minify: true, platform: 'browser', target: 'es2022', format: 'iife',
  jsx: 'automatic', mainFields: ['browser', 'module', 'main'], nodePaths: [join(source, 'node_modules')],
  resolveExtensions: ['.web.tsx','.web.ts','.web.jsx','.web.js','.tsx','.ts','.jsx','.mjs','.js','.json'],
  define: { 'process.env.EXPO_BASE_URL': '""', 'process.env.NODE_ENV': '"production"', __DEV__: 'false', 'process.env.EXPO_PUBLIC_COLLECTOR_BASE_URL': 'undefined' },
  loader: { '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl' },
  legalComments: 'inline', metafile: true, write: false, logLevel: 'warning',
  plugins: [{ name: 'workspace-web', setup(build) {
    build.onResolve({ filter: /^workbench:official-results$/ }, () => ({ path: join(here, 'explore/official-results.tsx') }));
    build.onResolve({ filter: /^workbench:relevance$/ }, () => ({ path: relevance }));
    build.onLoad({ filter: /[/\\]ExploreWorkspace\.tsx$/ }, async ({ path }) => {
      // Apply the desktop search behavior to a temporary copy of the pinned upstream component.
      const staging = await mkdtemp(join(tmpdir(), 'dsh-explore-'));
      try {
        const component = join(staging, 'ExploreWorkspace.tsx');
        await copyFile(path, component);
        execFileSync('git', ['apply', join(here, 'explore/search-state.patch')], { cwd: staging });
        return { loader: 'tsx', resolveDir: dirname(path), contents: await readFile(component, 'utf8') };
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    });
    build.onResolve({ filter: /^source:service\// }, ({ path }) => ({ path: join(upstream, 'services', path.split('/').at(-1) + '.ts') }));
    build.onLoad({ filter: /[/\\]DownloadOptionsPicker\.tsx$/ }, async ({ path }) => {
      const picker = await readFile(path, 'utf8');
      const original = 'import { isDesktopApp } from "../../desktopRuntime";';
      if (!picker.includes(original)) throw Error('请核对采集助手单条下载窗口接口。');
      return { loader: 'tsx', resolveDir: dirname(path), contents: picker.replace(original,
        'import { isWorkbenchDesktop as isDesktopApp } from ' + JSON.stringify(join(here, 'explore/single-download.ts')) + ';') };
    });
    build.onResolve({ filter: /^source:workspace\// }, ({ path }) => {
      const base = join(upstream, 'components/workspace', path.split('/').at(-1));
      return { path: base + (path.endsWith('workspaceTheme') ? '.ts' : '.tsx') };
    });
    build.onResolve({ filter: /^react(?:-dom)?(?:$|\/)/ }, ({ path }) => ({ path: sourceRequire.resolve(path) }));
    build.onResolve({ filter: /^react-native$/ }, () => ({ path: sourceRequire.resolve('react-native-web/dist/index.js') }));
    build.onResolve({ filter: /^react-native-svg$/ }, () => ({ path: join(source, 'node_modules/react-native-svg/lib/module/ReactNativeSVG.web.js') }));
    build.onLoad({ filter: /[/\\]VideoAnalysisPanel\.tsx$/ }, async ({ path }) => {
      const panel = await readFile(path, 'utf8');
      const configImports = 'loadAssistantConfig, loadVideoModelConfig, ';
      if (!panel.includes(configImports)) throw Error('请核对视频解析的模型适配接口。');
      return { loader: 'tsx', resolveDir: dirname(path), contents:
        'import { loadAssistantConfig, loadVideoModelConfig } from ' + JSON.stringify(join(here, 'explore/model.ts')) + ';\n' +
        panel.replace(configImports, '') };
    });
    build.onLoad({ filter: /[/\\]services[/\\]localCollector\.ts$/ }, async ({ path }) => {
      const service = await readFile(path, 'utf8');
      const connections = service.match(/\$\{normalizeCollectorBaseUrl\((?:connection\.baseUrl|baseUrl)\)\}/g);
      if (connections?.length !== 4) throw Error('采集助手网络接口发生变化，请核对原版接口后升级。');
      return { loader: 'ts', resolveDir: dirname(path), contents:
        'import { workspaceFetch as fetch, workspaceBase } from ' + JSON.stringify(localTransport) + ';\n' +
        service.replaceAll(/\$\{normalizeCollectorBaseUrl\((?:connection\.baseUrl|baseUrl)\)\}/g, '${workspaceBase()}') };
    });
  }}]
});
const licenses = new Map();
const inputs = new Set(Object.values(bundle.metafile.outputs).flatMap(output => Object.entries(output.inputs).filter(([, value]) => value.bytesInOutput > 0).map(([path]) => path)));
for (const input of inputs) {
  const match = input.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//g)?.at(-1);
  if (!match) continue;
  const name = match.replace(/^.*node_modules\//, '').slice(0, -1);
  if (licenses.has(name)) continue;
  const root = resolve(source, input.slice(0, input.lastIndexOf(match) + match.length));
  let names = (await readdir(root)).filter(file => /^(?:license|licence|copying|notice)(?:[.\-].*)?$/i.test(file)).sort();
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  let licenseDir = root;
  if (!names.length && name.startsWith('@react-native/') && pkg.license === 'MIT') {
    licenseDir = join(source, 'node_modules/react-native'); names = ['LICENSE'];
  }
  if (!names.length) throw Error('请核对依赖许可证 ' + name);
  licenses.set(name, [name + '@' + pkg.version, ...(await Promise.all(names.map(file => readFile(join(licenseDir, file), 'utf8'))))].join('\n'));
}
for (const file of bundle.outputFiles) {
  const css = file.path.endsWith('.css');
  await writeFile(file.path, css ? Buffer.concat([file.contents, await readFile(join(here, 'explore/embed.css'))]) : file.contents);
  console.log(relative(plugin, file.path), file.contents.length);
}
await writeFile(join(plugin, 'licenses/explore.txt'), [
  'ExploreWorkspace — 采集助手', await readFile(join(source, 'LICENSE'), 'utf8'),
  ...[...licenses.keys()].sort().map(name => licenses.get(name)),
].join('\n\n'));
