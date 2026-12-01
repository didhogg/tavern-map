import { defineConfig } from 'vite'
import { hoi4DemoPlugin } from './dev/hoi4-demo.ts'

export default defineConfig({
  plugins: [hoi4DemoPlugin()],
  resolve: {
    // Optional decoder pulled in by flatgeobuf for .fgb.zst only; see src/stubs/zstd-wasm.ts.
    alias: { '@bokuweb/zstd-wasm': new URL('./src/stubs/zstd-wasm.ts', import.meta.url).pathname },
  },
  // SillyTavern serves extensions from a nested path, not the site root.
  base: './',
  build: {
    lib: {
      entry: 'src/index.ts',
      formats: ['es'],
      fileName: () => 'index.js',
      cssFileName: 'style',
    },
    outDir: 'dist',
    emptyOutDir: true,
    cssCodeSplit: false,
    sourcemap: true,
    rollupOptions: {
      output: {
        // One index.js as before: libraries' optional dynamic imports (flatgeobuf's zstd
        // decoder) are inlined instead of becoming hashed side chunks.
        inlineDynamicImports: true,
        banner: '/*! Tavern Map prototype — includes MapLibre GL JS (BSD-3-Clause). See NOTICE.md. */',
        assetFileNames: (asset) => {
          const name = asset.names?.[0] ?? ''
          if (name.endsWith('.css')) return 'style.css'
          // Keep the MapLibre worker next to index.js with a .js extension so
          // every static server serves it with a JavaScript MIME type.
          if (name.endsWith('.mjs')) return 'maplibre-gl-worker.js'
          return 'assets/[name]-[hash][extname]'
        },
      },
    },
  },
})
