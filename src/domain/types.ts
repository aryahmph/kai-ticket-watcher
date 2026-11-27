export type StationCode = 'LLG' | 'LT' | 'ME' | 'PBM' | 'KPT';

export type CorridorDirection = 'EASTBOUND' | 'WESTBOUND';

export interface StationInfo {
  code: StationCode;
  name: string;
  position: number;
}

export type WatchStatus = 'ACTIVE' | 'STOPPED' | 'EXPIRED';

export type AlertTier = 'NONE' | 'SPLIT_2LEG' | 'DIRECT';

export type AlertKind = 'DIRECT' | 'UPGRADE_DIRECT' | 'SPLIT_2LEG';

export type PollingState = 'RUNNING' | 'PAUSED';

export interface SegmentAvailability {
  origin: StationCode;
  destination: StationCode;
  departureDate: string; // YYYY-MM-DD
  available: boolean;
  trainName: string;
  departTime: string | null; // HH:mm
  arriveTime: string | null; // HH:mm
  seatsLeft: number | null; // null if sold out or exact seat count not shown ("Tersedia")
  priceRp: number | null; // e.g. 32000
  subClass: string | null; // e.g. "Ekonomi (C)"
}

export interface SplitRouteOption {
  via: StationCode;
  leg1: SegmentAvailability;
  leg2: SegmentAvailability;
  totalPriceRp: number;
  firstLegDistance: number;
  minSeatsLeft: number | null;
}

export interface WatchRouteResult {
  origin: StationCode;
  destination: StationCode;
  departureDate: string;
  tier: AlertTier;
  direct: SegmentAvailability;
  bestSplit: SplitRouteOption | null;
  splits: SplitRouteOption[];
  searchesPerformed: number;
}

export interface ManualRouteResult {
  origin: StationCode;
  destination: StationCode;
  departureDate: string;
  tier: AlertTier;
  direct: SegmentAvailability;
  bestSplit: SplitRouteOption | null;
  splits: SplitRouteOption[];
  partialSegments: SegmentAvailability[];
  searchesPerformed: number;
}

export interface WatchRow {
  id: number;
  chat_id: string;
  origin_code: StationCode;
  dest_code: StationCode;
  departure_date: string;
  status: WatchStatus;
  last_alert_tier: AlertTier;
  last_checked_at: string | null;
  created_at: string;
}

export interface SystemStateRow {
  id: number;
  polling_state: PollingState;
  consecutive_failures: number;
  pause_reason: string | null;
  paused_at: string | null;
  last_cycle_at: string | null;
  next_check_at: string | null;
}
