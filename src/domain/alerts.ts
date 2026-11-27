import type { AlertKind, AlertTier } from './types.ts';

export interface AlertDecision {
  shouldAlert: boolean;
  alertKind: AlertKind | null;
  nextTier: AlertTier;
}

/**
 * Anti-Spam Alert State Machine (PRD Section 5):
 * 1. First match found (NONE -> DIRECT or SPLIT_2LEG): Alert immediately.
 * 2. Same status next check (DIRECT -> DIRECT, SPLIT_2LEG -> SPLIT_2LEG): Stay silent.
 * 3. Upgrade (SPLIT_2LEG -> DIRECT): Send upgrade alert!
 * 4. Downgrade (DIRECT -> SPLIT_2LEG): Stay silent, track SPLIT_2LEG so a later
 *    reopen of DIRECT alerts again.
 * 5. Sold out (ANY -> NONE): Stay silent and reset to NONE so if tickets reopen
 *    later, it alerts again.
 */
export function evaluateAlertDecision(
  previousTier: AlertTier,
  currentTier: AlertTier,
): AlertDecision {
  if (currentTier === 'NONE') {
    return {
      shouldAlert: false,
      alertKind: null,
      nextTier: 'NONE',
    };
  }

  if (currentTier === 'DIRECT') {
    if (previousTier === 'NONE') {
      return {
        shouldAlert: true,
        alertKind: 'DIRECT',
        nextTier: 'DIRECT',
      };
    }
    if (previousTier === 'SPLIT_2LEG') {
      return {
        shouldAlert: true,
        alertKind: 'UPGRADE_DIRECT',
        nextTier: 'DIRECT',
      };
    }
    return {
      shouldAlert: false,
      alertKind: null,
      nextTier: 'DIRECT',
    };
  }

  // currentTier === 'SPLIT_2LEG'
  if (previousTier === 'NONE') {
    return {
      shouldAlert: true,
      alertKind: 'SPLIT_2LEG',
      nextTier: 'SPLIT_2LEG',
    };
  }

  return {
    shouldAlert: false,
    alertKind: null,
    nextTier: 'SPLIT_2LEG',
  };
}
