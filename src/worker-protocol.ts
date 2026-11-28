import type { ManualRouteResult } from './domain/types.ts';

export const WORKER_JSON_PREFIX = '__KAI_WORKER_JSON__:';

export type WorkerManualResponse =
  | { ok: true; result: ManualRouteResult }
  | { ok: false; error: string };
