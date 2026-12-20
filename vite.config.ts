import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'crew-dev-csp-relax',
      apply: 'serve',
      transformIndexHtml(html) {
        // Only relax the <meta> CSP during Vite dev HMR so React Fast Refresh preamble can run;
        // production `vite build` retains the strict script-src 'self' CSP untouched.
        return html.replace(
          /<meta\s+http-equiv="Content-Security-Policy"[^>]*>/i,
          '',
        );
      },
    },
  ],
  base: './',
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'src/shared'),
      '@renderer': path.resolve(__dirname, 'src/renderer'),
    },
  },
  build: {
    outDir: 'dist/renderer',
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    port: 5179,
    strictPort: true,
  },
});
