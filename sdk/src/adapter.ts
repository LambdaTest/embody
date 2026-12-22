import { AgentInfraError } from './errors.ts';
import type { ActStep, Dialect, InputAction, MachineKind, ScreenTarget, UiRef, UiSnapshot } from './types.ts';

export interface ToolboxCall {
  path: string;
  body: Record<string, unknown>;
  minTimeoutMs?: number;
}

// LNRC types through RFB: key down and key up per character with 30 ms after each, and stops when the request ends.
export const lnrcTypeLimit = 200;
const lnrcMsPerCharacter = 60;
const lnrcTypeMarginMs = 15_000;
export const deviceTypeLimitBytes = 1000;
const deviceLongPressMs = 1000;
const deviceScrollStepPixels = 400;

export function unsupported(kind: MachineKind, what: string, nextStep = ''): AgentInfraError {
  return new AgentInfraError('UNSUPPORTED_ON_MACHINE', `${what} is not available on a ${kind} lease`, { nextStep });
}

// Every toolbox decodes coordinates, durations and amounts into Go ints, so a fraction would fail the whole request.
function point(action: InputAction): { x: number; y: number } {
  return { x: Math.round(action.x ?? 0), y: Math.round(action.y ?? 0) };
}

function end(action: InputAction): { x2: number; y2: number } {
  return { x2: Math.round(action.x2 ?? 0), y2: Math.round(action.y2 ?? 0) };
}

function to(action: InputAction): { to_x: number; to_y: number } {
  const { x2, y2 } = end(action);
  return { to_x: x2, to_y: y2 };
}

function amount(action: InputAction): number {
  return roundCount(action.amount ?? 1);
}

// A non-zero value under 0.5 either way would round to 0, which the toolboxes take as no scroll or the default duration.
function roundCount(value: number): number {
  if (value === 0) return 0;
  const rounded = Math.round(Math.abs(value));
  return Math.sign(value) * Math.max(1, rounded);
}

// Canonical input (tap, x2/y2, key) to the requests each dialect takes; throws before any request when it cannot.
export function inputCalls(dialect: Dialect, kind: MachineKind, target: ScreenTarget, action: InputAction): ToolboxCall[] {
  if (target === 'simulator') return simulatorInput(kind, action);
  switch (dialect) {
    case 'lnrc':
      return lnrcInput(kind, action);
    case 'mb-emulator':
      return emulatorInput(kind, action);
    case 'mb-device':
      return deviceInput(kind, action);
  }
}

function lnrcInput(kind: MachineKind, action: InputAction): ToolboxCall[] {
  const at = point(action);
  switch (action.action) {
    case 'tap':
      return [{ path: '/input', body: { action: 'click', ...at } }];
    case 'double_tap':
      return [{ path: '/input', body: { action: 'double_click', ...at } }];
    case 'right_click':
    case 'move':
      return [{ path: '/input', body: { action: action.action, ...at } }];
    case 'scroll':
      return [{ path: '/input', body: { action: 'scroll', ...at, amount: amount(action) } }];
    case 'type':
      return splitByCharacters(requireText(action), lnrcTypeLimit).map((text) => ({
        path: '/input',
        body: { action: 'type', text },
        minTimeoutMs: [...text].length * lnrcMsPerCharacter + lnrcTypeMarginMs,
      }));
    case 'key':
      return [{ path: '/input', body: { action: 'key', keys: requireKey(action) } }];
    case 'swipe':
      if (kind !== 'macos') throw unsupported(kind, action.action, 'the Linux desktop toolbox has no drag; use tap, right_click, scroll or key');
      return [{ path: '/input', body: { action: 'drag', ...at, ...end(action), ...duration(action) } }];
    case 'long_press':
      throw unsupported(kind, action.action, 'the desktop toolbox has no long press; use tap, right_click or swipe (a drag on macOS)');
  }
}

function simulatorInput(kind: MachineKind, action: InputAction): ToolboxCall[] {
  if (kind !== 'macos') throw unsupported(kind, 'the iOS Simulator', 'lease a macOS template to use the iOS Simulator');
  const at = point(action);
  switch (action.action) {
    case 'tap':
    case 'double_tap':
      return [{ path: '/sim/input', body: { action: action.action, ...at } }];
    case 'long_press':
    case 'right_click':
      return [{ path: '/sim/input', body: { action: 'long_press', ...at, ...duration(action) } }];
    case 'swipe':
      return [{ path: '/sim/input', body: { action: 'swipe', ...at, ...to(action), ...duration(action) } }];
    case 'type':
      return [{ path: '/sim/input', body: { action: 'type', text: requireText(action) } }];
    case 'key':
      return [{ path: '/sim/input', body: { action: 'button', button: requireKey(action) } }];
    case 'scroll':
    case 'move':
      throw unsupported(kind, `${action.action} in the iOS Simulator`, 'use swipe');
  }
}

function emulatorInput(kind: MachineKind, action: InputAction): ToolboxCall[] {
  const at = point(action);
  switch (action.action) {
    case 'tap':
      return [{ path: '/input', body: { action: 'click', ...at } }];
    case 'long_press':
    case 'right_click':
      return [{ path: '/input', body: { action: action.action, ...at } }];
    case 'swipe':
      return [{ path: '/input', body: { action: 'swipe', ...at, ...to(action), ...duration(action) } }];
    case 'scroll':
      return [{ path: '/input', body: { action: 'scroll', ...at, amount: amount(action) } }];
    case 'type':
      return [{ path: '/input', body: { action: 'type', text: requireText(action) } }];
    case 'key':
      return [{ path: '/input', body: { action: 'key', keys: requireKey(action) } }];
    case 'double_tap':
      throw unsupported(kind, 'double_tap', 'Android emulator taps are too slow to count as a double tap; tap twice through ui.act if needed');
    case 'move':
      throw unsupported(kind, 'move');
  }
}

function deviceInput(kind: MachineKind, action: InputAction): ToolboxCall[] {
  const at = point(action);
  switch (action.action) {
    case 'tap':
      return [{ path: '/input', body: { action: 'tap', ...at } }];
    case 'long_press':
      return [{ path: '/input', body: { action: 'long_press', ...at, ...duration(action) } }];
    case 'right_click':
      return [{ path: '/input', body: { action: 'long_press', ...at, duration_ms: deviceLongPressMs } }];
    case 'swipe':
      return [{ path: '/input', body: { action: 'swipe', ...at, ...end(action), ...duration(action) } }];
    case 'scroll': {
      // A positive amount scrolls down: the finger moves up the screen.
      const y2 = Math.max(0, at.y - amount(action) * deviceScrollStepPixels);
      return [{ path: '/input', body: { action: 'swipe', ...at, x2: at.x, y2, duration_ms: 300 } }];
    }
    case 'type':
      return splitByBytes(requireText(action), deviceTypeLimitBytes).map((text) => ({ path: '/input', body: { action: 'type', text } }));
    case 'key':
      return [{ path: '/input', body: { action: 'key', key: requireKey(action) } }];
    case 'double_tap':
    case 'move':
      throw unsupported(kind, action.action);
  }
}

function duration(action: InputAction): { duration_ms?: number } {
  return action.duration_ms ? { duration_ms: roundCount(action.duration_ms) } : {};
}

function requireText(action: InputAction): string {
  if (!action.text) throw new AgentInfraError('INVALID_ARGUMENT', 'type needs text');
  return action.text;
}

function requireKey(action: InputAction): string {
  if (!action.key) throw new AgentInfraError('INVALID_ARGUMENT', 'key needs a key, for example "enter" or "cmd+s"');
  return action.key;
}

// tap_xy and swipe steps carry coordinates (and a duration) the device decodes into Go ints.
export function roundActSteps(steps: ActStep[]): ActStep[] {
  return steps.map((step) => {
    const entries = Object.entries(step);
    if (entries.length !== 1) return step;
    const [kind, value] = entries[0]!;
    if ((kind !== 'tap_xy' && kind !== 'swipe') || !Array.isArray(value)) return step;
    const rounded = value.map((item, index) => {
      if (typeof item !== 'number') return item;
      return kind === 'swipe' && index === 4 ? roundCount(item) : Math.round(item);
    });
    return { [kind]: rounded } as ActStep;
  });
}

export function splitByCharacters(text: string, limit: number): string[] {
  const characters = [...text];
  const parts: string[] = [];
  for (let index = 0; index < characters.length; index += limit) parts.push(characters.slice(index, index + limit).join(''));
  return parts;
}

export function splitByBytes(text: string, limit: number): string[] {
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let current = '';
  let size = 0;
  for (const character of text) {
    const length = encoder.encode(character).length;
    if (size + length > limit && current) {
      parts.push(current);
      current = '';
      size = 0;
    }
    current += character;
    size += length;
  }
  if (current) parts.push(current);
  return parts;
}

interface EmulatorElement {
  label?: string;
  id?: string;
  class: string;
  clickable?: boolean;
  editable?: boolean;
  x: number;
  y: number;
  bounds: string;
}

// GET /android/ui (the emulator) and GET /ui (desktops) return a flat array without refs; number it the way the device
// toolbox does. A just-booted emulator answers null until its accessibility service is up: that is an empty tree.
export function snapshotFromEmulator(elements: EmulatorElement[] | null): UiSnapshot {
  const refs: UiRef[] = (elements ?? []).map((element, index) => {
    const numbers = (element.bounds.match(/-?\d+/g) ?? []).map(Number);
    const bounds = numbers.length === 4 ? numbers : [element.x, element.y, element.x, element.y];
    return {
      ref: `@e${index + 1}`,
      role: element.class,
      text: element.label ?? '',
      desc: '',
      id: element.id ?? '',
      bounds,
      clickable: element.clickable ?? false,
      focused: false,
      editable: element.editable ?? false,
      checked: false,
    };
  });
  return { refs, text: refs.map(refLine).join('\n') };
}

export function refLine(ref: UiRef): string {
  let line = `${ref.ref} ${ref.role}`;
  const label = ref.text || ref.desc;
  if (label) line += ` "${label}"`;
  const shortId = ref.id?.split('/').pop();
  if (shortId) line += ` #${shortId}`;
  return line;
}

export function centre(ref: UiRef): { x: number; y: number } {
  const [left = 0, top = 0, right = 0, bottom = 0] = ref.bounds;
  return { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) };
}
