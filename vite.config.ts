import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    // Relative asset URLs, so the same build works at /games/<slug>/ on
    // virtualsociety.top (through the Worker's proxy) and at / on Render.
    // The page must end in a trailing slash; the Worker redirects the bare path.
    base: './',
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
  };
});
