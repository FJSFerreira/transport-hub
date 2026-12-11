export interface VehicleRecord {
  id?: string;
  _id?: string;
  vehicle_id?: string;
  agency_id?: string;
  pattern_id?: string;
  trip_id?: string;
  shape_id?: string;
  lat?: number | null;
  lon?: number | null;
  latitude?: number | null;
  longitude?: number | null;
  bearing?: number | null;
  route_id?: string | null;
  route_short_name?: string | null;
  stop_id?: string | null;
}
