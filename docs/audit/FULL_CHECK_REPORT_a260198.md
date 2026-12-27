# Full Verification & Audit Report — `origin/main` (`a260198`)

> **Overall Verdict: FAIL FOR FLUIDSIM 4.5 PRODUCTION EXECUTION**
> While `npm run build` and `npm test` (`50/50`) pass in Node, **`npm run typecheck` (`tsc --noEmit`) fails**, and **every freshly generated v2 `.ct` file fails to open in real Festo FluidSIM Pneumatics 4.5 (`fl_sim_p.exe`)** (`Unknown file format.` or empty MDI workspace). Untouched raw-AST roundtrip of existing `.ct` files still loads, passes F6, and simulates cleanly in FluidSIM 4.5.

---

## 1. Git State & Pulled Changelog

- **Repository:** `fluidsim-pneumatic-mcp`
- **Local WIP Backup:** Stashed 9 modified working-tree files (`+1673 / -808` lines) prior to pulling under stash `pre-pull-backup-2026-11-24`.
- **Fast-Forward Pull:** `2cc39fe..a260198` (`origin/main`, 31 files changed, `+8,454 / -4,399` lines).

| Commit | Author & Date | Summary | Scope |
|---|---|---|---|
| `a8223912a594e42e5806fe52c848794853261ea7` | Sean J (`2026-11-23 17:20 +07:00`) | `feat(layout): implement topological layout and F9 verification` | 31 files (`+8426 / -4401`) |
| `a260198d30a562d9e70812b5b71626efb70871f4` | Sean J (`2026-11-24 14:01 +07:00`) | `feat(codec): standardize symbol primitives and electrical rail classes` | 4 files (`+86 / -56`) |

---

## 2. Build, Typecheck & Automated Test Results

| Check | Command | Result | Details |
|---|---|---|---|
| **Typecheck** | `npm run typecheck` (`tsc --noEmit`) | **FAIL** | `src/codec/ctTextCompiler.ts(843,76): error TS2554: Expected 1-2 arguments, but got 3.` |
| **Bundle Build** | `npm run build` (`esbuild`) | **PASS** | `dist/bin/fluidsim-mcp.js` (`621.4kb` in `366ms`) |
| **Unit & Integration Tests** | `npm test` (`tsx --test src/tests/*.test.ts`) | **PASS** | `50 / 50` tests passed (`0` fail, `0` skipped, `73.61s`) |
| **Prototype Verify** | `npx tsx scripts/extract-fluidsim-prototypes.ts --verify` | **PASS** | Reports `54 / 54` prototypes (metadata self-check only) |

---

## 3. MCP Runtime, SVG Diagnostics & Ground-Truth Roundtrip

1. **`fluidsim_doctor`:** `status: "ok"`, `serverVersion: "0.3.0"`, `catalog.count: 54`, `verifiedFluidsim45Count: 54`, `irJsonRoundtripOk: true`, `nativeCt45RoundtripOk: true`, all 6 golden fixtures present.
2. **Distributing Station (`circuit_build` → `check_distributing.ct`):** `componentOverlaps: 0`, `wireThroughComponent: 0`, `wireCrossings: 9`, `labelOverlaps: 0`, `labelWireHits: 1`, `totalWireLengthMm: 1922.2`, `bendCount: 38`, `qualityScore: 85`, `visualLayoutOk: true`, `f9SolverOk: true`.
3. **Testing Station (`circuit_build` → `check_testing.ct`):** `componentOverlaps: 0`, `wireThroughComponent: 0`, `wireCrossings: 8`, `labelOverlaps: 0`, `labelWireHits: 1`, `totalWireLengthMm: 1761`, `bendCount: 33`, `qualityScore: 86`, `visualLayoutOk: true`, `f9SolverOk: true`.
4. **Electro-Pneumatic Step-Chain `A+ B+ B- A-` (`circuit_generate_from_spec` → `check_electropneu.ct`):** `componentOverlaps: 0`, `wireThroughComponent: 0`, **`wireCrossings: 158`**, `labelOverlaps: 0`, `labelWireHits: 2`, `totalWireLengthMm: 4357.8`, `bendCount: 103`, `qualityScore: 76`.
5. **Ground-Truth Roundtrip:**
   - `distributing station.ct`: `29` components, `31` connections, `5` static errors (`UNBOUND_VALVE_SOLENOID`), `invOk: false`, `overlaps: 4`, `f9Ok: true`.
   - `testing station.ct`: `32` components, `35` connections, `7` static errors (`3x OPEN_PNEUMATIC_PORT` on `nozzle` port `2` + `4x UNBOUND_VALVE_SOLENOID`), `invOk: false`, `overlaps: 8`, `f9Ok: true`.

---

## 4. Real Festo FluidSIM Pneumatics 4.5 (`fl_sim_p.exe`) Verification Matrix

| Circuit | Origin | Load in `fl_sim_p.exe` | `F6` Check Drawing | `F9` Start Simulation |
|---|---|---|---|---|
| `check_distributing.ct` | Fresh `circuit_build` | **FAIL** — `FluidSIM: Unknown file format.` | N/A | N/A |
| `check_testing.ct` | Fresh `circuit_build` | **FAIL** — Empty MDI workspace | N/A | N/A |
| `check_electropneu.ct` | Fresh `circuit_generate_from_spec` | **FAIL** — `FluidSIM: Unknown file format.` | N/A | N/A |
| `rt_dist.ct` | Roundtrip of real `distributing station.ct` | **PASS** (`0` dialogs) | **PASS** — `No superficial errors detected.` | **PASS** — Live simulation (`0:01.400`, `0` warnings) |
| `rt_test.ct` | Roundtrip of real `testing station.ct` | **PASS** (`0` dialogs) | **WARN** — Original warnings (`Open connections.`, `Lines through connections.`, `Superimposed components.`) | **PASS** — Simulates live (`0:00.680`) after warning prompt |

---

## 5. Prioritized Defect Register

### P0 — Critical Blockers
1. **P0-1 (`src/codec/ctTextCompiler.ts:843` vs `src/codec/ctSymbolLibrary.ts:60`):** Calls `symAlloc.allocateForComponent(comp, emittedRot, flip)` where the 2nd parameter is now `unitPerMm`. Fails `tsc --noEmit` (`TS2554`) and scales `SYM` primitives by `0` (`1 0 0 0 0`) or `90`/`180` instead of `3072`.
2. **P0-2 (`src/codec/prototypes/fluidsim45Prototypes.ts` & `src/codec/ctValveCompiler.ts:491`):** Every compiled component and valve emits ` F enum UNKNOWN B T`, which combined with zero-scaled `SYM` blocks causes FluidSIM 4.5 to reject freshly generated `.ct` files (`Unknown file format.`).
3. **P0-3 (`src/codec/prototypes/fluidsim45Prototypes.ts`):** Hand-authored instead of extracted from FluidSIM `sym/*.ct`:
   - `indicator_lamp` uses `E_H001` instead of `lampe`.
   - Wrong dimensions on `FilterP` (`8×8` vs `20×11.31`), `CheckValve*` (`12×8` vs `2.83×8`), `CheckValvePilotOperatedSpringLoadedP` (`16×10` vs `10×16`), `PAV1` (`14×12` vs `20×10`), `PSW1` (`10×10` vs `17×8`).
   - Swapped port terminators (`exhaust_silencer=EX3`, `blind_plug=EX4`; real FluidSIM uses `EX1`=plug, `EX4`=silencer).
   - Non-existent `symSource` paths (`sym/pneu/psup/...`, `sym/pneu/valv/...`).
4. **P0-4 (`src/codec/ctValveCompiler.ts:145-250, 515-525`):** `WV_2` uses `C2P`/`C2C` instead of `C2O`/`C2B`; `WV_5` 5/3 closed center uses `C5C` instead of `C5B`; `CONF_L`/`CONF_R` hardcoded to `0` instead of `1` / `3`.

### P1 — Major Issues
5. **P1-1 (`src/simulator/validator.ts`):** Real `distributing station.ct` and `testing station.ct` fail static validation (`UNBOUND_VALVE_SOLENOID` on pneumatic-only sheets, `OPEN_PNEUMATIC_PORT` on `NozzleP` port `2`).
6. **P1-2 (`src/authoring/layoutRouter.ts` & `src/codec/ctWireRouter.ts`):** Electro-pneumatic step-chain `A+ B+ B- A-` emits `158` wire crossings (`bendCount: 103`, `4,357.8 mm` wire length).
7. **P1-3 (`package.json` / tests):** `npm test` passes `50/50` while `tsc --noEmit` fails and generated `.ct` files fail to open in FluidSIM 4.5.

### P2 — Minor
8. **P2-1 (`public/assets/aistudio/image_948fbf27.png`):** `101 KB` screenshot asset committed in `a822391`; verify if intentional.

---

## 6. Recommended Next Actions
1. Fix `ctTextCompiler.ts:843` to pass `unitPerMm` and gate builds/tests on `npm run typecheck`.
2. Remove `F enum UNKNOWN B T` from `fluidsim45Prototypes.ts` and `ctValveCompiler.ts:491`, then re-test in `fl_sim_p.exe`.
3. Regenerate `fluidsim45Prototypes.ts` directly from FluidSIM 4.5's official `sym\*.ct` files (`lampe`, `FilterP`, `CheckValve*`, `PAV1`, `PSW1`, `EX1`/`EX4`, `WV_*` `CV_ID` / `CONF_*`).
4. Fix `validator.ts` pneumatic-only/`NozzleP` rules and reduce electro-pneumatic ladder wire crossings.
