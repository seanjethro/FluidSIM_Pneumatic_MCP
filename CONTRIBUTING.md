# Contributing to `fluidsim-pneumatics-mcp`

Thank you for helping improve headless Festo FluidSIM Pneumatics 4.5 tooling!

## Development Setup

Requirements:
- Node.js **20+** (CI runs on Node **22**, Linux + Windows)
- npm (install with `npm ci`)
- Optional (for native parity/visual checks): licensed Festo FluidSIM Pneumatics 4.5 (`fl_sim_p.exe`) on Windows

```bash
git clone https://github.com/seanjethro/fluidsim-pneumatic-mcp.git
cd fluidsim-pneumatic-mcp
npm ci
npm run verify
```

## Architecture & Coding Rules

Read [AGENTS.md](AGENTS.md) before opening a pull request. The key invariants enforced mechanically by CI (`scripts/check-architecture.ts`) are:

1. **Headless & cross-platform:** No GUI launchers, Windows COM/DDE/OPC bridges, or native binary dependencies in `src/`.
2. **Stdio protocol purity:** Never call `console.log`/`info`/`debug`/`warn` (or any stdout `console.*` method) in `src/` or `bin/`. Write diagnostics only to `process.stderr`.
3. **Strictly acyclic 9-level DAG:** Dependencies must follow:
   `core -> registry -> ir -> routing -> layout -> (safety | codec | simulator) -> workflows -> mcp -> bin`
   Zero cross-imports among `safety`/`codec`/`simulator`, zero grandfathered exemptions, and zero Tarjan SCC cycles.
4. **Zero hallucinated `.ct` syntax:** Extract component dimensions, gate counts, gate order, DXF flags, and verbatim `BEGINSYM` primitives directly from official FluidSIM 4.5 `sym/*.ct` files. Do not hand-approximate.
5. **Safe defaults:** Mutating tools default to `overwrite: false`, require `authoring` mode, enforce `WorkspaceGuard`, and run transactional rollback on roundtrip, F6, or F9 failures.

## Updating the Generated Component Library

If you have a licensed local FluidSIM 4.5 installation and need to refresh or verify registry definitions:

```bash
npx tsx scripts/extract-fluidsim-prototypes.ts --verify --sym-dir "C:\Program Files (x86)\Didactic\fl_sim_p4.en\sym"
```

Include a short summary in your PR noting which symbols or gate definitions changed and why.

## Verification Checklist Before Submitting a PR

Run the full 8-gate Trust Pyramid locally:

```bash
npm run verify
```

For changes affecting the `.ct` codec, valve configurations, DXF symbols, layout, or routing:
1. Run `extract-fluidsim-prototypes.ts --verify --sym-dir <path>` when FluidSIM 4.5 `sym/` files are available.
2. Open the exported `.ct` file in real `fl_sim_p.exe`, inspect zoomed views of affected components/branches (symbol glyph, arrow directions, port alignment, return mechanisms, labels), open native property dialogs on representative valves, and press **F9 (Play)** to verify zero error/warning dialogs.
3. Describe honestly in the PR what was verified in real FluidSIM-P 4.5 vs. what was checked headlessly.

## Reporting Bugs & Suggesting Features

- Use the [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) or [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml) templates.
- For security vulnerabilities, see [SECURITY.md](SECURITY.md) — please report privately instead of opening a public issue.
- All participation is governed by our [Code of Conduct](CODE_OF_CONDUCT.md).
