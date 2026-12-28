# Changelog

All notable changes to `fluidsim-pneumatics-mcp` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- [Clamp-and-press demo](examples/clamp-press.mjs) with native circuit, SVG preview and CSV motion trace. Run it with `npm run demo`.
- Animated sequence in the README, [tool reference](docs/TOOLS.md), native FluidSIM screenshots and GitHub contribution templates.
- Package metadata in `package.json` (`description`, `keywords`, `license`, `engines`, `repository`, `homepage`, `bugs`).

### Changed
- Updated links to use the current GitHub repository name.
- Committed the npm lockfile for clean installs and switched the verification build to the esbuild Node API so it also runs on Linux.
- Synced stale `54/54` component registry counts in `README.md`, `AGENTS.md`, `SKILL.md`, and empirical file counts in `docs/CT_FORMAT_4_5.md` to reflect the verified `220`-entry / `210` `sym/*.ct` library.

## [3.0.0] — Full FluidSIM-P 4.5 Library & Clean-Slate Architecture

### Added (`f7d448d`)
- Expanded component catalog to **220 entries** covering all **210/210** official Festo FluidSIM-P 4.5 `sym/*.ct` files (`pneu`: 110, `electr`: 50, `Digital`: 28, `dde`: 6, `grafcet`: 6, `misc`: 10) plus 2 inline port terminators (`EX3`, `EX1 + S closed B T`) and 5 built-in junctions (`PTriconnection` ×2, `ETriconnection`, `DTriconnection`, `GTriconnection`), including 3 composite macros (`d_mod.ct`, `d_mod2.ct`, `twohand.ct`).
- Added multi-domain `DLine` (digital) and `GLine` (GRAFCET) line emission and routing support alongside `PLine` and `ELine`.
- Added combinational Boolean digital logic evaluator in `src/simulator/digitalSolver.ts` (`SourceTrueD`, `SourceFalseD`, `AndD1`, `NotD1`, `OrD1`, `NandD1`, `NorD1`, `XorD1`, `BufferD`) with honest `SIMULATION_PARTIAL_NATIVE_COMPONENT` warnings for native C++/hardware blocks.

### Fixed (`f7d448d`, `7a17bdf`, `c961f54`, `6d27c1e`)
- Fixed **Fatal Error Code 672** in real FluidSIM-P 4.5 on `PVS2` (2 gates vs. 3) and `TimerClosedP` (3 inline gates, seconds `DELAY_TIME`).
- Fixed `nativeRot !== 0` double-rotation affecting official symbols (`pacc1.ct`, `l8.ct`, `gs3.ct`, `ms3.ct`, `ms6.ct`).
- Fixed native DXF/valve parity, Venturi shutoff venting, deterministic ISO 1219 layout with Left-Edge channel routing, and `<32 KB` `tools/list` budget.

### Architecture & Security (`94b490d`)
- Clean-slate `v3.0.0` rewrite into a strictly acyclic 9-level DAG (`core -> registry -> ir -> routing -> layout -> (safety | codec | simulator) -> workflows -> mcp -> bin`) enforced with Tarjan SCC cycle detection and zero exemptions.
- Hardened `.ct` binary codec (`XOR 0x9A` + LZ/RLE `W=2048`/`W=512`, all 4 official magic prefixes, RLE ring wrap, `COPREVIEW` & `BEGIN_FSPREVIEW` preservation, anti-bomb decompression bounds, section-injection guards).
- Hardened `WorkspaceGuard` (ancestor realpath/symlink/ADS/reserved-name jail, `.bak` symlink refusal), safe loopback/read-only HTTP defaults, mandatory `--auth-token` for non-loopback authoring, `Host`/`Origin` DNS-rebinding checks, and transactional save rollback on roundtrip/F6/F9 failures.
- Built 8-gate Trust Pyramid runner (`npm run verify`) and cross-platform GitHub Actions CI (`ubuntu-latest` + `windows-latest`).
