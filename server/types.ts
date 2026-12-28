// Shapes of the reviewed configuration the build injects (regions/*/region.json,
// deployments/production.json) and of the D1 rows the Worker reads. Only the
// fields the Worker uses are listed.

export interface ForecastPoint {id: string; name?: string; latitude: number; longitude: number; offshore?: boolean; context?: string}
export interface MarineZones {coastal: string; offshore: string; [key: string]: string}
export interface RegionStations {tide?: string; tide_name?: string; nearshore_buoy?: string; nearshore_buoy_name?: string}
export interface Region {
  id: string; name?: string; status?: string; timezone: string; species: string[];
  forecast_points: ForecastPoint[]; marine_zones: MarineZones;
  stations?: RegionStations;
  contexts?: Record<string, {marine_zones?: MarineZones; stations?: RegionStations} | undefined>;
  intelligence_feed: string; daily_feed: string; habitat_feed?: string; conditions_feed?: string;
  /** The jurisdictions/<id>.json whose rules apply (advisor_rules.jurisdiction). */
  jurisdiction_id?: string; landing_names?: string[];
  harbor: {information_url: string};
}
export interface SchedulerIdentity {repository: string; repository_id: string; owner_id: string; ref: string; workflow?: string; workflows?: string[]}
export interface Deployment {
  public_origin: string; allowed_origins: string[]; forecast_feed: string;
  // workflow: the trip check's (live-conditions.yml); workflows: every workflow allowed a job identity (TA-M1).
  scheduler: SchedulerIdentity & {workflow: string};
  fleet_scheduler?: SchedulerIdentity & {workflows: string[]};
}

/** Published feeds and upstream APIs are external JSON, not yet schema-validated (P2-02). */
export type ExternalJSON = any;

export interface TripRow {
  id: string; owner: string; region: string; point: string; species: string; date: string;
  start_hour: number; /** At or before start_hour: the next day. */ end_hour: number; /** Null: no limit set, so it is not judged. */ wind_limit: number | null; gust_limit: number | null; sea_limit: number | null; chop_limit: number | null;
  enabled: number; created_at: string; last_assessment: string | null; final_delivered_at: string | null;
  boat_name: string | null; boat_sea: number | null; boat_wind: number | null; boat_chop_period: number | null; boat_length_ft: number | null;
  launch_point: string | null; targets: string | null; plan: string | null; status: string; updated_at: string | null;
  /** How they go (web/trip-form.ts TRAVEL_MODES); null: saved without an answer. */ travel_mode: string | null;
  /** Local hour of the morning message; web/trip-form.ts morningDay says on which day. */ morning_hour: number | null;
  /** When what is watched was last changed (server/trips.ts WATCHED); null: never since it was saved. */ saved_at?: string | null;
  /** The random id of the trip's page; null until a link is asked for. */ page_id?: string | null;
  /** The terms its owner had ticked when it was saved or last changed (server/records.ts); null: none, or from before. */ terms_version?: string | null;
  /** What the page shows once the trip is over (server/trip-kept.ts), JSON; null until it has been checked while out. */ page_kept?: string | null;
}
export interface AlertEventRow {id: string; trip_id: string; owner: string; kind: string; message: string; status: string; created_at: string; delivered_at: string | null}
export interface SubscriptionRow {id: string; owner: string; endpoint: string; p256dh: string; auth: string; created_at: string}
