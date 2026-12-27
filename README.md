# `fluidsim-pneumatics-mcp` (`v3.0.0`)

100% headless, cross-platform, agent-native **Model Context Protocol (MCP)** server for **Festo FluidSIM Pneumatics 4.5** (`.ct` and `.fsim.json` circuits).

## Key Capabilities (`v3.0.0`)
- **Zero GUI / Zero OS Dependencies:** Pure Node.js 20+ / TypeScript over `stdio` or hardened Streamable HTTP. Runs identically on Linux, WSL, macOS, and Windows.
- **Strictly Acyclic 9-Level Architecture:** Clean modular separation across `core -> registry -> ir -> routing -> layout -> (safety | codec | simulator) -> workflows -> mcp -> bin`, mechanically verified with zero exemptions and Tarjan SCC cycle detection (`npm run check-arch`).
- **Native FluidSIM 4.5 `.ct` Codec (Empirically Verified):** Full binary container codec (`XOR 0x9A` + LZ/RLE profiles `W=2048` & `W=512`, all 4 official magic prefixes, RLE ring wrap, `COPREVIEW` & `BEGIN_FSPREVIEW` preservation, anti-bomb decompression bounds), decomposed AST import/emit, **54/54** empirically verified component definitions in `src/registry/fluidsim45Registry.ts`, accurate inline port terminators (`EX3` silencer vs `EX1 + S closed B T` blind plug vs `EX4` open exhaust), and tested against **473** official FluidSIM 4.5 `.ct` and `sym/*.ct` files (`docs/CT_FORMAT_4_5.md`).
- **High-Speed Layout, Bitmap A* Routing & Headless SVG Renderer:** Top-down hierarchical placement (`layoutRouter`), O(1) bitmap obstacle/port-halo A* orthogonal wire routing (`wireRouter`), collision-free label placement (`labelPlacer`), and built-in ISO 1219 SVG schematic preview (`workflows/svgRenderer`, 128 KB MCP payload budget).
- **Closed-Loop Verification & Coupled Physics Simulator:** Static pneumatic/electrical validator (`validator.ts`) and decomposed coupled solver (`pneumatic/*`, `electricalSolver.ts`, `simulator.ts`, `sequenceVerifier.ts`) supporting `air_motor`, nodal throttle conductance, trapped check-valve pressures, `PEW` pressure switches, `5/3` exhaust centers, `WAIT:` dwell timing verification, simultaneous motion checks, IEC labels (`-1A1`, `CYL_A`), and strict E-stop safety verification.
- **Hardened Boundaries & Transactional Safety:** `read-only` vs `authoring` access modes, `overwrite: false` defaults on mutating tools, multi-level ancestor realpath/symlink/ADS/reserved-name workspace jail, atomic writes with unconditional rollback on roundtrip/F6/F9 failures, safe HTTP defaults (`127.0.0.1` + `read-only`, mandatory `--auth-token` for non-loopback authoring, `Host`/`Origin` DNS-rebinding protection, path-redacted `/health`, rate limits), and `SECURITY.md`.

## Drawing quality for AI agents

Use the [agent playbook](SKILL.md) when building or editing a circuit. The server sends the same workflow during MCP initialization. It compares layouts in memory, checks the serialized drawing in the requested format, and rejects hard collisions before saving generated files. Read `layoutReview` separately from simulation results. Use `circuit_auto_layout` with `dryRun: true` to compare an existing file with alternatives without modifying it.

## CLI Usage

```bash
# Run headless diagnostics (checks golden fixtures, codec status, catalog counts)
npm run mcp -- doctor --json

# Inspect and verify all 6 golden FluidSIM 4.5 .ct fixtures
npm run inspect-ct -- --check-golden

# Start stdio MCP server in authoring mode
npm run mcp -- serve --workspace ./workspace --mode authoring

# Start local Streamable HTTP server cleanly (read-only by default on 127.0.0.1)
npm run dev

# Generate ready-to-paste MCP client configuration
npm run mcp -- print-config --client vscode --workspace ./workspace
npm run mcp -- print-config --client antigravity --workspace ./workspace
npm run mcp -- print-config --client gemini-cli --workspace ./workspace
npm run mcp -- print-config --client claude --workspace ./workspace
npm run mcp -- print-config --client codex --workspace ./workspace
```

## Development & 8-Gate Trust Pyramid Verification

```bash
npm run typecheck
npm test
npm run check-arch
npm run build
npm run verify
```
