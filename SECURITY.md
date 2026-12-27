# Security Policy

## Workspace Isolation & Filesystem Safety
- All file operations performed by `fluidsim-pneumatics-mcp` are strictly confined inside the configured `--workspace` root using realpath resolution across every ancestor directory, preventing symlink and NTFS junction escapes.
- Backup copy creation (`*.bak`) inspects `lstatSync` targets and refuses symlinks/junctions before writing.
- Windows Alternate Data Streams (`:`), reserved DOS device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1..9`, `LPT1..9`), and path traversal (`..`) are rejected.
- `read-only` access mode enforces static policy checks and refuses to initialize missing workspace directories even when `--init-workspace` is supplied.
- Mutating tools default to `overwrite: false`, and transactional saves automatically roll back prior file bytes (or remove new files) if roundtrip, F6 visual/geometry, or F9 solver checks fail.

## Transport & Network Hardening
- Default transport is local `stdio` (`--mode read-only` unless `--mode authoring` is explicitly requested).
- The Streamable HTTP transport (`npm run start` / `npm run dev`) binds exclusively to `127.0.0.1` in `read-only` mode by default.
- Non-loopback HTTP binds in `authoring` mode are refused at startup unless a Bearer token (`--auth-token` or `FLUIDSIM_MCP_AUTH_TOKEN`) is supplied.
- Loopback HTTP listeners enforce strict `Host` and `Origin` header allowlisting against DNS-rebinding attacks, enforce JSON-RPC batch bounds (max 20) and 4 MB body limits without HTML stack traces, redact absolute filesystem paths from `/health`, and rate-limit per client IP.

## Codec & Simulator Resource Guards
- `.ct` binary decompression bounds output memory linearly relative to the container stream size and rejects `W === (1 << indexBits)` amplification bombs and oversized payloads before allocation.
- `.ct` text scalar emissions strip CR/LF/NUL and truncate non-Latin-1 codepoints safely to prevent container section injection (`ENDCT`).
- Headless simulation validates snapshot bounds (`MAX_SAFE_INTEGER` tick bombs, non-finite numbers) and caps ticks per invocation.

## Reporting a Vulnerability
Please report security issues privately to the repository maintainers with reproduction steps and affected version details before public disclosure.
