// Bundles the extension into one file, dist/extension.cjs, which is what the
// packaged .vsix runs. `tsc` (npm run compile) still emits out/ for tests and
// scripts/sattest-inspect.mjs, but out/ and node_modules/ are not shipped.
//
//   node esbuild.mjs               development build with a source map
//   node esbuild.mjs --production  minified, no source map (used by vsce)
//   node esbuild.mjs --watch       rebuild on change
import * as esbuild from 'esbuild';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const options = {
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.cjs',
  bundle: true,
  // CommonJS: package.json is "type": "module", so the .cjs extension is what
  // tells Node to load this file as CommonJS.
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  // Provided by the extension host at runtime.
  external: ['vscode'],
  minify: production,
  sourcemap: !production,
  sourcesContent: false,
  legalComments: 'linked',
  metafile: true,
  logLevel: 'info',
};

/**
 * node_modules is not shipped, so the licence of every package that ends up in
 * the bundle is copied into dist/THIRD_PARTY_NOTICES.txt.
 */
function writeThirdPartyNotices(metafile) {
  const packages = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const match = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (match) {
      packages.set(match[1], true);
    }
  }
  const sections = [...packages.keys()].sort().map((dir) => {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const licenceFile = readdirSync(dir).find((f) => /^(licen[cs]e|copying)/i.test(f));
    const text = licenceFile
      ? readFileSync(join(dir, licenceFile), 'utf8').trim()
      : `License: ${pkg.license ?? 'see package'}`;
    return `${pkg.name}@${pkg.version}\n${'-'.repeat(60)}\n${text}\n`;
  });
  writeFileSync(
    'dist/THIRD_PARTY_NOTICES.txt',
    `Sattest bundles the following packages.\n\n${sections.join('\n')}`
  );
  return packages.size;
}

// Start clean so a development source map never lingers next to a production
// bundle.
rmSync('dist', { recursive: true, force: true });

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  const result = await esbuild.build(options);
  if (existsSync('dist')) {
    console.log(`  ${writeThirdPartyNotices(result.metafile)} bundled packages noted`);
  }
  if (process.argv.includes('--analyze')) {
    console.log(await esbuild.analyzeMetafile(result.metafile));
  }
}
