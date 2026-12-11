import type { PatternStop } from './pattern-stop.interface';

export interface Pattern {
  id: string;
  path: PatternStop[];
  agency_id?: string;
  color?: string;
  line_id?: string;
  route_id?: string;
  shape_id?: string;
  shape_polyline?: string;
  short_name?: string;
  headsign?: string;
  trips?: PatternTrip[];
}

export interface PatternTrip {
  schedule: PatternScheduleEntry[];
  valid_on?: number[];
  trip_ids?: string[];
}

export interface PatternScheduleEntry {
  stop_id: string;
  stop_sequence: number;
  arrival_time?: string;
  arrival_time_24h?: string;
}
