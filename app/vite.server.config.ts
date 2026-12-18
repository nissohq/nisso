import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import { engineTestBuildFromEnv } from './scripts/engine/test-build.mjs'

/**
 * The headless brain (`src/server`) as one Node ESM file: `out/server/index.mjs` (`pnpm build:server`). Its second run,
 * `--mode dictation-worker`, puts the dictation worker beside it: a process of its own (src/core/dictation/node-fork.ts),
 * and one build without code splitting has one entry.
 */
export default defineConfig(({ mode }) => {
  const worker = mode === 'dictation-worker'
  return {
    resolve: { alias: { '@shared': resolve('src/shared') } },
    // The coexistence test build's engine overrides: null unless ENGINE_TEST_BUILD is set (src/main/engine/test-build.ts).
    define: {
      __ENGINE_TEST_BUILD__: JSON.stringify(engineTestBuildFromEnv(process.env)),
      // The app version the sync tells the other machine (src/shared/app-version.ts).
      __NISSO_APP_VERSION__: JSON.stringify(JSON.parse(readFileSync(resolve('package.json'), 'utf8')).version)
    },
    ssr: {
      // Bundle everything; native and optional modules stay external (resolved from node_modules at runtime).
      noExternal: true,
      external: ['node-pty', 'sherpa-onnx-node', 'bufferutil', 'utf-8-validate', 'electron']
    },
    build: {
      ssr: worker ? 'src/core/dictation/worker.ts' : 'src/server/index.ts',
      target: 'node22',
      outDir: 'out/server',
      emptyOutDir: !worker,
      minify: false,
      rollupOptions: {
        output: {
          format: 'es',
          entryFileNames: worker ? 'dictation-worker.mjs' : 'index.mjs',
          codeSplitting: false,
          banner: '#!/usr/bin/env node'
        }
      }
    }
  }
})
