// SPDX-License-Identifier: Apache-2.0
import { resolve } from 'node:path';

await Bun.build({
  entrypoints: ['./memory.ts'],
  target: 'node',
  minify: true,
  outdir: '/out',
  naming: 'memory.mjs',
  plugins: [{
    name: 'node-sqlite',
    setup(build) {
      build.onResolve({ filter: /^bun:sqlite$/ }, () => ({ path: resolve('sqlite.js') }));
    },
  }],
});
