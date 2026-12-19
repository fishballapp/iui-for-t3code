import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsdown';

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const assetsDir = path.join(packageDir, 'assets');
const pkgJson = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as {
  version: string;
};

// One self-contained bin (`effect`, `@effect/platform-node`, `@iui-for-t3code/protocol`, and the
// embedded kit.css / kit.js assets), so `npm i -g @fsh.ba/iui-for-t3code` installs zero dependencies
// and runs from any directory.
export default defineConfig({
  entry: { bin: 'src/bin.ts' },
  format: ['esm'],
  platform: 'node',
  clean: true,
  dts: false,
  deps: { alwaysBundle: [/.*/] },
  plugins: [
    {
      name: 'embed-kit-assets',
      load(id) {
        if (!id.endsWith(`${path.sep}kit-assets.ts`)) return null;
        const kitCss = fs.readFileSync(path.join(assetsDir, 'kit.css'), 'utf8');
        const kitJs = fs.readFileSync(path.join(assetsDir, 'kit.js'), 'utf8');
        return [
          `export const PACKAGE_VERSION = ${JSON.stringify(pkgJson.version)};`,
          `export const getKitCss = () => ${JSON.stringify(kitCss)};`,
          `export const getKitJs = () => ${JSON.stringify(kitJs)};`,
          'export const isBundled = true;',
        ].join('\n');
      },
    },
  ],
});
