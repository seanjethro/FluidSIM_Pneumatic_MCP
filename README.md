<h1 align="center">FluidSIM MCP</h1>

<p align="center">
  <strong>Turn a motion sequence into an editable FluidSIM Pneumatics 4.5 circuit.</strong><br>
  Your AI assistant can draw, edit and simulate <code>.ct</code> circuits locally, without opening FluidSIM.
</p>

<p align="center">
  <a href="https://github.com/seanjethro/FluidSIM_Pneumatic_MCP/actions/workflows/ci.yml"><img src="https://github.com/seanjethro/FluidSIM_Pneumatic_MCP/actions/workflows/ci.yml/badge.svg?branch=main" alt="Windows and Linux CI"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-20%2B-397547?logo=nodedotjs&amp;logoColor=white" alt="Node.js 20 or newer"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2563ad" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#run-the-demo"><strong>Demo</strong></a> ·
  <a href="#connect-your-client">Setup</a> ·
  <a href="#inside-fluidsim">Screenshots</a> ·
  <a href="docs/TOOLS.md">20 tools</a>
</p>

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/clamp-press.svg#still">
  <img src="docs/assets/clamp-press.svg" alt="Two simulated cylinders with synchronized position traces. A extends 100 mm, B extends 80 mm, a 500 ms timer runs, then B and A retract.">
</picture>

> Build a clamp-and-press circuit. Extend A to clamp the part, extend B to press it, wait 500 ms, then retract B before releasing A.

The chart replays the [simulated cylinder positions](examples/clamp-press.mjs) at half speed. The shaded band marks the 500 ms delay.

## Run the demo

You need **Git, Node.js 20+ and npm**. The demo runs on your computer without an AI account or a FluidSIM installation.

```sh
git clone https://github.com/seanjethro/FluidSIM_Pneumatic_MCP.git
cd FluidSIM_Pneumatic_MCP
npm ci
npm run demo
```

This builds the server and runs a [small MCP client](examples/clamp-press.mjs) over stdio. Each run creates a fresh folder under `demo-output/`.

| Open this file | What to look for |
| --- | --- |
| **`schematic.svg`** in a browser | Follow the two cylinders down to their valves and the 24 V relay logic. |
| **`motion.csv`** in a spreadsheet | Plot A and B in millimetres. The demo samples every 50 ms. |
| **`clamp-press.ct`** in FluidSIM | Inspect the editable circuit, valve settings and connections. |

The sequence `A+ → B+ → WAIT:500ms → B− → A−` should pass at **3,460 ms**. The drawing check flags **five wire crossings** for review. Zoom in on the relay wiring in the SVG to distinguish crossings from junctions.

## Connect your client

After the demo, run the command for your client from the repo root. It prints a local [Model Context Protocol](https://modelcontextprotocol.io/) configuration with absolute paths. Merge the entry into your settings, then restart the client.

<details>
<summary><strong>Claude Desktop</strong></summary>

```sh
node dist/bin/fluidsim-mcp.js print-config --client claude --workspace ./demo-output --mode read-only
```

Open [Settings → Developer → Edit Config](https://modelcontextprotocol.io/docs/develop/connect-local-servers) and add the server under `mcpServers`.

</details>

<details>
<summary><strong>Codex</strong></summary>

```sh
node dist/bin/fluidsim-mcp.js print-config --client codex --workspace ./demo-output --mode read-only
```

Add the printed TOML section to [`~/.codex/config.toml`](https://developers.openai.com/codex/mcp/).

</details>

<details>
<summary><strong>VS Code with GitHub Copilot</strong></summary>

```sh
node dist/bin/fluidsim-mcp.js print-config --client vscode --workspace ./demo-output --mode read-only
```

Run **MCP: Add Server** in the Command Palette. Choose stdio and use the printed `command` and `args`. For [Copilot’s portable JSON format](https://code.visualstudio.com/docs/agents/reference/mcp-configuration), put the server entry under `mcpServers`. The printed `servers` wrapper is for editor-managed `.vscode/mcp.json` files.

</details>

<details>
<summary><strong>Gemini CLI</strong></summary>

```sh
node dist/bin/fluidsim-mcp.js print-config --client gemini-cli --workspace ./demo-output --mode read-only
```

Add the server under `mcpServers` in [`~/.gemini/settings.json`](https://geminicli.com/docs/tools/mcp-server/).

</details>

<details>
<summary><strong>Antigravity</strong></summary>

```sh
node dist/bin/fluidsim-mcp.js print-config --client antigravity --workspace ./demo-output --mode read-only
```

Open [MCP Servers](https://antigravity.google/docs/mcp/) and use **Copy Config File Path** to locate `mcp_config.json`. Add the server under `mcpServers`.

</details>

**Check the connection** by asking your assistant to make a read-only tool call.

> Use `workspace_status` to find `clamp-press.ct`. Inspect it and explain which sensor starts the timer. Show me the wire crossings that need review.

To build or edit circuits, change `read-only` to `authoring` in the saved configuration and restart the client. Set `--workspace` to a dedicated circuit folder. Authoring also enables file moves and deletion. [Access modes and HTTP setup →](docs/TOOLS.md#access-and-transports)

## Inside FluidSIM

These screenshots show two station circuits in **FluidSIM Pneumatics 4.5** simulation mode. Select either image to inspect the full drawing.

| Distributing station | Testing station |
| :---: | :---: |
| [![Ejector cylinder, vacuum cup and swivel drive in FluidSIM Play mode](docs/assets/showcase-distributing-play.png)](docs/assets/showcase-distributing-play.png) | [![Lift, air cushion slide and ejector in FluidSIM Play mode](docs/assets/showcase-testing-play.png)](docs/assets/showcase-testing-play.png) |
| Eject, pick up and swivel a workpiece | Lift, slide and eject a workpiece |

The server reads and writes **`.ct`** and **`.fsim.json`** files directly. It can lay out connections from port names, check sensor and coil bindings, and test sequences without controlling the desktop. [Explore the 220-entry catalog →](docs/TOOLS.md#component-library)

**Simulation limits** · The headless solver models common pneumatic and electrical components. Some digital, GRAFCET and hardware blocks need the native application. Check the final drawing, valve dialogs and **F9 Play** in FluidSIM-P 4.5. [See verification details](docs/VERIFICATION_AND_SIMULATION.md).

## Try another circuit

**Compare supply pressures** · Read-only

> Simulate the demo for 6 seconds at 4 bar, then at 6 bar. Press S1 at 100 ms for 150 ms in each run. When do both cylinders return home? Leave the file unchanged.

In the headless model, both cylinders return home at **4.91 s** with 4 bar and **3.46 s** with 6 bar.

**Create a variant** · Authoring

> Build a new `slow-press.ct` with the demo’s two cylinders and a one-second dwell. Verify the sequence, check the layout and report any crossings. Keep the original file.

[All 20 tools](docs/TOOLS.md) · [Agent guide](SKILL.md) · [File format](docs/CT_FORMAT_4_5.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

If this saved you time in the lab, **star the repo** or [suggest a circuit](https://github.com/seanjethro/FluidSIM_Pneumatic_MCP/issues/new?template=feature_request.yml) you’d like to see next.

[MIT license](LICENSE) · Independent community project. Festo and FluidSIM are trademarks of their respective owners. This project has no affiliation with Festo and includes no FluidSIM installer.
