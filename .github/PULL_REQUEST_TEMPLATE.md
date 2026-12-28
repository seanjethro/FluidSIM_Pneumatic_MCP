## Summary

<!-- Briefly describe what changed and why. -->

## Type of Change

- [ ] Bug fix
- [ ] Feature / component registry update
- [ ] Layout / routing / SVG renderer improvement
- [ ] Simulation / validator fix
- [ ] Security / hardening
- [ ] Documentation / community files

## Verification Checklist

- [ ] `npm run verify` passes locally (all 8 gates: typecheck, build, Gate 1 arch/SCC/stdio, prototypes, golden `.ct`, tests, doctor source & dist)
- [ ] No stdout `console.*` leaks in `src/` or `bin/`
- [ ] Docs updated if tool schemas, CLI flags, or catalog counts changed

## Real FluidSIM-P 4.5 Verification (if applicable)

<!-- Honestly report what was checked in real `fl_sim_p.exe` vs. headlessly. -->

- **Tested in `fl_sim_p.exe`?** Yes / No (not applicable / unavailable)
- **Checked items:** (e.g., `extract-fluidsim-prototypes.ts --verify --sym-dir`, zoomed component crops, native valve dialogs, F9 Play warning count)
- **Not yet verified in real app:**
