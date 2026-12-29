import type { CapabilitySet, Dialect, LeaseView, MachineKind } from './types.ts';

const kindsById: Record<string, MachineKind> = {
  'desktop-macos': 'macos',
  'desktop-linux': 'linux',
  'virt-android': 'android-emulator',
  'real-android': 'real-android',
  'real-ios': 'real-ios',
};

// The lease ID names what was leased; the template is the fallback for IDs in another form.
export function machineKind(id: string, template: string): MachineKind {
  const match = /^lse-(desktop-macos|desktop-linux|virt-android|real-android|real-ios)-/.exec(id);
  if (match) return kindsById[match[1]!]!;
  switch (template) {
    case 'ubuntu':
    case 'github-runner':
      return 'linux';
    case 'github-runner-mac':
      return 'macos';
    case 'android-emulator':
      return 'android-emulator';
    case 'real-android':
      return 'real-android';
    case 'real-ios':
      return 'real-ios';
  }
  return 'macos';
}

export function dialectOf(kind: MachineKind): Dialect {
  if (kind === 'macos' || kind === 'linux') return 'lnrc';
  if (kind === 'android-emulator') return 'mb-emulator';
  return 'mb-device';
}

export const templateCapabilities: Record<MachineKind, CapabilitySet> = {
  macos: { screen: true, input: true, tree: true, exec: true, files: true, apps: 'simulator-app', simulator: true, fold: false },
  linux: { screen: true, input: true, tree: false, exec: true, files: true, apps: 'exec', simulator: false, fold: false },
  'android-emulator': { screen: true, input: true, tree: true, exec: true, files: true, apps: 'apk', simulator: false, fold: false },
  'real-android': { screen: true, input: true, tree: true, exec: false, files: false, apps: 'url', simulator: false, fold: false },
  'real-ios': { screen: true, input: true, tree: false, exec: false, files: false, apps: 'url', simulator: false, fold: false },
};

// The service's capability_set wins; a real phone's reported route groups narrow the template's set.
export function capabilitiesOf(view: LeaseView, kind: MachineKind): CapabilitySet {
  // A service from before fold leaves it out.
  if (view.capability_set) return { ...view.capability_set, fold: view.capability_set.fold === true };
  const base = { ...templateCapabilities[kind] };
  if (view.capabilities && view.capabilities.length > 0) {
    const reported = new Set<string>(view.capabilities);
    base.screen = base.screen && reported.has('screen');
    base.input = base.input && reported.has('input');
    base.tree = base.tree && reported.has('ui');
    base.fold = reported.has('fold');
  }
  return base;
}
