#!/usr/bin/env node
/**
 * Full Festo FluidSIM-P 4.5 Component Library Generator.
 *
 * Reads ALL 210 official `sym/*.ct` files from a local FluidSIM-P 4.5 installation
 * and emits two zero-hand-approximation TypeScript modules:
 *   1. `src/registry/generatedLibrary.ts` — every missing single-object `sym/*.ct` component
 *      (exact class, sizeMm, gdiFlags, nativeRot, nativeFlipOffset, ordered gates, connClasses,
 *       solver props, verbatim `SYM 0..15` lists, optional `BEGINDSD` / `BEGINBIN` trailers,
 *       plus builtin `digital_junction` (DTriconnection) & `grafcet_junction` (GTriconnection))
 *   2. `src/registry/generatedMacros.ts`  — verbatim composite macro templates for
 *      `Digital/d_mod.ct` (LogoBox 8 I/O), `Digital/d_mod2.ct` (LogoBox2 16 I/O), and
 *      `pneu/vgroup/twohand.ct` (Two-hand safety control block)
 *
 * Usage:
 *   node --import tsx scripts/generate-full-library.ts --sym-dir "C:\Program Files (x86)\Didactic\fl_sim_p4.en\sym"
 */

import fs from 'node:fs';
import path from 'node:path';
import { decodeCtContainer, isFluidSimCtBuffer } from '../src/codec/ctBinaryCodec';
import { extractBinBlock, extractDsdBlock, getScalarProp, parseCtBodyAst } from '../src/codec/ctAst';
import { FS_UNIT_PER_MM, type SymPrimitive } from '../src/core/d4Transform';
import type { ComponentCategory, Domain, PortDomain, PortNormal, PortRole } from '../src/core/catalog';

const DEFAULT_SYM_DIR = 'C:\\Program Files (x86)\\Didactic\\fl_sim_p4.en\\sym';
const ROOT = process.cwd();

interface SymMetaSpec {
  catalogType: string;
  displayName: string;
  category: ComponentCategory;
  domain: Domain;
  description: string;
  keywords: string[];
  layoutLayer: number;
  isAnnotation?: boolean;
}

/**
 * Deterministic semantic IDs & English display names for EVERY remaining official `sym/*.ct`
 * file not already covered as an exact `symSource` by the original 54 curated entries.
 */
const SYM_META_MAP: Record<string, SymMetaSpec> = {
  // ---- Digital Technique (28 files: 25 single-object + 2 composite macros + 1 already? no, 27+1) ----
  'Digital/d_mod.ct': { catalogType: 'digital_logic_module_8io', displayName: 'Digital Logic Module (8 In / 8 Out)', category: 'digital_logic', domain: 'digital', description: 'LOGO!-style programmable digital logic module macro (8 inputs I0-I7, 8 outputs Q0-Q7).', keywords: ['logo', 'digital', 'module', '8io', 'logobox', 'plc'], layoutLayer: 20 },
  'Digital/d_mod2.ct': { catalogType: 'digital_logic_module_16io', displayName: 'Digital Logic Module (16 In / 16 Out)', category: 'digital_logic', domain: 'digital', description: 'Extended digital logic module macro (16 inputs I0-I15, 16 outputs Q0-Q15).', keywords: ['logo', 'digital', 'module', '16io', 'logobox2', 'plc'], layoutLayer: 20 },
  'Digital/digi001.ct': { catalogType: 'digital_source_high', displayName: 'Digital Constant High (1 / HI)', category: 'digital_logic', domain: 'digital', description: 'Digital logic constant 1 (HIGH) signal source.', keywords: ['digital', 'high', 'hi', 'true', '1', 'constant'], layoutLayer: 20 },
  'Digital/digi002.ct': { catalogType: 'digital_source_low', displayName: 'Digital Constant Low (0 / LO)', category: 'digital_logic', domain: 'digital', description: 'Digital logic constant 0 (LOW) signal source.', keywords: ['digital', 'low', 'lo', 'false', '0', 'constant'], layoutLayer: 20 },
  'Digital/digi003.ct': { catalogType: 'digital_and', displayName: 'AND Gate (3-Input)', category: 'digital_logic', domain: 'digital', description: 'Digital 3-input AND logic gate (AndD1).', keywords: ['digital', 'and', 'gate', 'logic'], layoutLayer: 21 },
  'Digital/digi004.ct': { catalogType: 'digital_not', displayName: 'NOT Gate (Inverter)', category: 'digital_logic', domain: 'digital', description: 'Digital NOT logic inverter gate (NotD1).', keywords: ['digital', 'not', 'inverter', 'gate', 'logic'], layoutLayer: 21 },
  'Digital/digi005.ct': { catalogType: 'digital_or', displayName: 'OR Gate (3-Input)', category: 'digital_logic', domain: 'digital', description: 'Digital 3-input OR logic gate (OrD1).', keywords: ['digital', 'or', 'gate', 'logic'], layoutLayer: 21 },
  'Digital/digi006.ct': { catalogType: 'digital_nand', displayName: 'NAND Gate (3-Input)', category: 'digital_logic', domain: 'digital', description: 'Digital 3-input NAND logic gate (NandD1).', keywords: ['digital', 'nand', 'gate', 'logic'], layoutLayer: 21 },
  'Digital/digi007.ct': { catalogType: 'digital_nor', displayName: 'NOR Gate (3-Input)', category: 'digital_logic', domain: 'digital', description: 'Digital 3-input NOR logic gate (NorD1).', keywords: ['digital', 'nor', 'gate', 'logic'], layoutLayer: 21 },
  'Digital/digi008.ct': { catalogType: 'digital_xor', displayName: 'XOR Gate (2-Input)', category: 'digital_logic', domain: 'digital', description: 'Digital 2-input exclusive-OR gate (XorD1).', keywords: ['digital', 'xor', 'exclusive', 'gate', 'logic'], layoutLayer: 21 },
  'Digital/digi009.ct': { catalogType: 'digital_and_edge', displayName: 'AND Gate with Edge Evaluation', category: 'digital_logic', domain: 'digital', description: 'Digital AND gate with rising-edge trigger (AndRampD1).', keywords: ['digital', 'and', 'edge', 'ramp', 'gate'], layoutLayer: 21 },
  'Digital/digi010.ct': { catalogType: 'digital_on_delay', displayName: 'Digital On-Delay Timer', category: 'digital_logic', domain: 'digital', description: 'Digital switch-on delay timer block (SwitchOnDelayD1).', keywords: ['digital', 'timer', 'on-delay', 'ton'], layoutLayer: 22 },
  'Digital/digi011.ct': { catalogType: 'digital_off_delay', displayName: 'Digital Off-Delay Timer', category: 'digital_logic', domain: 'digital', description: 'Digital switch-off delay timer block (SwitchOffDelayD1).', keywords: ['digital', 'timer', 'off-delay', 'toff'], layoutLayer: 22 },
  'Digital/digi012.ct': { catalogType: 'digital_on_off_delay', displayName: 'Digital On-/Off-Delay Timer', category: 'digital_logic', domain: 'digital', description: 'Digital combined on- and off-delay timer (SwitchOnAndOffDelayD1).', keywords: ['digital', 'timer', 'on-off-delay'], layoutLayer: 22 },
  'Digital/digi014.ct': { catalogType: 'digital_nand_edge', displayName: 'NAND Gate with Edge Evaluation', category: 'digital_logic', domain: 'digital', description: 'Digital NAND gate with falling-edge trigger (NandRampD1).', keywords: ['digital', 'nand', 'edge', 'ramp', 'gate'], layoutLayer: 21 },
  'Digital/digi015.ct': { catalogType: 'digital_pulse_generator', displayName: 'Symmetric Pulse Generator', category: 'digital_logic', domain: 'digital', description: 'Digital symmetric pulse/clock generator (ImpulseGeneratorD1).', keywords: ['digital', 'pulse', 'clock', 'generator'], layoutLayer: 22 },
  'Digital/digi016.ct': { catalogType: 'digital_retentive_on_delay', displayName: 'Retentive On-Delay Timer', category: 'digital_logic', domain: 'digital', description: 'Digital retentive switch-on delay timer with reset (SwitchSaveOnDelayD1).', keywords: ['digital', 'timer', 'retentive', 'on-delay'], layoutLayer: 22 },
  'Digital/digi018.ct': { catalogType: 'digital_pulse_relay', displayName: 'Pulse Relay (Toggle Flip-Flop)', category: 'digital_logic', domain: 'digital', description: 'Digital pulse / impulse toggle relay (ImpulseRelayD1).', keywords: ['digital', 'pulse', 'relay', 'toggle', 'flip-flop'], layoutLayer: 22 },
  'Digital/digi019.ct': { catalogType: 'digital_wiping_relay', displayName: 'Wiping Relay (Pulse Output)', category: 'digital_logic', domain: 'digital', description: 'Digital wiping relay monostable pulse output (WipingRelayD1).', keywords: ['digital', 'wiping', 'relay', 'monostable'], layoutLayer: 22 },
  'Digital/digi020.ct': { catalogType: 'digital_edge_wiping_relay', displayName: 'Edge-Triggered Wiping Relay', category: 'digital_logic', domain: 'digital', description: 'Digital edge-triggered wiping relay (EdgeWipingRelayD1).', keywords: ['digital', 'edge', 'wiping', 'relay'], layoutLayer: 22 },
  'Digital/digi021.ct': { catalogType: 'digital_up_down_counter', displayName: 'Up/Down Counter (Digital)', category: 'digital_logic', domain: 'digital', description: 'Digital forward/backward counter (ForAndBackCounterD1).', keywords: ['digital', 'counter', 'up', 'down'], layoutLayer: 22 },
  'Digital/digi022.ct': { catalogType: 'digital_async_pulse_generator', displayName: 'Asynchronous Pulse Generator', category: 'digital_logic', domain: 'digital', description: 'Digital asynchronous pulse generator (AsynchronousImpulseGeneratorD1).', keywords: ['digital', 'async', 'pulse', 'generator'], layoutLayer: 22 },
  'Digital/digi023.ct': { catalogType: 'digital_frequency_trigger', displayName: 'Threshold / Frequency Trigger', category: 'digital_logic', domain: 'digital', description: 'Digital frequency threshold switch (FrequencySwitchD1).', keywords: ['digital', 'frequency', 'trigger', 'threshold'], layoutLayer: 22 },
  'Digital/digi025.ct': { catalogType: 'digital_latching_relay', displayName: 'Latching Relay (RS Flip-Flop)', category: 'digital_logic', domain: 'digital', description: 'Digital self-maintaining RS flip-flop relay (SelfMaintainingRelayD1).', keywords: ['digital', 'rs', 'latch', 'flip-flop', 'relay'], layoutLayer: 22 },
  'Digital/digi24.ct': { catalogType: 'digital_time_switch', displayName: 'Digital Time Switch (Weekly Clock)', category: 'digital_logic', domain: 'digital', description: 'Digital time switch / scheduler block (TimeSwitchD).', keywords: ['digital', 'time', 'switch', 'clock', 'schedule'], layoutLayer: 22 },
  'Digital/digi25.ct': { catalogType: 'digital_buffer', displayName: 'Digital Buffer (Flag / Output Stage)', category: 'digital_logic', domain: 'digital', description: 'Digital signal buffer / non-inverting amplifier (BufferD).', keywords: ['digital', 'buffer', 'flag', 'repeater'], layoutLayer: 21 },
  'Digital/digi0013.ct': { catalogType: 'digital_output_qd', displayName: 'Digital Output Relay (Q)', category: 'digital_logic', domain: 'digital', description: 'Digital-to-electrical output switching block (OutputQD1).', keywords: ['digital', 'output', 'qd', 'interface'], layoutLayer: 23 },
  'Digital/switch_d.ct': { catalogType: 'digital_input_switch', displayName: 'Digital Input Interface (I)', category: 'digital_logic', domain: 'digital', description: 'Electrical-to-digital input converter block (SwitchD).', keywords: ['digital', 'input', 'switch', 'interface'], layoutLayer: 20 },

  // ---- EasyPort / OPC / DDE (6 files) ----
  'dde/fs_in.ct': { catalogType: 'dde_port_in', displayName: 'FluidSIM In (Digital 8-Bit)', category: 'easyport_dde', domain: 'electrical', description: 'EasyPort/OPC/DDE 8-bit digital input port (DDEInput).', keywords: ['dde', 'opc', 'easyport', 'in', 'input', 'digital'], layoutLayer: 24 },
  'dde/fs_out.ct': { catalogType: 'dde_port_out', displayName: 'FluidSIM Out (Digital 8-Bit)', category: 'easyport_dde', domain: 'electrical', description: 'EasyPort/OPC/DDE 8-bit digital output port (DDEOutput).', keywords: ['dde', 'opc', 'easyport', 'out', 'output', 'digital'], layoutLayer: 24 },
  'dde/fs_in_a.ct': { catalogType: 'dde_analog_in', displayName: 'FluidSIM Analog In', category: 'easyport_dde', domain: 'electrical', description: 'EasyPort/OPC/DDE analog input port (AnaInput).', keywords: ['dde', 'opc', 'easyport', 'analog', 'input'], layoutLayer: 24 },
  'dde/fs_out_a.ct': { catalogType: 'dde_analog_out', displayName: 'FluidSIM Analog Out', category: 'easyport_dde', domain: 'electrical', description: 'EasyPort/OPC/DDE analog output port (AnaOutput).', keywords: ['dde', 'opc', 'easyport', 'analog', 'output'], layoutLayer: 24 },
  'dde/multi_io.ct': { catalogType: 'dde_multi_io', displayName: 'Multipole Connection Port (Multi I/O)', category: 'easyport_dde', domain: 'electrical', description: 'Multipole I/O bus link pin (Multi_IO).', keywords: ['dde', 'multipole', 'io', 'bus'], layoutLayer: 24 },
  'dde/multip.ct': { catalogType: 'dde_multipole_connector', displayName: 'Multipole Connector (Bus)', category: 'easyport_dde', domain: 'misc', description: 'Multipole pneumatic/electrical terminal connector strip (MultiPin).', keywords: ['dde', 'multipole', 'connector', 'bus'], layoutLayer: 24, isAnnotation: true },

  // ---- GRAFCET (6 files) ----
  'grafcet/step.ct': { catalogType: 'grafcet_step', displayName: 'GRAFCET Step', category: 'grafcet', domain: 'grafcet', description: 'IEC 60848 GRAFCET step box (GRAPHRECT graph_type=1).', keywords: ['grafcet', 'step', 'iec60848'], layoutLayer: 30 },
  'grafcet/trans.ct': { catalogType: 'grafcet_transition', displayName: 'GRAFCET Transition', category: 'grafcet', domain: 'grafcet', description: 'IEC 60848 GRAFCET transition bar (GRAPHRECT graph_type=3).', keywords: ['grafcet', 'transition', 'iec60848'], layoutLayer: 31 },
  'grafcet/action.ct': { catalogType: 'grafcet_action', displayName: 'GRAFCET Action', category: 'grafcet', domain: 'grafcet', description: 'IEC 60848 GRAFCET action rectangle (GRAPHRECT graph_type=2).', keywords: ['grafcet', 'action', 'iec60848'], layoutLayer: 30 },
  'grafcet/sync.ct': { catalogType: 'grafcet_sync_bar', displayName: 'GRAFCET Synchronization Bar', category: 'grafcet', domain: 'grafcet', description: 'IEC 60848 GRAFCET parallel divergence/convergence bar (GRAPHRECT graph_type=4).', keywords: ['grafcet', 'sync', 'synchronization', 'parallel'], layoutLayer: 31, isAnnotation: true },
  'grafcet/sub.ct': { catalogType: 'grafcet_partial_frame', displayName: 'GRAFCET Partial / Enclosing Step Frame', category: 'grafcet', domain: 'grafcet', description: 'IEC 60848 GRAFCET partial/sub-chart frame (GRAPHRECT).', keywords: ['grafcet', 'sub', 'partial', 'frame'], layoutLayer: 32, isAnnotation: true },
  'grafcet/grfctio.ct': { catalogType: 'grafcet_io', displayName: 'GRAFCET I/O Allocation Block', category: 'grafcet', domain: 'electrical', description: 'GRAFCET electrical I/O interface block (GRAPHIO, 16 pins).', keywords: ['grafcet', 'io', 'interface', 'graphio'], layoutLayer: 32 },

  // ---- Miscellaneous (10 files) ----
  'misc/Diag.ct': { catalogType: 'misc_functional_diagram', displayName: 'Functional Diagram (DXF)', category: 'misc_annotation', domain: 'misc', description: 'Editable displacement-step functional diagram (DXF + DSD).', keywords: ['misc', 'diagram', 'functional', 'dxf', 'chart'], layoutLayer: 40, isAnnotation: true },
  'misc/bitmap.ct': { catalogType: 'misc_bitmap', displayName: 'Bitmap Graphic', category: 'misc_annotation', domain: 'misc', description: 'Embedded raster bitmap object (BITMAP + GIF BIN trailer).', keywords: ['misc', 'bitmap', 'image', 'picture'], layoutLayer: 40, isAnnotation: true },
  'misc/mi3.ct': { catalogType: 'misc_text_component', displayName: 'Text Component', category: 'misc_annotation', domain: 'misc', description: 'Freeform FluidSIM text annotation block (text).', keywords: ['misc', 'text', 'annotation', 'label'], layoutLayer: 40, isAnnotation: true },
  'misc/mi4.ct': { catalogType: 'misc_state_diagram', displayName: 'State Diagram', category: 'misc_annotation', domain: 'misc', description: 'Live simulation state diagram plotter (DIAGRAM).', keywords: ['misc', 'state', 'diagram', 'plot', 'scope'], layoutLayer: 40, isAnnotation: true },
  'misc/partlist.ct': { catalogType: 'misc_parts_list', displayName: 'Parts List Table', category: 'misc_annotation', domain: 'misc', description: 'Auto-generated bill-of-materials parts list table (PART_LIST).', keywords: ['misc', 'parts', 'list', 'bom', 'table'], layoutLayer: 40, isAnnotation: true },
  'misc/termdg.ct': { catalogType: 'misc_terminal_diagram', displayName: 'Terminal Diagram', category: 'misc_annotation', domain: 'misc', description: 'Electrical terminal connection diagram block (TERM_DIAG).', keywords: ['misc', 'terminal', 'diagram', 'wiring'], layoutLayer: 40, isAnnotation: true },
  'misc/sym000.ct': { catalogType: 'misc_circle', displayName: 'Circle', category: 'misc_annotation', domain: 'misc', description: 'Decorative CAD circle graphic (CAD_ELLIPSE).', keywords: ['misc', 'circle', 'ellipse', 'shape', 'cad'], layoutLayer: 40, isAnnotation: true },
  'misc/sym001.ct': { catalogType: 'misc_ellipse', displayName: 'Ellipse', category: 'misc_annotation', domain: 'misc', description: 'Decorative CAD ellipse graphic (CAD_ELLIPSE).', keywords: ['misc', 'ellipse', 'oval', 'shape', 'cad'], layoutLayer: 40, isAnnotation: true },
  'misc/sym002.ct': { catalogType: 'misc_rectangle', displayName: 'Rectangle', category: 'misc_annotation', domain: 'misc', description: 'Decorative CAD rectangle frame (CAD_RECT).', keywords: ['misc', 'rectangle', 'box', 'frame', 'cad'], layoutLayer: 40, isAnnotation: true },
  'misc/sym003.ct': { catalogType: 'misc_square', displayName: 'Square', category: 'misc_annotation', domain: 'misc', description: 'Decorative CAD square graphic (CAD_RECT).', keywords: ['misc', 'square', 'box', 'shape', 'cad'], layoutLayer: 40, isAnnotation: true },

  // ---- Electrical Controls / Actuators / Ladder / Relay / Sensor / Supply / Switch ----
  'electr/actuator/lsol.ct': { catalogType: 'electric_linear_solenoid', displayName: 'DC Linear Solenoid Actuator', category: 'electrical_actuator', domain: 'electrical', description: 'Electromagnetic DC linear solenoid actuator (Hubmagnet).', keywords: ['solenoid', 'linear', 'hubmagnet', 'dc', 'actuator'], layoutLayer: 13 },
  'electr/actuator/mot.ct': { catalogType: 'electric_motor', displayName: 'DC Electric Motor', category: 'electrical_actuator', domain: 'electrical', description: 'DC electric motor (EMotor, 3 DXF animation states).', keywords: ['motor', 'electric', 'dc', 'emotor'], layoutLayer: 13 },
  'electr/control/compare.ct': { catalogType: 'electric_comparator', displayName: 'Analog Comparator', category: 'electrical_control', domain: 'electrical', description: 'Electrical analog comparator block (Comparator).', keywords: ['comparator', 'control', 'analog', 'compare'], layoutLayer: 12 },
  'electr/control/control.ct': { catalogType: 'electric_loop_controller', displayName: 'Continuous Loop Controller (P/I)', category: 'electrical_control', domain: 'electrical', description: 'Continuous feedback controller block (LoopController).', keywords: ['controller', 'loop', 'control', 'analog', 'feedback'], layoutLayer: 12 },
  'electr/control/contrpid.ct': { catalogType: 'electric_pid_controller', displayName: 'PID Controller', category: 'electrical_control', domain: 'electrical', description: 'PID closed-loop controller block (LoopControllerPID).', keywords: ['pid', 'controller', 'closed-loop', 'control'], layoutLayer: 12 },
  'electr/ladder/l1.ct': { catalogType: 'ladder_relay_contact_no', displayName: 'Ladder Make Contact (Relay NO)', category: 'electrical_relay', domain: 'electrical', description: 'Ladder-diagram NO relay contact (LRelaisSchliesser, 16 DXF states).', keywords: ['ladder', 'no', 'make', 'relay', 'contact'], layoutLayer: 12 },
  'electr/ladder/l2.ct': { catalogType: 'ladder_relay_contact_nc', displayName: 'Ladder Break Contact (Relay NC)', category: 'electrical_relay', domain: 'electrical', description: 'Ladder-diagram NC relay contact (LRelaisOeffner, 16 DXF states).', keywords: ['ladder', 'nc', 'break', 'relay', 'contact'], layoutLayer: 12 },
  'electr/ladder/l4.ct': { catalogType: 'ladder_switch_no', displayName: 'Ladder Make Switch (NO)', category: 'electrical_switch', domain: 'electrical', description: 'Ladder-diagram NO pushbutton/switch (LSchliesser).', keywords: ['ladder', 'switch', 'no', 'pushbutton'], layoutLayer: 11 },
  'electr/ladder/l5.ct': { catalogType: 'ladder_switch_nc', displayName: 'Ladder Break Switch (NC)', category: 'electrical_switch', domain: 'electrical', description: 'Ladder-diagram NC pushbutton/switch (LOeffner).', keywords: ['ladder', 'switch', 'nc', 'pushbutton'], layoutLayer: 11 },
  'electr/ladder/l7.ct': { catalogType: 'ladder_solenoid_coil', displayName: 'Ladder Valve Solenoid Coil', category: 'electrical_actuator', domain: 'electrical', description: 'Ladder-diagram valve solenoid coil (LSpule).', keywords: ['ladder', 'solenoid', 'coil', 'valve'], layoutLayer: 13 },
  'electr/ladder/l8.ct': { catalogType: 'ladder_lamp', displayName: 'Ladder Indicator Lamp', category: 'electrical_actuator', domain: 'electrical', description: 'Ladder-diagram horizontal indicator lamp (lampe, rot=90).', keywords: ['ladder', 'lamp', 'light', 'indicator'], layoutLayer: 13 },
  'electr/ladder/l9.ct': { catalogType: 'ladder_relay_coil', displayName: 'Ladder Relay Coil', category: 'electrical_relay', domain: 'electrical', description: 'Ladder-diagram relay coil (LRelaismagnet).', keywords: ['ladder', 'relay', 'coil'], layoutLayer: 13 },
  'electr/ladder/l11.ct': { catalogType: 'ladder_relay_on_delay', displayName: 'Ladder On-Delay Relay Coil', category: 'electrical_relay', domain: 'electrical', description: 'Ladder-diagram on-delay timer relay coil (LRelaismagnet_anzver).', keywords: ['ladder', 'timer', 'on-delay', 'relay'], layoutLayer: 13 },
  'electr/ladder/l12.ct': { catalogType: 'ladder_rail_24v', displayName: 'Ladder +24V Power Rail', category: 'electrical_power', domain: 'electrical', description: 'Ladder-diagram +24V supply rail terminal (LPol+).', keywords: ['ladder', '24v', 'power', 'rail', 'plus'], layoutLayer: 10 },
  'electr/ladder/l13.ct': { catalogType: 'ladder_rail_0v', displayName: 'Ladder 0V Power Rail', category: 'electrical_power', domain: 'electrical', description: 'Ladder-diagram 0V return rail terminal (LPol0).', keywords: ['ladder', '0v', 'power', 'rail', 'ground'], layoutLayer: 14 },
  'electr/relay/cur_lim.ct': { catalogType: 'starting_current_limiter', displayName: 'Starting Current Limiter', category: 'electrical_control', domain: 'electrical', description: 'Inrush/starting current limiter module (StartingCurrentLimiter).', keywords: ['current', 'limiter', 'inrush', 'relay'], layoutLayer: 12 },
  'electr/relay/pvalsol.ct': { catalogType: 'proportional_solenoid_relay', displayName: 'Proportional Valve Solenoid (Relay Library)', category: 'electrical_actuator', domain: 'electrical', description: 'Proportional valve solenoid coil from electrical relay library (VSolProp).', keywords: ['proportional', 'solenoid', 'valve', 'vsolprop'], layoutLayer: 13 },
  'electr/relay/re3.ct': { catalogType: 'relay_coil_counter_alt', displayName: 'Latching / Counter Relay Coil (E_K007)', category: 'electrical_relay', domain: 'electrical', description: 'Special relay coil E_K007 (latching/slow-release style).', keywords: ['relay', 'coil', 'k007'], layoutLayer: 13 },
  'electr/sensor/amtr.ct': { catalogType: 'ammeter', displayName: 'Ammeter', category: 'measuring', domain: 'electrical', description: 'Electrical current measuring ammeter (AMeter).', keywords: ['ammeter', 'current', 'meter', 'sensor', 'measure'], layoutLayer: 12 },
  'electr/sensor/vmtr.ct': { catalogType: 'voltmeter', displayName: 'Voltmeter', category: 'measuring', domain: 'electrical', description: 'Electrical voltage measuring voltmeter (VMeter).', keywords: ['voltmeter', 'voltage', 'meter', 'sensor', 'measure'], layoutLayer: 12 },
  'electr/sensor/dispenc.ct': { catalogType: 'displacement_encoder_prop', displayName: 'Displacement Encoder (Proportional)', category: 'measuring', domain: 'electrical', description: 'Linear displacement encoder with analog output (DispEncProp).', keywords: ['displacement', 'encoder', 'linear', 'analog', 'sensor'], layoutLayer: 12 },
  'electr/sensor/easensp.ct': { catalogType: 'analog_pressure_sensor_elec', displayName: 'Electrical Analog Pressure Sensor', category: 'measuring', domain: 'electrical', description: 'Electrical analog pressure sensor interface (ESenseProp).', keywords: ['pressure', 'sensor', 'analog', 'proportional'], layoutLayer: 12 },
  'electr/sensor/easensq.ct': { catalogType: 'analog_flow_sensor_elec', displayName: 'Electrical Analog Flow Sensor', category: 'measuring', domain: 'electrical', description: 'Electrical analog flow sensor interface (ESensePropQ).', keywords: ['flow', 'sensor', 'analog', 'proportional'], layoutLayer: 12 },
  'electr/sensor/eprsw.ct': { catalogType: 'pressure_switch_electric', displayName: 'Electronic Pressure Switch', category: 'electrical_switch', domain: 'electrical', description: '3-wire electronic pressure switch (PressureSwitchE).', keywords: ['pressure', 'switch', 'electronic', 'sensor'], layoutLayer: 11 },
  'electr/sensor/pe1.ct': { catalogType: 'pressure_converter_pe', displayName: 'P/E Converter (Binary Pressure Switch)', category: 'electrical_switch', domain: 'electrical', description: 'Pneumatic-to-electric binary converter switch (ELW).', keywords: ['pe', 'converter', 'pressure', 'switch', 'elw'], layoutLayer: 11 },
  'electr/sensor/si2.ct': { catalogType: 'indicator_horn', displayName: 'Horn / Audible Buzzer', category: 'electrical_actuator', domain: 'electrical', description: '24V DC audible warning horn / buzzer (hupe).', keywords: ['horn', 'buzzer', 'alarm', 'sound', 'hupe'], layoutLayer: 13 },
  'electr/supply/generat.ct': { catalogType: 'function_generator', displayName: 'Function Generator', category: 'electrical_power', domain: 'electrical', description: 'Analog signal / function generator (Generator, 5 DXF waveforms).', keywords: ['generator', 'function', 'waveform', 'analog', 'supply'], layoutLayer: 10 },
  'electr/supply/spc.ct': { catalogType: 'setpoint_card', displayName: 'Setpoint Value Card', category: 'electrical_control', domain: 'electrical', description: 'Multi-channel proportional setpoint card (SetpointCard).', keywords: ['setpoint', 'card', 'proportional', 'analog'], layoutLayer: 10 },
  'electr/switch/General/gs3.ct': { catalogType: 'switch_changeover_general', displayName: 'Changeover Switch (General)', category: 'electrical_switch', domain: 'electrical', description: 'General SPDT changeover switch (E_S003).', keywords: ['switch', 'changeover', 'spdt', 'general'], layoutLayer: 11 },
  'electr/switch/Manually/ms1.ct': { catalogType: 'switch_detent_no', displayName: 'Detent Switch (Make NO)', category: 'electrical_switch', domain: 'electrical', description: 'Manually latched NO detent switch (E_S031).', keywords: ['switch', 'detent', 'no', 'latching', 'manual'], layoutLayer: 11 },
  'electr/switch/Manually/ms2.ct': { catalogType: 'switch_detent_nc', displayName: 'Detent Switch (Break NC)', category: 'electrical_switch', domain: 'electrical', description: 'Manually latched NC detent switch (E_S032).', keywords: ['switch', 'detent', 'nc', 'latching', 'manual'], layoutLayer: 11 },
  'electr/switch/Manually/ms3.ct': { catalogType: 'switch_detent_changeover', displayName: 'Detent Switch (Changeover)', category: 'electrical_switch', domain: 'electrical', description: 'Manually latched SPDT changeover detent switch (E_S033).', keywords: ['switch', 'detent', 'changeover', 'spdt'], layoutLayer: 11 },
  'electr/switch/Manually/ms6.ct': { catalogType: 'pushbutton_changeover', displayName: 'Pushbutton (Changeover)', category: 'electrical_switch', domain: 'electrical', description: 'Momentary SPDT changeover pushbutton (E_S013).', keywords: ['pushbutton', 'changeover', 'spdt', 'manual'], layoutLayer: 11 },
  'electr/switch/Proximit/px1.ct': { catalogType: 'proximity_switch_inductive', displayName: 'Inductive Proximity Switch', category: 'electrical_switch', domain: 'electrical', description: '3-wire inductive proximity sensor (E_B002).', keywords: ['proximity', 'inductive', 'sensor', 'switch'], layoutLayer: 11 },
  'electr/switch/Proximit/px2.ct': { catalogType: 'proximity_switch_capacitive', displayName: 'Capacitive Proximity Switch', category: 'electrical_switch', domain: 'electrical', description: '3-wire capacitive proximity sensor (E_B003).', keywords: ['proximity', 'capacitive', 'sensor', 'switch'], layoutLayer: 11 },
  'electr/switch/Proximit/px3.ct': { catalogType: 'proximity_switch_optical', displayName: 'Optical Proximity Switch', category: 'electrical_switch', domain: 'electrical', description: '3-wire optical/photoelectric proximity sensor (E_B008).', keywords: ['proximity', 'optical', 'photoelectric', 'sensor'], layoutLayer: 11 },

  // ---- Pneumatic Actuators & Sensors ----
  'pneu/actuator/a002.ct': { catalogType: 'cylinder_rodless_std', displayName: 'Rodless Linear Cylinder (Standard)', category: 'actuator', domain: 'pneumatic', description: 'Double-acting rodless magnetic-band cylinder (CylDGPPAB, a002.ct).', keywords: ['cylinder', 'rodless', 'actuator', 'pneumatic'], layoutLayer: 0 },
  'pneu/actuator/a003.ct': { catalogType: 'cylinder_single_acting_pull', displayName: 'Single-Acting Cylinder (Spring-Return Rear)', category: 'actuator', domain: 'pneumatic', description: 'Single-acting cylinder with return spring (CylDGPPAB, a003.ct).', keywords: ['cylinder', 'single-acting', 'spring', 'pull'], layoutLayer: 0 },
  'pneu/actuator/a004.ct': { catalogType: 'cylinder_single_acting_push', displayName: 'Single-Acting Cylinder (Spring in Cap)', category: 'actuator', domain: 'pneumatic', description: 'Single-acting cylinder, spring in cap end (CylDGPPAB, a004.ct).', keywords: ['cylinder', 'single-acting', 'spring', 'cap'], layoutLayer: 0 },
  'pneu/actuator/a005.ct': { catalogType: 'cylinder_dual_rod', displayName: 'Double-Acting Cylinder (Through-Rod)', category: 'actuator', domain: 'pneumatic', description: 'Double-acting cylinder with dual through piston rods (CylDGPPAB, a005.ct).', keywords: ['cylinder', 'dual-rod', 'through-rod', 'double-acting'], layoutLayer: 0 },
  'pneu/actuator/a8.ct': { catalogType: 'cylinder_multi_position', displayName: 'Multi-Position Cylinder (3-Port)', category: 'actuator', domain: 'pneumatic', description: 'Double-acting multi-position tandem cylinder (CylADVUP).', keywords: ['cylinder', 'multi-position', 'tandem', '3-port'], layoutLayer: 0 },
  'pneu/actuator/fuact/a2.ct': { catalogType: 'cylinder_double_acting_std', displayName: 'Double-Acting Cylinder (ISO Standard)', category: 'actuator', domain: 'pneumatic', description: 'Double-acting cylinder without cushioning (CylDGPPAB, fuact/a2.ct).', keywords: ['cylinder', 'double-acting', 'iso', 'actuator'], layoutLayer: 0 },
  'pneu/actuator/fuact/a9.ct': { catalogType: 'linear_drive_rodless_band', displayName: 'Rodless Linear Drive (Band)', category: 'actuator', domain: 'pneumatic', description: 'Pneumatic linear drive with positive mechanical coupling (CylDGPPAB, a9.ct).', keywords: ['linear', 'drive', 'rodless', 'band', 'actuator'], layoutLayer: 0 },
  'pneu/actuator/fuact/a10.ct': { catalogType: 'linear_drive_positive', displayName: 'Linear Drive (Positive Coupling)', category: 'actuator', domain: 'pneumatic', description: 'Pneumatic rodless linear drive with guide (CylDGPPPVAB).', keywords: ['linear', 'drive', 'positive', 'guide', 'actuator'], layoutLayer: 0 },
  'pneu/actuator/fuact/a11.ct': { catalogType: 'cylinder_twin_rod_yoke', displayName: 'Twin-Rod Cylinder with Yoke', category: 'actuator', domain: 'pneumatic', description: 'Double-acting twin-rod cylinder with single yoke (CylDPZPA).', keywords: ['cylinder', 'twin-rod', 'yoke', 'dpzpa'], layoutLayer: 0 },
  'pneu/actuator/fuact/a12.ct': { catalogType: 'cylinder_twin_through_rod_yoke', displayName: 'Twin Through-Rod Cylinder with Double Yoke', category: 'actuator', domain: 'pneumatic', description: 'Double-acting twin through-rod cylinder with double yoke (CylDPZJPA).', keywords: ['cylinder', 'twin-rod', 'double-yoke', 'dpzjpa'], layoutLayer: 0 },
  'pneu/actuator/fuact/a13.ct': { catalogType: 'cylinder_through_rod_alt', displayName: 'Through-Rod Cylinder (PAL2D)', category: 'actuator', domain: 'pneumatic', description: 'Double-acting through-rod cylinder (CylPAL2D).', keywords: ['cylinder', 'through-rod', 'pal2d'], layoutLayer: 0 },
  'pneu/actuator/fuact/a14.ct': { catalogType: 'cylinder_single_acting_cap_spring', displayName: 'Single-Acting Cylinder (Spring Extended)', category: 'actuator', domain: 'pneumatic', description: 'Single-acting cylinder with return spring in cap chamber (Zylinder_einfach2).', keywords: ['cylinder', 'single-acting', 'spring', 'extended'], layoutLayer: 0 },
  'pneu/actuator/mi2.ct': { catalogType: 'distance_rule_symbol', displayName: 'Distance Rule', category: 'misc_annotation', domain: 'pneumatic', description: 'Standalone actuator distance rule strip (R_SCHALT).', keywords: ['distance', 'rule', 'marker', 'stroke', 'rschalt'], layoutLayer: 0, isAnnotation: true },
  'pneu/sensor/mea.ct': { catalogType: 'pressure_indicator_block', displayName: 'Pressure Indicator (Visual)', category: 'measuring', domain: 'pneumatic', description: 'Binary visual pressure indicator (152841).', keywords: ['pressure', 'indicator', 'visual', 'sensor'], layoutLayer: 1 },
  'pneu/sensor/mea1b.ct': { catalogType: 'differential_pressure_gauge', displayName: 'Differential Pressure Gauge', category: 'measuring', domain: 'pneumatic', description: '2-port differential pressure gauge (DiffManometer_p).', keywords: ['pressure', 'gauge', 'differential', 'manometer'], layoutLayer: 1 },
  'pneu/sensor/mea3.ct': { catalogType: 'flow_meter', displayName: 'Flow Meter', category: 'measuring', domain: 'pneumatic', description: 'Inline volumetric flow rate meter (FlowmeterP, mea3.ct).', keywords: ['flow', 'meter', 'sensor', 'measure'], layoutLayer: 1 },
  'pneu/sensor/mea3b.ct': { catalogType: 'flow_meter_alt', displayName: 'Flow Meter (Analog Indicator)', category: 'measuring', domain: 'pneumatic', description: 'Inline flow rate meter variant (FlowmeterP, mea3b.ct).', keywords: ['flow', 'meter', 'analog', 'measure'], layoutLayer: 1 },
  'pneu/sensor/pasens.ct': { catalogType: 'pressure_sensor_analog_pneu', displayName: 'Pneumatic Pressure Sensor (Analog)', category: 'measuring', domain: 'pneumatic', description: 'Analog pneumatic pressure transducer (PressSenseProp).', keywords: ['pressure', 'sensor', 'analog', 'pneumatic'], layoutLayer: 1 },
  'pneu/sensor/pmea5.ct': { catalogType: 'flow_sensor_analog_pneu', displayName: 'Pneumatic Flow Sensor (Analog)', category: 'measuring', domain: 'pneumatic', description: 'Analog pneumatic flow rate transducer (FlowSenseProp).', keywords: ['flow', 'sensor', 'analog', 'pneumatic'], layoutLayer: 1 },
  'pneu/sensor/sf6.ct': { catalogType: 'pneumatic_pressure_counter', displayName: 'Pneumatic Pulse Counter', category: 'measuring', domain: 'pneumatic', description: 'Pneumatic preset pulse counter (PSG2).', keywords: ['counter', 'pneumatic', 'pulse', 'psg2'], layoutLayer: 2 },

  // ---- Pneumatic Supply ----
  'pneu/supply/pacc1.ct': { catalogType: 'air_reservoir_single_port', displayName: 'Air Receiver / Reservoir (1-Port)', category: 'air_supply', domain: 'pneumatic', description: 'Single-port pneumatic accumulator tank (AccPneu1).', keywords: ['reservoir', 'accumulator', 'tank', 'air'], layoutLayer: 4 },
  'pneu/supply/psup1.ct': { catalogType: 'air_dryer_adsorption', displayName: 'Adsorption Air Dryer', category: 'air_supply', domain: 'pneumatic', description: 'Pneumatic air dryer unit (AdDryerP).', keywords: ['dryer', 'adsorption', 'air', 'supply'], layoutLayer: 4 },
  'pneu/supply/psup2.ct': { catalogType: 'air_filter_separator', displayName: 'Filter with Water Separator', category: 'air_supply', domain: 'pneumatic', description: 'Air filter with manual condensate drain (Filter2P).', keywords: ['filter', 'separator', 'water', 'condensate'], layoutLayer: 4 },
  'pneu/supply/psup3.ct': { catalogType: 'air_lubricator', displayName: 'Lubricator', category: 'air_supply', domain: 'pneumatic', description: 'Pneumatic oil-mist lubricator (LubricatorP).', keywords: ['lubricator', 'oil', 'frl', 'supply'], layoutLayer: 4 },
  'pneu/supply/psup4.ct': { catalogType: 'water_separator_manual', displayName: 'Water Separator (Manual Drain)', category: 'air_supply', domain: 'pneumatic', description: 'Condensate separator with manual drain (DrainP).', keywords: ['water', 'separator', 'drain', 'manual'], layoutLayer: 4 },
  'pneu/supply/psup5.ct': { catalogType: 'air_filter_auto_drain', displayName: 'Filter with Automatic Drain', category: 'air_supply', domain: 'pneumatic', description: 'Air filter with automatic condensate drain (Filter3P).', keywords: ['filter', 'auto', 'drain', 'separator'], layoutLayer: 4 },
  'pneu/supply/psup6.ct': { catalogType: 'air_cooler', displayName: 'Air Cooler', category: 'air_supply', domain: 'pneumatic', description: 'Compressed-air aftercooler (CoolerP).', keywords: ['cooler', 'aftercooler', 'air', 'supply'], layoutLayer: 4 },
  'pneu/supply/psup8.ct': { catalogType: 'water_separator_auto', displayName: 'Water Separator (Auto Drain)', category: 'air_supply', domain: 'pneumatic', description: 'Condensate separator with automatic drain (Drain2P).', keywords: ['water', 'separator', 'drain', 'auto'], layoutLayer: 4 },
  'pneu/supply/psup9.ct': { catalogType: 'compressor_fixed', displayName: 'Compressor (Fixed Displacement)', category: 'air_supply', domain: 'pneumatic', description: 'Fixed-displacement air compressor (CompressorFixedP).', keywords: ['compressor', 'fixed', 'air', 'supply'], layoutLayer: 5 },
  'pneu/supply/psup10.ct': { catalogType: 'compressor_variable', displayName: 'Compressor (Variable Displacement)', category: 'air_supply', domain: 'pneumatic', description: 'Variable-displacement air compressor (CompressorVariableP).', keywords: ['compressor', 'variable', 'air', 'supply'], layoutLayer: 5 },
  'pneu/supply/s2.ct': { catalogType: 'air_service_unit_compact', displayName: 'Air Service Unit (Simplified)', category: 'air_supply', domain: 'pneumatic', description: 'Simplified FRL service unit symbol (PPE2).', keywords: ['service', 'unit', 'frl', 'simplified', 'ppe2'], layoutLayer: 4 },

  // ---- Pneumatic Valves: Configurable Way Valves ----
  'pneu/valve/cvalve/cv3.ct': { catalogType: 'valve_3_n_configurable', displayName: '3/n-Way Configurable Valve', category: 'directional_valve', domain: 'pneumatic', description: 'Configurable 3/n-way directional valve template (WV_3, cv3.ct).', keywords: ['valve', '3/n', 'configurable', 'wv_3'], layoutLayer: 3 },
  'pneu/valve/cvalve/cv5.ct': { catalogType: 'valve_5_n_configurable', displayName: '5/n-Way Configurable Valve', category: 'directional_valve', domain: 'pneumatic', description: 'Configurable 5/n-way directional valve template (WV_5, cv5.ct).', keywords: ['valve', '5/n', 'configurable', 'wv_5'], layoutLayer: 3 },
  'pneu/valve/cvalve/cv6.ct': { catalogType: 'valve_6_n', displayName: '6/n-Way Directional Valve', category: 'directional_valve', domain: 'pneumatic', description: '6/n-way directional control valve (WV_6, cv6.ct).', keywords: ['valve', '6/n', '6/2', '6/3', 'wv_6'], layoutLayer: 3 },
  'pneu/valve/cvalve/cv8.ct': { catalogType: 'valve_8_n', displayName: '8/n-Way Directional Valve', category: 'directional_valve', domain: 'pneumatic', description: '8/n-way directional control valve (WV_8, cv8.ct).', keywords: ['valve', '8/n', '8/2', '8/3', 'wv_8'], layoutLayer: 3 },

  // ---- Pneumatic Valves: Frequently Used Electromagnetic / Manual / Pneumatic ----
  'pneu/valve/fuvalve/evalve/el1.ct': { catalogType: 'valve_3_2_solenoid_nc', displayName: '3/2-Way Solenoid Valve (NC)', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 3/2-way solenoid spring-return NC valve (el1.ct).', keywords: ['valve', '3/2', 'solenoid', 'nc', 'el1'], layoutLayer: 3 },
  'pneu/valve/fuvalve/evalve/el2.ct': { catalogType: 'valve_3_2_solenoid_no', displayName: '3/2-Way Solenoid Valve (NO)', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 3/2-way solenoid spring-return NO valve (el2.ct).', keywords: ['valve', '3/2', 'solenoid', 'no', 'el2'], layoutLayer: 3 },
  'pneu/valve/fuvalve/evalve/el3.ct': { catalogType: 'valve_5_2_solenoid_mono', displayName: '5/2-Way Single-Solenoid Valve', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 5/2-way single-solenoid spring-return valve (el3.ct).', keywords: ['valve', '5/2', 'solenoid', 'mono', 'el3'], layoutLayer: 3 },
  'pneu/valve/fuvalve/evalve/el4.ct': { catalogType: 'valve_5_2_solenoid_double', displayName: '5/2-Way Double-Solenoid Impulse Valve', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 5/2-way double-solenoid bistable impulse valve (el4.ct).', keywords: ['valve', '5/2', 'double-solenoid', 'impulse', 'el4'], layoutLayer: 3 },
  'pneu/valve/fuvalve/evalve/el6.ct': { catalogType: 'valve_5_2_solenoid_ext_mono', displayName: '5/2-Way Solenoid Valve (Ext. Pilot Mono)', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 5/2-way externally piloted single-solenoid valve (el6.ct, 13 gates).', keywords: ['valve', '5/2', 'solenoid', 'external-pilot', 'el6'], layoutLayer: 3 },
  'pneu/valve/fuvalve/evalve/el7.ct': { catalogType: 'valve_5_2_solenoid_ext_double', displayName: '5/2-Way Double-Solenoid Valve (Ext. Pilot)', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 5/2-way externally piloted double-solenoid valve (el7.ct, 13 gates).', keywords: ['valve', '5/2', 'double-solenoid', 'external-pilot', 'el7'], layoutLayer: 3 },
  'pneu/valve/fuvalve/evalve/mi1.ct': { catalogType: 'valve_solenoid_pneu_lib', displayName: 'Valve Solenoid Coil (Pneumatic Library)', category: 'electrical_actuator', domain: 'electrical', description: '24V DC valve solenoid symbol from pneumatic valve library (E_Y001).', keywords: ['solenoid', 'coil', 'valve', 'y001'], layoutLayer: 13 },
  'pneu/valve/fuvalve/mvalve/me2.ct': { catalogType: 'valve_3_2_pushbutton_nc', displayName: '3/2-Way Pushbutton Valve (NC)', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 3/2-way pushbutton spring-return NC valve (me2.ct).', keywords: ['valve', '3/2', 'pushbutton', 'nc', 'me2'], layoutLayer: 3 },
  'pneu/valve/fuvalve/mvalve/me3.ct': { catalogType: 'valve_3_2_pushbutton_no', displayName: '3/2-Way Pushbutton Valve (NO)', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 3/2-way pushbutton spring-return NO valve (me3.ct).', keywords: ['valve', '3/2', 'pushbutton', 'no', 'me3'], layoutLayer: 3 },
  'pneu/valve/fuvalve/mvalve/me4.ct': { catalogType: 'valve_5_2_selector', displayName: '5/2-Way Selector Switch Valve', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 5/2-way manual detent selector valve (me4.ct).', keywords: ['valve', '5/2', 'selector', 'detent', 'me4'], layoutLayer: 3 },
  'pneu/valve/fuvalve/mvalve/me5.ct': { catalogType: 'valve_3_2_roller_nc', displayName: '3/2-Way Roller Lever Valve (NC)', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 3/2-way roller-lever NC limit valve (me5.ct).', keywords: ['valve', '3/2', 'roller', 'limit', 'nc', 'me5'], layoutLayer: 3 },
  'pneu/valve/fuvalve/mvalve/me6.ct': { catalogType: 'valve_3_2_roller_no', displayName: '3/2-Way Roller Lever Valve (NO)', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 3/2-way roller-lever NO limit valve (me6.ct).', keywords: ['valve', '3/2', 'roller', 'limit', 'no', 'me6'], layoutLayer: 3 },
  'pneu/valve/fuvalve/mvalve/me7.ct': { catalogType: 'valve_3_2_idle_roller_nc', displayName: '3/2-Way Idle-Return Roller Valve (NC)', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 3/2-way idle-return trip roller valve (me7.ct).', keywords: ['valve', '3/2', 'idle-return', 'roller', 'me7'], layoutLayer: 3 },
  'pneu/valve/fuvalve/mvalve/me8.ct': { catalogType: 'valve_3_2_magnetic_prox', displayName: 'Pneumatic Proximity Switch (Magnetic)', category: 'directional_valve', domain: 'pneumatic', description: 'Magnetically actuated 3/2-way pneumatic proximity switch (me8.ct).', keywords: ['valve', '3/2', 'magnetic', 'proximity', 'me8'], layoutLayer: 3 },
  'pneu/valve/fuvalve/mvalve/pvwm7.ct': { catalogType: 'back_pressure_valve', displayName: 'Back-Pressure / Nozzle-Flapper Valve', category: 'directional_valve', domain: 'pneumatic', description: 'Pneumatic back-pressure sensor valve (PVWM_DXF).', keywords: ['valve', 'back-pressure', 'flapper', 'pvwm'], layoutLayer: 3 },
  'pneu/valve/fuvalve/pvalve/pn1.ct': { catalogType: 'valve_3_2_pneumatic_nc', displayName: '3/2-Way Pneumatic Pilot Valve (NC)', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 3/2-way air-piloted spring-return NC valve (pn1.ct).', keywords: ['valve', '3/2', 'pneumatic', 'pilot', 'nc', 'pn1'], layoutLayer: 3 },
  'pneu/valve/fuvalve/pvalve/pn2.ct': { catalogType: 'valve_3_2_pneumatic_no', displayName: '3/2-Way Pneumatic Pilot Valve (NO)', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 3/2-way air-piloted spring-return NO valve (pn2.ct).', keywords: ['valve', '3/2', 'pneumatic', 'pilot', 'no', 'pn2'], layoutLayer: 3 },
  'pneu/valve/fuvalve/pvalve/pn4.ct': { catalogType: 'valve_5_2_pneumatic_double', displayName: '5/2-Way Pneumatic Impulse Valve', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 5/2-way double-air-piloted bistable valve (pn4.ct).', keywords: ['valve', '5/2', 'pneumatic', 'impulse', 'pn4'], layoutLayer: 3 },
  'pneu/valve/fuvalve/pvalve/pn5.ct': { catalogType: 'valve_5_3_pneumatic', displayName: '5/3-Way Pneumatic Pilot Valve', category: 'directional_valve', domain: 'pneumatic', description: 'Preset 5/3-way double-air-piloted valve (pn5.ct).', keywords: ['valve', '5/3', 'pneumatic', 'pilot', 'pn5'], layoutLayer: 3 },
  'pneu/valve/fuvalve/pvalve/pneu_gv.ct': { catalogType: 'low_pressure_amplifier_valve', displayName: 'Low-Pressure Amplifier Module', category: 'directional_valve', domain: 'pneumatic', description: 'Pneumatic low-pressure signal amplifier valve (PVWPV_DXF).', keywords: ['valve', 'amplifier', 'low-pressure', 'pvw'], layoutLayer: 3 },

  // ---- Pressure Control, Proportional, Shut-off & Flow Control ----
  'pneu/valve/pcvalve/pco.ct': { catalogType: 'pressure_compensator_opener_adj', displayName: 'Pressure Compensator (Adjustable Opener)', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Adjustable NC/opener pressure compensator valve (PressureCompensatorOpenerAdjustableP).', keywords: ['pressure', 'compensator', 'opener', 'adjustable'], layoutLayer: 2 },
  'pneu/valve/pcvalve/ppc2.ct': { catalogType: 'pressure_compensator_closer', displayName: 'Pressure Compensator (Closer)', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Fixed closer pressure compensator valve (PressureCompensatorCloserP).', keywords: ['pressure', 'compensator', 'closer'], layoutLayer: 2 },
  'pneu/valve/pcvalve/ppo2.ct': { catalogType: 'pressure_compensator_opener', displayName: 'Pressure Compensator (Opener)', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Fixed opener pressure compensator valve (PressureCompensatorOpenerP).', keywords: ['pressure', 'compensator', 'opener'], layoutLayer: 2 },
  'pneu/valve/pcvalve/prv1.ct': { catalogType: 'pressure_reducing_valve_fixed', displayName: 'Pressure Reducing Valve (Fixed)', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Fixed 2-way pressure reducing valve (PressureReducingValveP).', keywords: ['pressure', 'reducing', 'regulator', 'fixed'], layoutLayer: 2 },
  'pneu/valve/pcvalve/prv2.ct': { catalogType: 'pressure_reducing_valve_adj', displayName: 'Pressure Reducing Valve (Adjustable)', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Adjustable 2-way pressure reducing valve (PressureReducingValveAdjustableP).', keywords: ['pressure', 'reducing', 'regulator', 'adjustable'], layoutLayer: 2 },
  'pneu/valve/pcvalve/psf8b.ct': { catalogType: 'pressure_regulator_3way_fixed', displayName: '3-Way Pressure Regulator (Fixed)', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Fixed 3-way pressure regulator with relief port (PressureReducingValve3WaysP).', keywords: ['pressure', 'regulator', '3-way', 'fixed'], layoutLayer: 2 },
  'pneu/valve/provalve/prop1.ct': { catalogType: 'proportional_valve_5_3', displayName: '5/3-Way Proportional Valve', category: 'directional_valve', domain: 'pneumatic', description: 'Proportional 5/3-way flow/pressure control valve (PropValve, UPEConnection).', keywords: ['proportional', 'valve', '5/3', 'analog', 'propvalve'], layoutLayer: 3 },
  'pneu/valve/provalve/pvalsol.ct': { catalogType: 'proportional_solenoid', displayName: 'Proportional Valve Solenoid', category: 'electrical_actuator', domain: 'electrical', description: 'Proportional valve electrical solenoid actuator (VSolProp).', keywords: ['proportional', 'solenoid', 'valve', 'vsolprop'], layoutLayer: 13 },
  'pneu/valve/sfcvalve/pof1.ct': { catalogType: 'orifice_fixed', displayName: 'Fixed Orifice', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Fixed pneumatic orifice restrictor (OrificeP).', keywords: ['orifice', 'fixed', 'restrictor', 'flow'], layoutLayer: 1 },
  'pneu/valve/sfcvalve/pof2.ct': { catalogType: 'orifice_variable', displayName: 'Variable Orifice', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Adjustable pneumatic orifice restrictor (OrificeVariableP).', keywords: ['orifice', 'variable', 'adjustable', 'restrictor'], layoutLayer: 1 },
  'pneu/valve/sfcvalve/sf5a.ct': { catalogType: 'check_valve_pilot_open_unspring', displayName: 'Piloted Non-Return Valve (No Spring)', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Pilot-to-open check valve without spring (CheckValvePilotOperatedP).', keywords: ['check', 'non-return', 'pilot', 'open'], layoutLayer: 1 },
  'pneu/valve/sfcvalve/sf5b.ct': { catalogType: 'check_valve_pilot_close', displayName: 'Pilot-to-Close Check Valve', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Pilot-to-close check valve without spring (CheckValvePilotToCloseP).', keywords: ['check', 'non-return', 'pilot', 'close'], layoutLayer: 1 },
  'pneu/valve/sfcvalve/sf5c.ct': { catalogType: 'check_valve_pilot_close_spring', displayName: 'Pilot-to-Close Spring Check Valve', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Spring-loaded pilot-to-close check valve (CheckValvePilotToCloseSpringLoadedP).', keywords: ['check', 'non-return', 'pilot', 'close', 'spring'], layoutLayer: 1 },
  'pneu/valve/sfcvalve/sf7.ct': { catalogType: 'time_delay_valve_native', displayName: 'Time Delay Valve (PAZ1)', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Native pneumatic time delay valve module (PAZ1).', keywords: ['time', 'delay', 'valve', 'paz1'], layoutLayer: 2 },
  'pneu/valve/sfcvalve/t2p.ct': { catalogType: 'time_delay_valve_open', displayName: 'Time Delay Valve (Normally Open)', category: 'flow_pressure_logic', domain: 'pneumatic', description: 'Pneumatic normally-open time delay valve (TimerOpenP).', keywords: ['time', 'delay', 'normally-open', 'timeropenp'], layoutLayer: 2 },

  // ---- Pneumatic Valve Groups ----
  'pneu/vgroup/pg1.ct': { catalogType: 'pneumatic_memory_module', displayName: 'Pneumatic Memory Module (PVG1)', category: 'pneumatic_valve_group', domain: 'pneumatic', description: 'Pneumatic memory logic block (PVG1).', keywords: ['valve-group', 'memory', 'pvg1', 'logic'], layoutLayer: 2 },
  'pneu/vgroup/pg2.ct': { catalogType: 'pneumatic_step_module_v', displayName: 'Pneumatic Delay/Memory Module (PVG1V)', category: 'pneumatic_valve_group', domain: 'pneumatic', description: 'Pneumatic valve group module PVG1V.', keywords: ['valve-group', 'pvg1v', 'delay'], layoutLayer: 2 },
  'pneu/vgroup/pg3.ct': { catalogType: 'pneumatic_step_module_2', displayName: 'Pneumatic Step Module (PVG2)', category: 'pneumatic_valve_group', domain: 'pneumatic', description: 'Pneumatic valve group step module PVG2.', keywords: ['valve-group', 'pvg2', 'step'], layoutLayer: 2 },
  'pneu/vgroup/pg4.ct': { catalogType: 'pneumatic_step_module_3', displayName: 'Pneumatic Step Module (PVG3)', category: 'pneumatic_valve_group', domain: 'pneumatic', description: 'Pneumatic valve group step module PVG3.', keywords: ['valve-group', 'pvg3', 'step'], layoutLayer: 2 },
  'pneu/vgroup/pg5.ct': { catalogType: 'pneumatic_stepper_takt_a', displayName: 'Stepper / Sequencer Module (PG1)', category: 'pneumatic_valve_group', domain: 'pneumatic', description: '4-stage pneumatic stepper/sequencer block (PG1, 10 ports).', keywords: ['valve-group', 'stepper', 'sequencer', 'pg1'], layoutLayer: 2 },
  'pneu/vgroup/pg6.ct': { catalogType: 'pneumatic_stepper_takt_b', displayName: 'Stepper / Sequencer Module (PG2)', category: 'pneumatic_valve_group', domain: 'pneumatic', description: '4-stage pneumatic stepper/sequencer block (PG2, 10 ports).', keywords: ['valve-group', 'stepper', 'sequencer', 'pg2'], layoutLayer: 2 },
  'pneu/vgroup/quickstp.ct': { catalogType: 'quick_stepper', displayName: 'Quick-Stepper Sequencer (28-Port)', category: 'pneumatic_valve_group', domain: 'pneumatic', description: 'Festo pneumatic quick-stepper multi-stage sequencer (QuickStepper, 28 ports).', keywords: ['valve-group', 'quickstepper', 'sequencer', 'takt'], layoutLayer: 2 },
  'pneu/vgroup/twohand.ct': { catalogType: 'two_hand_safety_control_block', displayName: 'Two-Hand Safety Control Block (Macro)', category: 'pneumatic_valve_group', domain: 'pneumatic', description: 'Festo two-hand anti-tie-down safety control block composite macro (twohand.ct).', keywords: ['valve-group', 'two-hand', 'safety', 'macro', 'pvs3'], layoutLayer: 2 },
};

const MACRO_FILES = new Set([
  'Digital/d_mod.ct',
  'Digital/d_mod2.ct',
  'pneu/vgroup/twohand.ct',
]);

function walkCt(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkCt(p));
    else if (e.isFile() && e.name.toLowerCase().endsWith('.ct')) out.push(p);
  }
  return out.sort();
}

function getExistingSymSources(): Set<string> {
  const regText = fs.readFileSync(path.join(ROOT, 'src/registry/fluidsim45Registry.ts'), 'utf8');
  const set = new Set<string>();
  for (const m of regText.matchAll(/symSource:\s*'(sym\/[^']+)'/g)) {
    set.add(m[1].slice(4).toLowerCase());
  }
  return set;
}

function inferPortDomain(connClass: string): PortDomain {
  if (connClass === 'DConnection') return 'digital';
  if (connClass === 'GConnection') return 'grafcet';
  if (connClass === 'EConnection' || connClass === 'UEConnection' || connClass === 'UPEConnection') return 'electrical';
  return 'pneumatic';
}

function inferPortNormal(cx: number, cy: number, x1: number, y1: number, x2: number, y2: number): PortNormal {
  const dW = Math.abs(cx - x1);
  const dE = Math.abs(x2 - cx);
  const dN = Math.abs(cy - y1);
  const dS = Math.abs(y2 - cy);
  const m = Math.min(dW, dE, dN, dS);
  if (m === dN) return 'N';
  if (m === dS) return 'S';
  if (m === dW) return 'W';
  return 'E';
}

function parseSymLinesToPrimitives(lines: readonly string[], scale: number): SymPrimitive[] {
  const prims: SymPrimitive[] = [];
  const toMm = (raw: number): number => Math.round((raw / scale) * 1000) / 1000;
  for (const ln of lines) {
    const parts = ln.trim().split(/\s+/);
    const op = Number(parts[0]);
    if (op === 1 && parts.length >= 5) {
      prims.push({ kind: 'line', x1: toMm(Number(parts[1])), y1: toMm(Number(parts[2])), x2: toMm(Number(parts[3])), y2: toMm(Number(parts[4])) });
    } else if (op === 2 && parts.length >= 5) {
      prims.push({ kind: 'rect', x1: toMm(Number(parts[1])), y1: toMm(Number(parts[2])), x2: toMm(Number(parts[3])), y2: toMm(Number(parts[4])), fill: Number(parts[5] ?? 0) === 1 });
    } else if (op === 3 && parts.length >= 5) {
      prims.push({ kind: 'circle', cx: toMm(Number(parts[1])), cy: toMm(Number(parts[2])), r: toMm(Number(parts[3])), fill: Number(parts[4] ?? 0) === 1 });
    } else if (op === 4 && parts.length >= 7) {
      const x1 = toMm(Number(parts[1]));
      const y1 = toMm(Number(parts[2]));
      const x2 = toMm(Number(parts[3]));
      const y2 = toMm(Number(parts[4]));
      prims.push({
        kind: 'arc',
        cx: (x1 + x2) / 2,
        cy: (y1 + y2) / 2,
        r: Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1)) / 2,
        startDeg: Number(parts[5]),
        endDeg: Number(parts[6]),
      });
    } else if (op === 5 && parts.length >= 7) {
      const count = Math.floor((parts.length - 1) / 2);
      const pts: Array<{ x: number; y: number }> = [];
      for (let i = 0; i < count; i++) {
        const vx = Number(parts[1 + i * 2]);
        const vy = Number(parts[2 + i * 2]);
        if (Number.isFinite(vx) && Number.isFinite(vy)) pts.push({ x: toMm(vx), y: toMm(vy) });
      }
      if (pts.length >= 2) prims.push({ kind: 'poly', points: pts, fill: false });
    } else if (op === 6 && parts.length >= 5) {
      prims.push({
        kind: 'circle',
        cx: toMm(Number(parts[1])),
        cy: toMm(Number(parts[2])),
        r: Math.max(Math.abs(toMm(Number(parts[3]))), Math.abs(toMm(Number(parts[4])))),
        fill: false,
      });
    }
  }
  return prims;
}

function cleanPropLines(props: readonly string[]): string[] {
  const out: string[] = [];
  let sawEnumUnknown = false;
  for (const p of props) {
    if (p.startsWith('L ')) continue;
    if (/^\s*S\s+dxf_prim_list\d*\s+V\s+\d+/.test(p)) continue;
    if (/^\s*S\s+_MCP_/.test(p)) continue;
    if (p.includes('F enum UNKNOWN')) {
      if (!sawEnumUnknown) {
        out.push(' S enum_FEST B F');
        out.push(' S enum S ');
        sawEnumUnknown = true;
      }
      continue;
    }
    out.push(p);
  }
  return out;
}

function extractSymMap(trailerText: string): Map<number, string[]> {
  const symMap = new Map<number, string[]>();
  let inSym = false;
  let curSym = -1;
  for (const rawLn of trailerText.split(/\r?\n/)) {
    const t = rawLn.trim();
    if (t === 'BEGINSYM') { inSym = true; continue; }
    if (t === 'ENDSYM') { inSym = false; curSym = -1; continue; }
    if (!inSym || !t) continue;
    const sm = t.match(/^SYM\s+(\d+)$/);
    if (sm) { curSym = Number(sm[1]); symMap.set(curSym, []); continue; }
    if (curSym >= 0) symMap.get(curSym)!.push(t);
  }
  return symMap;
}

function extractDxfIndices(props: readonly string[]): number[] {
  const pairs: Array<{ order: number; symIdx: number }> = [];
  for (const p of props) {
    const m = p.match(/^\s*S\s+dxf_prim_list(\d*)\s+V\s+(\d+)/);
    if (!m) continue;
    const order = m[1] === '' ? 1 : Number(m[1]);
    pairs.push({ order, symIdx: Number(m[2]) });
  }
  pairs.sort((a, b) => a.order - b.order);
  return pairs.map((p) => p.symIdx);
}

function main(): void {
  const symDirIdx = process.argv.indexOf('--sym-dir');
  const symDir = symDirIdx >= 0 && process.argv[symDirIdx + 1] ? path.resolve(process.argv[symDirIdx + 1]) : DEFAULT_SYM_DIR;
  if (!fs.existsSync(symDir)) {
    throw new Error(`sym-dir does not exist: ${symDir}`);
  }

  const existing = getExistingSymSources();
  const allFiles = walkCt(symDir);
  const missingFiles = allFiles.filter((f) => !existing.has(path.relative(symDir, f).replace(/\\/g, '/').toLowerCase()));

  const unmapped: string[] = [];
  const generatedEntries: Array<Record<string, unknown>> = [];
  const generatedMacros: Array<Record<string, unknown>> = [];

  for (const fullPath of missingFiles) {
    const rel = path.relative(symDir, fullPath).replace(/\\/g, '/');
    const meta = SYM_META_MAP[rel];
    if (!meta) {
      unmapped.push(rel);
      continue;
    }
    const buf = fs.readFileSync(fullPath);
    if (!isFluidSimCtBuffer(buf)) continue;
    const dec = decodeCtContainer(buf, rel);
    const ast = parseCtBodyAst(dec.ctBody);
    const symMap = extractSymMap(dec.trailerText);

    if (MACRO_FILES.has(rel)) {
      const minX = Math.min(...ast.objects.map((o) => o.x1));
      const minY = Math.min(...ast.objects.map((o) => o.y1));
      const maxX = Math.max(...ast.objects.map((o) => o.x2));
      const maxY = Math.max(...ast.objects.map((o) => o.y2));
      const widthMm = Math.round(((maxX - minX) / FS_UNIT_PER_MM) * 100) / 100;
      const heightMm = Math.round(((maxY - minY) / FS_UNIT_PER_MM) * 100) / 100;

      const symsArr: string[][] = [];
      const sortedSymKeys = [...symMap.keys()].sort((a, b) => a - b);
      const symRemap = new Map<number, number>();
      for (const sk of sortedSymKeys) {
        symRemap.set(sk, symsArr.length);
        symsArr.push(symMap.get(sk)!);
      }

      const normObjs = ast.objects.map((o) => {
        const cleanedProps: string[] = [];
        let sawEnum = false;
        for (const p of o.props) {
          if (p.includes('F enum UNKNOWN')) {
            if (!sawEnum) {
              cleanedProps.push(' S enum_FEST B F');
              cleanedProps.push(' S enum S ');
              sawEnum = true;
            }
            continue;
          }
          const dm = p.match(/^(\s*S\s+dxf_prim_list\d*\s+V\s+)(\d+)\s*$/);
          if (dm) {
            const newIdx = symRemap.get(Number(dm[2])) ?? Number(dm[2]);
            cleanedProps.push(`${dm[1]}${newIdx}`);
            continue;
          }
          cleanedProps.push(p);
        }
        return {
          idx: o.idx,
          cls: o.cls,
          dx1: o.x1 - minX,
          dy1: o.y1 - minY,
          dx2: o.x2 - minX,
          dy2: o.y2 - minY,
          rot: o.rot,
          flip: o.flip,
          flags: o.flags,
          props: cleanedProps,
        };
      });

      const normGates = ast.gates.map((g) => ({
        gateNum: g.gateNum,
        parentIdx: g.parentId,
        childIdx: g.childId,
      }));
      const normCons = ast.connections.map((c) => ({
        kind: c.kind === 'line' ? 'PLine' : c.kind,
        portObjA: c.portObjA,
        portObjB: c.portObjB,
        props: c.props,
      }));

      generatedMacros.push({
        catalogType: meta.catalogType,
        symSource: `sym/${rel}`,
        fluidsimClass: normObjs[0]?.cls ?? 'group',
        widthMm,
        heightMm,
        objects: normObjs,
        gates: normGates,
        connections: normCons,
        syms: symsArr,
      });

      // Also emit a catalog/registry entry for the macro so catalog_search & builder work seamlessly
      generatedEntries.push({
        catalogType: meta.catalogType,
        fluidsimClass: normObjs[0]?.cls ?? 'group',
        symSource: `sym/${rel}`,
        verified: true,
        nativeVerbatim: true,
        isMacro: true,
        sizeMm: { width: widthMm, height: heightMm },
        gdiFlags: normObjs[0]?.flags ?? 3,
        usesDxfSym: false,
        gates: [],
        defaultSolverProps: [],
        symPrimitives: [{ kind: 'rect', x1: 0, y1: 0, x2: widthMm, y2: heightMm }],
        displayName: meta.displayName,
        category: meta.category,
        domain: meta.domain,
        description: meta.description,
        keywords: meta.keywords,
        parameters: [],
        layoutLayer: meta.layoutLayer,
      });
      continue;
    }

    // Single-object official sym/*.ct component
    const host = ast.objects.find((o) => !o.cls.endsWith('Connection') && o.cls !== 'group');
    if (!host) {
      throw new Error(`No host object found in single-object sym file: ${rel}`);
    }
    const wMm = Math.round(((host.x2 - host.x1) / FS_UNIT_PER_MM) * 100) / 100;
    const hMm = Math.round(((host.y2 - host.y1) / FS_UNIT_PER_MM) * 100) / 100;
    const dxfIdxs = extractDxfIndices(host.props);
    const nativeSymLists = dxfIdxs.map((si) => symMap.get(si) ?? []);
    const primarySymPrims = nativeSymLists[0] && nativeSymLists[0].length > 0
      ? parseSymLinesToPrimitives(nativeSymLists[0], FS_UNIT_PER_MM)
      : [];
    const fallbackRect: SymPrimitive[] = [{ kind: 'rect', x1: 0, y1: 0, x2: Math.max(2, wMm), y2: Math.max(2, hMm) }];

    const hostGates = ast.gates
      .filter((g) => g.parentId === host.idx)
      .sort((a, b) => a.gateNum - b.gateNum);
    const usedPortNames = new Set<string>();
    const gates = hostGates.map((g) => {
      const child = ast.objects[g.childId];
      if (!child) throw new Error(`Missing gate child ${g.childId} in ${rel}`);
      const cx = (child.x1 + child.x2) / 2;
      const cy = (child.y1 + child.y2) / 2;
      const ox = Math.round(((cx - host.x1) / FS_UNIT_PER_MM) * 100) / 100;
      const oy = Math.round(((cy - host.y1) / FS_UNIT_PER_MM) * 100) / 100;
      const isAux =
        child.cls === 'UEConnection' ||
        child.cls === 'UMConnection' ||
        child.cls === 'UPEConnection';
      const rawDescr = (getScalarProp(child.props, 'description') ?? getScalarProp(child.props, 'label') ?? '').trim();
      let portName: string | undefined;
      if (!isAux) {
        const candidate = rawDescr && rawDescr !== '_' && rawDescr.length <= 16 ? rawDescr : String(g.gateNum);
        portName = candidate;
        if (usedPortNames.has(portName)) {
          portName = `${candidate}_${g.gateNum}`;
        }
        usedPortNames.add(portName);
      }
      const pDomain = inferPortDomain(child.cls);
      const role: PortRole =
        pDomain === 'pneumatic' ? 'working' : pDomain === 'electrical' ? 'signal' : 'signal';
      const gateProps = cleanPropLines(child.props);
      return {
        gateIndex: g.gateNum,
        ...(portName ? { portName } : {}),
        connClass: child.cls,
        domain: pDomain,
        role,
        required: false,
        offsetMm: { x: ox, y: oy },
        normal: inferPortNormal(cx, cy, host.x1, host.y1, host.x2, host.y2),
        ...(gateProps.length > 0 ? { nativeProps: gateProps } : {}),
      };
    });

    const dsdBlock = extractDsdBlock(dec.trailerText);
    const binBlock = extractBinBlock(dec.trailerText);
    const defaultSolverProps = cleanPropLines(host.props);

    generatedEntries.push({
      catalogType: meta.catalogType,
      fluidsimClass: host.cls,
      symSource: `sym/${rel}`,
      verified: true,
      nativeVerbatim: true,
      ...(meta.isAnnotation ? { isAnnotation: true } : {}),
      ...(host.rot !== 0 ? { nativeRot: host.rot } : {}),
      ...(host.flip !== 0 ? { nativeFlipOffset: host.flip } : {}),
      sizeMm: { width: Math.max(1, wMm), height: Math.max(1, hMm) },
      gdiFlags: host.flags,
      usesDxfSym: dxfIdxs.length > 0,
      ...(dxfIdxs.length >= 2 ? { usesDxfSym2: true } : {}),
      nativeSymGateCount: hostGates.length,
      gates,
      defaultSolverProps,
      symPrimitives: primarySymPrims.length > 0 ? primarySymPrims : fallbackRect,
      ...(nativeSymLists.length > 0 ? { nativeSymLists } : {}),
      ...(dsdBlock ? { nativeTrailerDsdB64: Buffer.from(dsdBlock, 'latin1').toString('base64') } : {}),
      ...(binBlock ? { nativeTrailerBinB64: Buffer.from(binBlock, 'latin1').toString('base64') } : {}),
      displayName: meta.displayName,
      category: meta.category,
      domain: meta.domain,
      description: meta.description,
      keywords: meta.keywords,
      parameters: [],
      layoutLayer: meta.layoutLayer,
    });
  }

  // Add builtin DTriconnection & GTriconnection (used in official ct/digital/*.ct & ct/Grafcet/*.ct)
  generatedEntries.push(
    {
      catalogType: 'digital_junction',
      fluidsimClass: 'DTriconnection',
      symSource: 'builtin:DTriconnection',
      verified: true,
      sizeMm: { width: 4, height: 4 },
      gdiFlags: 6553603,
      usesDxfSym: false,
      gates: [
        { gateIndex: 1, portName: '1', connClass: 'DConnection', domain: 'digital', role: 'signal', required: false, offsetMm: { x: 2, y: 2 }, normal: 'W' },
        { gateIndex: 2, portName: '2', connClass: 'DConnection', domain: 'digital', role: 'signal', required: false, offsetMm: { x: 2, y: 2 }, normal: 'E' },
        { gateIndex: 3, portName: '3', connClass: 'DConnection', domain: 'digital', role: 'signal', required: false, offsetMm: { x: 2, y: 2 }, normal: 'N' },
      ],
      defaultSolverProps: [],
      symPrimitives: [{ kind: 'circle', cx: 2, cy: 2, r: 0.7, fill: true }],
      displayName: 'Digital T-Junction',
      category: 'digital_logic',
      domain: 'digital',
      description: '3-port digital signal T-junction (DTriconnection).',
      keywords: ['digital', 'junction', 'tee', 'dtriconnection'],
      parameters: [],
      layoutLayer: 21,
    },
    {
      catalogType: 'grafcet_junction',
      fluidsimClass: 'GTriconnection',
      symSource: 'builtin:GTriconnection',
      verified: true,
      sizeMm: { width: 4, height: 4 },
      gdiFlags: 6553603,
      usesDxfSym: false,
      gates: [
        { gateIndex: 1, portName: '1', connClass: 'GConnection', domain: 'grafcet', role: 'signal', required: false, offsetMm: { x: 2, y: 2 }, normal: 'W' },
        { gateIndex: 2, portName: '2', connClass: 'GConnection', domain: 'grafcet', role: 'signal', required: false, offsetMm: { x: 2, y: 2 }, normal: 'E' },
        { gateIndex: 3, portName: '3', connClass: 'GConnection', domain: 'grafcet', role: 'signal', required: false, offsetMm: { x: 2, y: 2 }, normal: 'N' },
      ],
      defaultSolverProps: [],
      symPrimitives: [{ kind: 'circle', cx: 2, cy: 2, r: 0.7, fill: true }],
      displayName: 'GRAFCET T-Junction',
      category: 'grafcet',
      domain: 'grafcet',
      description: '3-port GRAFCET sequence T-junction (GTriconnection).',
      keywords: ['grafcet', 'junction', 'tee', 'gtriconnection'],
      parameters: [],
      layoutLayer: 31,
    },
  );

  if (unmapped.length > 0) {
    throw new Error(`Unmapped sym files (${unmapped.length}):\n  ${unmapped.join('\n  ')}`);
  }

  // Write src/registry/generatedLibrary.ts (zero imports from fluidsim45Registry -> strictly acyclic!)
  const libSrc = `/* AUTO-GENERATED by scripts/generate-full-library.ts from official FluidSIM-P 4.5 sym/*.ct — DO NOT HAND-EDIT. */
export const GENERATED_LIBRARY_ENTRIES = ${JSON.stringify(generatedEntries, null, 2)} as const;
`;
  fs.writeFileSync(path.join(ROOT, 'src/registry/generatedLibrary.ts'), libSrc, 'utf8');

  // Write src/registry/generatedMacros.ts
  const macroSrc = `/* AUTO-GENERATED by scripts/generate-full-library.ts from official FluidSIM-P 4.5 composite macro sym/*.ct — DO NOT HAND-EDIT. */

export interface MacroObjectTemplate {
  idx: number;
  cls: string;
  dx1: number;
  dy1: number;
  dx2: number;
  dy2: number;
  rot: number;
  flip: number;
  flags: number;
  props: string[];
}

export interface MacroGateTemplate {
  gateNum: number;
  parentIdx: number;
  childIdx: number;
}

export interface MacroConnectionTemplate {
  kind: 'PLine' | 'ELine' | 'DLine' | 'GLine';
  portObjA: number;
  portObjB: number;
  props: string[];
}

export interface FluidSimMacroTemplate {
  catalogType: string;
  symSource: string;
  fluidsimClass: string;
  widthMm: number;
  heightMm: number;
  objects: MacroObjectTemplate[];
  gates: MacroGateTemplate[];
  connections: MacroConnectionTemplate[];
  syms: string[][];
}

export const GENERATED_MACROS: readonly FluidSimMacroTemplate[] = ${JSON.stringify(generatedMacros, null, 2)};

export const GENERATED_MACRO_BY_TYPE: ReadonlyMap<string, FluidSimMacroTemplate> = new Map(
  GENERATED_MACROS.map((m) => [m.catalogType, m]),
);
`;
  fs.writeFileSync(path.join(ROOT, 'src/registry/generatedMacros.ts'), macroSrc, 'utf8');

  process.stderr.write(
    `[generate-full-library] Wrote ${generatedEntries.length} library entries (covering ${missingFiles.length} missing sym/*.ct + 2 builtins) and ${generatedMacros.length} composite macros.\n`,
  );
}

main();
