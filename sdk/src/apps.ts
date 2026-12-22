import { AgentInfraError } from './errors.ts';
import type { MachineKind } from './types.ts';

export type AppSource = string | { data: Uint8Array; filename: string };
export type AppFileType = 'apk' | 'ipa' | 'app' | 'zip';

export type InstallPlan =
  | { mode: 'url'; url: string }
  | { mode: 'lease-service'; source: string }
  | { mode: 'apk-upload'; data: Uint8Array; filename: string }
  | { mode: 'simulator-zip'; data: Uint8Array; filename: string };

const zipMagic = [0x50, 0x4b, 0x03, 0x04];

export function appFileType(filename: string): AppFileType | undefined {
  const match = /\.(apk|ipa|app|zip)\/?$/i.exec(filename);
  return match ? (match[1]!.toLowerCase() as AppFileType) : undefined;
}

// Each machine takes one kind of build; a wrong one fails here, before any upload.
export function checkAppType(kind: MachineKind, type: AppFileType | undefined, name: string): void {
  const wrong = (expected: string, nextStep: string) =>
    new AgentInfraError('WRONG_APP_TYPE', `${name} is not ${expected}, which a ${kind} lease installs`, { nextStep });
  switch (kind) {
    case 'macos':
      if (type === 'ipa') throw wrong('a simulator build', 'an .ipa is a device build; build for the iOS Simulator (xcodebuild -sdk iphonesimulator) and zip the .app');
      if (type === 'apk') throw wrong('an iOS Simulator app', 'lease android-emulator or real-android for an .apk');
      return;
    case 'android-emulator':
    case 'real-android':
      if (type === 'ipa' || type === 'app' || type === 'zip') throw wrong('an .apk', 'lease a macOS template (simulator) or real-ios for iOS builds');
      return;
    case 'real-ios':
      if (type === 'apk') throw wrong('an iOS device build', 'lease android-emulator or real-android for an .apk');
      if (type === 'app' || type === 'zip') throw wrong('an .ipa', 'a simulator .app runs only in the iOS Simulator on a macOS lease; a real iPhone needs a signed .ipa');
      return;
    case 'linux':
      return;
  }
}

export async function planInstall(kind: MachineKind, source: AppSource): Promise<InstallPlan> {
  if (kind === 'linux') {
    throw new AgentInfraError('UNSUPPORTED_ON_MACHINE', 'apps.install is not available on a linux lease', { nextStep: 'install software with lease.process.exec (apt is not available; download into ~)' });
  }
  // The lease service resolves lt:// as the account and decides which machines it installs on.
  if (typeof source === 'string' && source.startsWith('lt://')) return { mode: 'lease-service', source };
  if (typeof source === 'string' && /^https?:\/\//.test(source)) {
    if (!source.startsWith('https://')) throw new AgentInfraError('INVALID_ARGUMENT', `${source}: app URLs must use https`);
    checkAppType(kind, appFileType(new URL(source).pathname), source);
    if (kind === 'macos') {
      throw new AgentInfraError('UNSUPPORTED_ON_MACHINE', 'the macOS toolbox installs simulator apps only from files on the VM', {
        nextStep: 'download the zipped .app to this computer and pass its path, or fetch it on the VM with process.exec and use simulator.install(remotePath)',
      });
    }
    // Real devices install through the lease service, which re-signs an iPhone build for the phone.
    if (kind === 'real-android' || kind === 'real-ios') return { mode: 'lease-service', source };
    return { mode: 'url', url: source };
  }
  const filename = typeof source === 'string' ? (source.replace(/\/+$/, '').split('/').pop() ?? source) : source.filename;
  const type = appFileType(filename);
  checkAppType(kind, type, filename);
  if (kind === 'real-android' || kind === 'real-ios') {
    throw new AgentInfraError('UNSUPPORTED_ON_MACHINE', `a real phone's toolbox does not take uploads; ${filename} cannot be streamed to it`, {
      nextStep:
        kind === 'real-ios'
          ? 'upload the .ipa to LambdaTest app storage and install its lt:// ID (it is re-signed for the phone), or pass an https URL'
          : 'upload the .apk to LambdaTest app storage and install its lt:// ID, or pass an https URL',
    });
  }
  const data = typeof source === 'string' ? await readLocal(source) : source.data;
  if (!startsWith(data, zipMagic)) {
    throw new AgentInfraError('WRONG_APP_TYPE', `${filename} is not a zip archive (an .apk and a zipped .app both are)`);
  }
  if (kind === 'android-emulator') return { mode: 'apk-upload', data, filename };
  if (type !== 'zip') throw new AgentInfraError('WRONG_APP_TYPE', `${filename}: the iOS Simulator takes a zipped .app`, { nextStep: 'ditto -c -k --keepParent MyApp.app MyApp.zip' });
  return { mode: 'simulator-zip', data, filename };
}

export async function entitlementPreflight(_source: AppSource): Promise<never> {
  throw new AgentInfraError('NOT_IMPLEMENTED', 'entitlement preflight is not implemented yet: the SDK does not read .ipa entitlements', {
    nextStep: 'check push, App Groups and associated domains yourself; re-signing drops them. Use lt-ios-resigner or a private device if the app needs them',
  });
}

async function readLocal(path: string): Promise<Uint8Array> {
  const fs = await import('node:fs/promises');
  let stats;
  try {
    stats = await fs.stat(path);
  } catch (error) {
    throw new AgentInfraError('INVALID_ARGUMENT', `${path}: ${(error as Error).message}`);
  }
  if (stats.isDirectory()) {
    throw new AgentInfraError('INVALID_ARGUMENT', `${path} is a directory; the toolbox takes a zipped .app`, { nextStep: `ditto -c -k --keepParent ${path} ${path.replace(/\/+$/, '')}.zip` });
  }
  return new Uint8Array(await fs.readFile(path));
}

function startsWith(data: Uint8Array, prefix: number[]): boolean {
  return prefix.every((byte, index) => data[index] === byte);
}
