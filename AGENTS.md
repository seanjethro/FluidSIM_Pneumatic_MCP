# AGENTS.md — Operating & Contributing Guide for `fluidsim-pneumatics-mcp` (`v3.0.0`)

## Core Architecture Rules
1. **100% Headless & Cross-Platform:** Zero GUI launchers, Windows COM/DDE/OPC bridges, or OS-specific native binaries. Everything — including the pure-TypeScript ISO 1219 SVG schematic preview renderer (`src/workflows/svgRenderer.ts`) — runs in pure Node.js 20+ / TypeScript over `stdio` or hardened Streamable HTTP.
2. **Stdio Protocol Purity:** Never call `console.log`/`info`/`debug`/`warn` (or any stdout `console.*` method) inside `src/` or `bin/`. All diagnostics and startup banners MUST write exclusively to `process.stderr`.
3. **Strictly Acyclic 9-Level DAG (Tarjan SCC Enforced):** Dependencies in `src/` follow the monotonic hierarchy `core` -> `registry` -> `ir` -> `routing` -> `layout` -> (`safety` | `codec` | `simulator`) -> `workflows` -> `mcp`, with zero cross-imports among `safety`/`codec`/`simulator`, zero exempted edges, and zero runtime file cycles (enforced by `scripts/check-architecture.ts`).
4. **Empirical `.ct` Fidelity (No Hallucinated Syntax):**
   - Native FluidSIM Pneumatics 4.5 `.ct` binary decompression/compression (`src/codec/ctBinaryCodec.ts`, supporting all 4 official magic prefixes, RLE ring wrap, `BEGIN_FSPREVIEW`, and `COPREVIEW`) and AST import/emission (`ctAst.ts`, `ctImport.ts`, `ctEmit.ts`) are verified against all 6 golden `.ct` fixtures in `fixtures/golden/` and tested against 473 official FluidSIM 4.5 `.ct` and `sym/*.ct` files (see `docs/CT_FORMAT_4_5.md`).
   - All **220** FluidSIM 4.5 catalog entries (`src/registry/fluidsim45Registry.ts`, covering all **210/210** official `sym/*.ct` files + 2 inline port terminators + 5 built-in junctions, including 3 composite macros `d_mod.ct`, `d_mod2.ct`, and `twohand.ct`) are empirically verified (`--sym-dir`) with accurate dimensions, gate coordinates, and DXF symbol data.
   - Untouched `.ct` container sections (headers, WMF preview, `BEGIN_FSPREVIEW`, `COPREVIEW`, `BEGINDSD`, `BEGINSYM`, decorative objects) MUST survive parse -> serialize -> re-parse untouched.
5. **Zero Coordinate Burden:** Never require callers/agents to calculate 2D pixel/mm coordinates. Topology layout (`src/layout/layoutRouter.ts`) and bitmap A* orthogonal routing (`src/routing/wireRouter.ts`) handle placement and routing automatically.
6. **Transactional Write Safety & Safe Defaults:** Every mutating tool defaults to `overwrite: false` and passes:
   - `enforceToolPolicy` (`authoring` mode required)
   - `WorkspaceGuard` ancestor realpath/symlink/ADS/reserved-name jail & atomic write (`src/safety/workspaceGuard.ts`)
   - `runWritePreflight` (`src/ir/writePreflight.ts`)
   - `saveCircuitWithPostcondition` (`src/workflows/transactions.ts` — full rollback if lossless roundtrip, F6 visual/geometry, or F9 solver checks fail).

## Verification Commands
```bash
npm run verify
```
> **Important:** `npm run verify` and `src/workflows/svgRenderer.ts` are **smoke checks only** — never proof of real FluidSIM-P 4.5 visual, dialog, or simulation accuracy. For any codec, valve, symbol, layout, or schematic change:
> - Run `npx tsx scripts/extract-fluidsim-prototypes.ts --verify --sym-dir "C:\Program Files (x86)\Didactic\fl_sim_p4.en\sym"` to assert exact gate coordinates, gate order, and verbatim `BEGINSYM` primitive parity.
> - Open the generated `.ct` in real `fl_sim_p.exe`, inspect `200%` zoomed crops of every branch/component against OEM references, spot-check `Configure Way Valve` dialogs, and execute real `F9` Play with zero warning popups.

Individual checks:
```bash
npm run typecheck
npm run check-arch
npm test
npm run mcp -- doctor --json
npm run inspect-ct -- --check-golden
```
See `docs/VERIFICATION_AND_SIMULATION.md` and `SECURITY.md` for Trust Pyramid gates, FluidSIM 4.5 simulation guidance, and security guarantees.
