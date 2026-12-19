import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    cors: false,
    port: Number(process.env.IUI_FOR_T3CODE_RELAY_PORT ?? 8798),
    strictPort: true,
  },
  plugins: [cloudflare({ types: { generate: false } })],
});
