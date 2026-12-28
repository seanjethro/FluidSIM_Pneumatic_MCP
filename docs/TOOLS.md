# FluidSIM MCP tool reference

[Quick start](../README.md#run-the-demo) · [Client setup](../README.md#connect-your-client) · [Access modes](#access-and-transports) · [Library](#component-library) · [Simulation](VERIFICATION_AND_SIMULATION.md)

Start with `workspace_status`. Use the relative path it returns for the rest of the workflow. The server advertises 20 tools through `tools/list`. Use those schemas for the arguments your installed version accepts.

## Inspect a circuit

These tools work in either mode.

| Tool | Use it to |
| --- | --- |
| `workspace_status` | List circuit paths and health, check the workspace root and see the current access mode. |
| `fluidsim_doctor` | Test the catalog, workspace and file codecs. |
| `catalog_search` | Look up a component type, port names and parameter ranges. Try `{"query":"5/2"}`. |
| `circuit_inspect` | Find actuators, valves, input labels, validation results and layout findings. |
| `circuit_export_netlist` | Trace connections in `compact-text` or `json` format. |
| `circuit_get_label_map` | Follow sensor, relay and solenoid labels and find broken bindings. |
| `circuit_query_components` | Filter components and page through their parameters and neighbors. |
| `circuit_render_svg` | Preview a drawing. Set `includeSvg` to `false` to return diagnostics alone. |

## Build or change a circuit

All nine tools require `--mode authoring`, including previews that use `dryRun`. Pass labels and connections by port. The server handles placement and routing.

| Tool | Use it to |
| --- | --- |
| `circuit_generate_from_spec` | Generate a sequence using cylinders, motions, dwell times and a control method. |
| `circuit_build` | Define a custom topology with components, connections, named nets and port terminators. |
| `circuit_apply_patch` | Batch edits to devices, labels, wiring or sensors. Preview with `dryRun: true`. |
| `circuit_auto_layout` | Compare routing candidates. Set `dryRun: true` before deciding whether to save. |
| `project_create` | Create a folder with a manifest, README and optional starter circuit. |
| `circuit_create` | Start from `blank`, `pneumatic_basic` or `electro_pneumatic_24v`. |
| `circuit_clone` | Make a working copy, optionally changing the format or title. |
| `circuit_rename` | Move or rename a circuit inside the workspace. |
| `circuit_delete` | Delete a circuit with explicit `confirm: true`. |

### Example request

Pass these arguments to `circuit_generate_from_spec` in an authoring workspace. The [runnable example](../examples/clamp-press.mjs) uses the same sequence.

```json
{
  "path": "clamp-press.ct",
  "title": "Clamp and press",
  "actuators": [
    { "label": "A", "strokeMm": 100 },
    { "label": "B", "strokeMm": 80 }
  ],
  "sequence": ["A+", "B+", "WAIT:500ms", "B-", "A-"],
  "controlMethod": "electro-pneumatic-step-chain",
  "verifySequence": true
}
```

Read `sequenceVerification.passed` for the cycle and `layoutReview` for the drawing. A result of `review` means the drawing needs inspection. Check crossings and long routes on the SVG, then examine the saved file in FluidSIM. A result of `blocked` means you should resolve the listed problems before delivery. See the [drawing workflow](../SKILL.md#drawing-workflow-for-every-agent).

## Validate and simulate

These three tools work in either mode. They run headlessly against the saved file.

| Tool | Use it to |
| --- | --- |
| `circuit_validate` | Check topology, bindings and geometry. Review `findings` and `layoutReview`. |
| `circuit_simulate` | Apply inputs, vary pressure and inspect actuator events or sampled positions. |
| `circuit_verify_sequence` | Check expected motions, dwell times and optional repeat cycles against simulation. |

To replay the previous circuit, pass the following arguments to `circuit_verify_sequence`. If you ran `npm run demo` and connected to `demo-output`, replace the path with the one listed by `workspace_status`.

```json
{
  "path": "clamp-press.ct",
  "inputs": [{ "label": "S1", "action": "press", "atMs": 100, "durationMs": 150 }],
  "expectedSequence": ["A+", "B+", "WAIT:500ms", "B-", "A-"],
  "durationMs": 4000,
  "stepMs": 10
}
```

The timer constrains when B can retract. Expect four motions in `observedSequence` and a separate `passed` result for the whole sequence. See [simulation controls and limits](VERIFICATION_AND_SIMULATION.md) for sampling, snapshots and pressure overrides.

## Access and transports

The CLI’s `serve` command defaults to **read-only** over stdio. **`print-config` defaults to authoring** if you omit `--mode`. The [README commands](../README.md#connect-your-client) set it explicitly.

- **Read-only** permits inspection, validation and simulation. Point it at an existing directory.
- **Authoring** permits changes within the configured workspace, including file deletion. Use a dedicated directory and work on copies. Creating a circuit at an existing path requires an explicit overwrite. For patch and layout tools, preview with `dryRun: true` and request `backup: true` when saving edits.

For a local client that needs Streamable HTTP, run this after the demo and leave it running while connected.

```sh
node dist/bin/fluidsim-mcp.js serve --transport http --workspace ./demo-output --mode read-only
```

Connect the client to `http://127.0.0.1:3000/mcp`. Check `http://127.0.0.1:3000/health` in a browser. See the [security policy](../SECURITY.md) before changing the bind address or allowing writes.

### Troubleshooting

| Symptom | Next check |
| --- | --- |
| Client cannot start the server | Run `npm ci`, `npm run build` and `node dist/bin/fluidsim-mcp.js doctor` from the checkout. Regenerate the config if you moved the folder. |
| No circuits listed | Check `workspaceRoot` in `workspace_status`. The demo creates a new subdirectory each time. |
| `READ_ONLY_MODE` | Inspect the saved `--mode` argument. Restart the client after changing its configuration. |
| `PAYLOAD_BUDGET_EXCEEDED` | Request fewer samples, narrow the query or use `includeSvg: false`. The [example client](../examples/clamp-press.mjs) sets both the server and request budgets for its trace. |
| `SIMULATION_PARTIAL_NATIVE_COMPONENT` | Check the listed components in FluidSIM-P 4.5 with F9 Play. The server can preserve a symbol without simulating all its behavior. |

## Component library

The [registry](../src/registry/fluidsim45Registry.ts) maps 210 FluidSIM-P 4.5 symbol files to 213 catalog entries. Two port terminators and five built-in junction entries bring the total to **220**.

| Group | Symbol files | Entries | Examples |
| --- | ---: | ---: | --- |
| Pneumatic | 110 | 111 | Cylinders, directional valves, flow controls, vacuum components |
| Electrical | 50 | 52 | Coils, relays, timers, counters, switches, 24 V rails |
| Digital | 28 | 28 | Logic gates, flip-flops, counters, I/O macros |
| DDE | 6 | 6 | EasyPort and OPC blocks |
| GRAFCET | 6 | 6 | Steps, transitions, synchronization and actions |
| Miscellaneous | 10 | 10 | Frames, parts lists, text and diagrams |
| Inline and built-in | 0 | 7 | Silencer, blind plug and junctions |

![FluidSIM 4.5 examples of valves, digital logic, composite macros and other library components](assets/showcase-library-collage.png)

The solver covers common pneumatic and electrical devices and basic Boolean gates. Sequential digital logic, composite macros, hardware interfaces and other native blocks can require FluidSIM itself. See the [native component diagnostics](../src/simulator/digitalSolver.ts) and [file format notes](CT_FORMAT_4_5.md).
