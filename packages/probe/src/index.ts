export { probe } from './probe.ts';
export { isPublicTarget, normalizeTarget, targetHost } from './target.ts';
export type {
  FailureReason,
  ProbeInput,
  ProbeOptions,
  ProbeResult,
  TargetType,
} from './types.ts';

export const packageName: string = '@vitals/probe';
