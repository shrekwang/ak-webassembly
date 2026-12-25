import {bindings, defineConfig} from 'cf/config';

export default defineConfig({
  worker: {
    name: 'tuya-ai-chat',
    entrypoint: './worker.mjs',
    compatibilityDate: '2026-10-01',
    workersDev: true,
    previewUrls: false,
    assets: {runWorkerFirst: true, htmlHandling: 'none'},
    env: {ASSETS: bindings.assets()},
  },
});
