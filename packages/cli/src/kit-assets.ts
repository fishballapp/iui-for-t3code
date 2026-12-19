import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(currentDir, '..');
const assetsDir = path.join(packageDir, 'assets');

const readPackageVersion = (): string => {
  try {
    const raw = fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
};

export const PACKAGE_VERSION = readPackageVersion();
export const isBundled = false;

export const getKitCss = (): string => fs.readFileSync(path.join(assetsDir, 'kit.css'), 'utf8');
export const getKitJs = (): string => fs.readFileSync(path.join(assetsDir, 'kit.js'), 'utf8');
