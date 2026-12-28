import type { components as leaseComponents } from './generated/lease.ts';
import type { components as toolboxComponents } from './generated/toolbox.ts';

export type LeaseView = leaseComponents['schemas']['Lease'];
export type LeaseState = leaseComponents['schemas']['LeaseState'];
export type EndReason = leaseComponents['schemas']['EndReason'];
export type TemplateCatalog = leaseComponents['schemas']['TemplateCatalog'];
export type CreateLeaseRequest = leaseComponents['schemas']['CreateLeaseRequest'];
export type CapabilitySet = leaseComponents['schemas']['CapabilitySet'];
export type NetworkPlan = leaseComponents['schemas']['NetworkPlan'];
export type LeaseMetrics = leaseComponents['schemas']['LeaseMetrics'];
export type MetricMinute = leaseComponents['schemas']['MetricMinute'];
export type Resolution = leaseComponents['schemas']['Resolution'];
export type LeaseClient = leaseComponents['schemas']['LeaseClient'];
export type Recording = leaseComponents['schemas']['Recording'];
export type RecordingStarted = leaseComponents['schemas']['RecordingStarted'];
export type LeaseAppInstalled = leaseComponents['schemas']['LeaseAppInstalled'];
export type ActivityEntry = leaseComponents['schemas']['ActivityEntry'];
export type LeaseList = leaseComponents['schemas']['LeaseList'];
export type LeaseListStatus = leaseComponents['schemas']['LeaseListStatus'];
export type MetricSample = leaseComponents['schemas']['MetricSample'];
export type Usage = leaseComponents['schemas']['Usage'];
export type UsageCredits = leaseComponents['schemas']['UsageCredits'];
export type UsageConcurrency = leaseComponents['schemas']['UsageConcurrency'];
export type GitHubJob = leaseComponents['schemas']['GitHubJob'];
export type GitHubJobList = leaseComponents['schemas']['GitHubJobList'];
export type GitHubJobStatus = leaseComponents['schemas']['GitHubJobStatus'];
export type GitHubJobConclusion = leaseComponents['schemas']['GitHubJobConclusion'];
export type GitHubJobRun = leaseComponents['schemas']['GitHubJobRun'];
export type GitHubJobRunner = leaseComponents['schemas']['GitHubJobRunner'];
export type GitHubJobStep = leaseComponents['schemas']['GitHubJobStep'];
export type GitHubFailedStep = leaseComponents['schemas']['GitHubFailedStep'];
export type GitHubJobLogLine = leaseComponents['schemas']['GitHubJobLogLine'];

// A read of a lease's activity log: its whole lines from the offset asked for, the offset to read from next and the
// log's whole size.
export interface LeaseActivity {
  entries: ActivityEntry[];
  nextOffset: number;
  size: number;
}

export type InputAction = toolboxComponents['schemas']['InputAction'];
export type ExecResult = toolboxComponents['schemas']['ExecResult'];
export type FileList = toolboxComponents['schemas']['FileList'];
export type FileWritten = toolboxComponents['schemas']['FileWritten'];
export type FileStat = toolboxComponents['schemas']['FileStat'];
export type WindowInfo = toolboxComponents['schemas']['WindowInfo'];
export type UiElement = toolboxComponents['schemas']['UiElement'];
export type ScreenSize = toolboxComponents['schemas']['ScreenSize'];
export type Orientation = toolboxComponents['schemas']['Orientation'];
export type Fold = toolboxComponents['schemas']['Fold'];
export type PostureRequest = toolboxComponents['schemas']['PostureRequest'];
export type PostureResult = toolboxComponents['schemas']['PostureResult'];
export type UiRef = toolboxComponents['schemas']['UiRef'];
export type UiSnapshot = toolboxComponents['schemas']['UiSnapshot'];
export type ActStep = toolboxComponents['schemas']['ActStep'];
export type ActResult = toolboxComponents['schemas']['ActResult'];
export type WaitRequest = toolboxComponents['schemas']['WaitRequest'];
export type WaitResult = toolboxComponents['schemas']['WaitResult'];
export type InstalledApp = toolboxComponents['schemas']['InstalledApp'];
export type SimDevice = toolboxComponents['schemas']['SimDevice'];
export type SimBootRequest = toolboxComponents['schemas']['SimBootRequest'];
export type SimBooted = toolboxComponents['schemas']['SimBooted'];

export type MachineKind = 'macos' | 'linux' | 'android-emulator' | 'real-android' | 'real-ios';
export type Dialect = 'lnrc' | 'mb-emulator' | 'mb-device';
export type ScreenTarget = 'screen' | 'simulator';
// A part of a desktop's screen, in screen points.
export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}
