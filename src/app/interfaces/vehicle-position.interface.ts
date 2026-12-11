export interface VehiclePosition {
  id: string;
  latitude: number;
  longitude: number;
  bearing?: number | null;
  routeId?: string;
  routeShortName?: string;
  agencyId?: string;
  patternId?: string;
  tripId?: string;
  shapeId?: string;
  stopId?: string;
  operatorId?: string;
}
