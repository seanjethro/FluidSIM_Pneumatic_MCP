# Trust Pyramid Verification & Agentic FluidSIM 4.5 Simulation Guide

## 1. Trust Pyramid Verification Gates

Run the complete deterministic verification suite with one command:

```bash
npm run verify
```

| Layer | Gate | Mechanically Enforces |
|---|---|---|
| **Static Types & Bundle** | `tsc --noEmit` + `esbuild` | Zero hidden type errors masked by bundler type stripping. |
| **Gate 1 — Architecture & Stdio Purity** | `scripts/check-architecture.ts` | Zero `console.log`/`info`/`debug`/`warn` in `src/` and `bin/`; zero `process.stdout.write` leaks inside `src/`; zero GUI/COM/native binary imports; strict acyclic layer boundaries. |
| **Empirical Prototypes & Golden Fixtures** | `extract-fluidsim-prototypes.ts --verify` + `inspect-ct.ts --check-golden` | All prototypes match metadata invariants and all 6 golden FluidSIM 4.5 `.ct` fixtures decode/roundtrip cleanly. |
| **Gate 2 — Binary LZ Bounds & Container Fuzzing** | `src/tests/trustPyramidFuzz.test.ts` | Deterministic seeded fuzzing (extended `W=2048` + compact `W=512`), `refWrapReads === 0`, `uninitializedReads === 0`, clean `EngineeringError` rejection on truncated/corrupted inputs, exact `BEGINSYM` opcode arity (`1:5`, `3:6`, `4:9`, `5:10`), and verbatim `previewBlockB64`/`BEGIN_FSPREVIEW` preservation after patches. |
| **Gate 3 — Exhaustive Valve F9 & Single-Wire Invariants** | `src/tests/trustPyramidExhaustive.test.ts` | Exhaustive matrix over all valve families (`WV_2`, `WV_3`, `WV_4`, `WV_5` closed/exhausted/pressurized), actuation pairings, and all 16 $D_4$ orientations (`rot` × `FLIPPED 0..3`) plus generated multi-actuator circuits. |
| **Gate 4 — Live Dual-Transport MCP Matrix** | `src/tests/trustPyramidTransport.test.ts` | Drives all 20 MCP tools live over **stdio** (pure JSON-RPC stdout) and **Streamable HTTP** (`/health`, `nosniff`, malformed JSON `400`/`-32700`, `maxSessions` `503`, TTL expiry `404`, clean shutdown). |
| **Gate 5 — Gemini Schema & Error Contracts** | `src/tests/trustPyramidTransport.test.ts` | Audits every live tool `inputSchema` for zero unsupported OpenAPI 3.0 keywords and verifies structured `{ ok: false, error: { category, code, message, suggestedFix } }` envelopes on every failure path. |
| **Doctor Self-Test** | `bin/fluidsim-mcp.ts doctor --json` & `dist/bin/fluidsim-mcp.js doctor --json` | Proves both source and bundled distribution pass full IR + native `.ct` self-test. |

> **Environment Boundary Note:** Native Windows `fl_sim_p.exe` is unavailable in Linux CI/dev environments. Passing `npm run verify` proves empirical `.ct` byte, container, AST, solver, layout, schema, and headless physics invariance against the golden FluidSIM 4.5 fixtures; perform a final visual/F6/F9 smoke check in real Windows FluidSIM 4.5 before field deployment.

---

## 2. How AI Agents Configure & Run FluidSIM 4.5 Simulations

Real Festo FluidSIM 4.5 operation combines **entering physical component parameters** with **controlling execution & reading the State Diagram**. Agents should follow this exact workflow:

1. **Discover exact keys & legal numeric bounds via `catalog_search`:**
   - Every parameter entry now returns `min`, `max`, `unit`, `defaultValue`, `enumValues`, and `description`.
   - Linear actuators support FluidSIM's Parameter & External Load values: `strokeMm`, `pistonDiameterMm`, `rodDiameterMm`, `externalLoadN`, `movingMassKg`, `mountingAngleDeg`, `staticFriction`, `slidingFriction`, `internalLeakageLMinMpa`, `cushioning`, `initialPositionMm`.
   - Throttle / flow-control / nozzle / orifice components accept `openingPct` from `0` (fully closed, blocks motion) to `100` (fully open).
   - Unverified physics keys roundtrip losslessly via `_MCP_PARAMS` without emitting speculative native `.ct` syntax.

2. **Define distance rules with authentic trigger windows:**
   - Pass `{ label: "a1", positionMm: 100, beginMm: 95, endMm: 100 }` (legacy `{ label, positionMm, toleranceMm }` remains supported).

3. **Run non-destructive sweeps via `circuit_simulate` & `circuit_verify_sequence`:**
   - `supplyPressureBar`: Override operating pressure (e.g., `2.0` vs `6.0` bar) without editing the `.ct` file.
   - `initialStateOverridesJson`: Override `cylinderPositionsMm`, `detentStates`, `timerElapsedMs`, or `counterCounts` at `t=0` without mutating the saved circuit.
   - `timeFactor`: Slow-motion playback ratio metadata (e.g., `5` for 1:5 slow motion).

4. **Pause, inspect, and single-step (`Run / Pause / Single Step / Reset`):**
   - Pass `includeSnapshot: true` on a short chunk (e.g., `durationMs: 100`).
   - Inspect live positions, valve spool states, pilot pressures, timers, counters, pressure switches, gauges, and vacuum cups.
   - Resume seamlessly with `initialSnapshotJson` — tick-for-tick identical to uninterrupted execution.

5. **Diagnose via State Diagram telemetry:**
   - Every simulation returns `stateDiagramSummary` (`timeFactor`, `peakPressureBar`, `minVacuumBar`, `totalSwitchTransitions`, `sensorActivationCount`, per-actuator min/max/peakSpeed/finalPct).
   - When `includeSamples: true`, each sample includes `cylinders`, `valves` (with `pilotLeftBar`/`pilotRightBar`), `relays`, `solenoids`, `timers`, `counters`, `pressureSwitches`, `gauges`, `vacuum`, and `activeSensors`.
