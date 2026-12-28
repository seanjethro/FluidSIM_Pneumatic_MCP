import { build } from 'esbuild';

// The esbuild CLI can be a native executable on Unix and a JS wrapper on Windows.
// Use the same Node API for both npm run build and the verification suite.
await build({
  entryPoints: ['bin/fluidsim-mcp.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  outfile: 'dist/bin/fluidsim-mcp.js',
  logLevel: 'info',
});
