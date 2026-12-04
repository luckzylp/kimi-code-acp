import { defineConfig } from 'tsdown';

import { rawTextPlugin } from '../../build/raw-text-plugin.mjs';

/**
 * The CommonJS bundle a Node single executable application runs.
 *
 * Node's SEA entrypoint is CommonJS, so the native build is a second bundle of
 * the same sources rather than a flag on `tsdown.config.ts` (whose ESM output
 * is what npm users run). Everything else matches it: one self-contained file,
 * the engine and the SDK compiled in, and the upstream raw-text plugin for the
 * `.md` prompts the engine imports.
 */
export default defineConfig({
  entry: ['./src/main.ts'],
  format: ['cjs'],
  outDir: 'dist-native',
  clean: true,
  dts: false,
  hash: false,
  platform: 'node',
  target: 'node24',
  plugins: [rawTextPlugin()],
  deps: {
    alwaysBundle: [/^@moonshot-ai\//, /^@agentclientprotocol\//],
    neverBundle: [],
  },
  outputOptions: {
    codeSplitting: false,
    entryFileNames: 'kimi-acp.cjs',
  },
});
