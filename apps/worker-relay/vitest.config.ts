import { defineConfig } from 'vitest/config';

// Node tests run without `@cloudflare/vite-plugin` (which lives in `vite.config.ts` for `cf dev`/`cf build`).
export default defineConfig({});
