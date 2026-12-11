import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map, of, switchMap } from 'rxjs';
import type { Arrival } from '../interfaces/arrival.interface';
import type { LineRecord } from '../interfaces/line-record.interface';
import type { Pattern } from '../interfaces/pattern.interface';
import type { Stop } from '../interfaces/stop.interface';
import type { StopRecord } from '../interfaces/stop-record.interface';
import type { VehiclePosition } from '../interfaces/vehicle-position.interface';
import type { VehicleRecord } from '../interfaces/vehicle-record.interface';

const TML_API_BASE_URL = 'https://go.tmlmobilidade.pt/hub/api/v1/WORLD';
const STOPS_URL = `${TML_API_BASE_URL}/network/stops`;
const LINES_URL = `${TML_API_BASE_URL}/network/lines`;
const PATTERNS_URL = `${TML_API_BASE_URL}/network/patterns`;
const VEHICLES_URL = `${TML_API_BASE_URL}/vehicles/positions`;
const TML_MILLISECONDS_PER_SECOND = 1_000;

interface TmlPatternRecord {
  id?: string;
  _id?: string;
  path?: Pattern['path'];
  agency_id?: string;
  color?: string;
  line_id?: string;
  route_id?: string;
  shape_id?: string;
  shape_polyline?: string;
  short_name?: string;
  headsign?: string;
  trips?: Pattern['trips'];
}

export class InvalidTransitApiResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTransitApiResponseError';
  }
}

@Injectable({ providedIn: 'root' })
export class TmlService {
  private readonly http = inject(HttpClient);

  getStops(): Observable<Stop[]> {
    return this.getRecords<StopRecord>(STOPS_URL, 'A resposta do serviço não contém uma lista de paragens.')
      .pipe(map((records) => records.flatMap((record) => {
        const id = record.id ?? record._id;
        if (id === undefined || id === null) return [];
        return [{
          id: String(id),
          name: record.long_name || record.name || record.short_name || String(id),
          latitude: Number(record.lat ?? record.latitude),
          longitude: Number(record.lon ?? record.longitude),
          municipality_name: record.municipality_name,
          locality_name: record.locality_name,
          parish_name: record.parish_name,
          line_ids: record.line_ids,
          pattern_ids: record.pattern_ids,
        }];
      })));
  }

  getLines(): Observable<LineRecord[]> {
    return this.getRecords<LineRecord>(LINES_URL, 'The line colors service returned an invalid response.')
      .pipe(map((records) => records.map((record) => ({
        ...record,
        id: record._id ?? record.id,
      }))));
  }

  getVehiclePositions(): Observable<VehiclePosition[]> {
    return this.getRecords<VehicleRecord>(VEHICLES_URL, 'O serviço devolveu posições de veículos inválidas.')
      .pipe(map(normalizeVehicleRecords));
  }

  getArrivals(stopId: string): Observable<Arrival[]> {
    const arrivalsUrl = `${TML_API_BASE_URL}/eta/by-stop/${encodeURIComponent(stopId)}`;
    return this.http.get<unknown>(arrivalsUrl).pipe(
      map((response) => this.normalizeArrivalsResponse(response)),
      switchMap((arrivals) =>
        arrivals.length
          ? of(arrivals)
          : this.http.get<unknown>(`${TML_API_BASE_URL}/eta`).pipe(
              map((response) => this.normalizeArrivalsResponse(response, stopId)),
            ),
      ),
    );
  }

  private normalizeArrivalsResponse(response: unknown, stopId?: string): Arrival[] {
    const records = Array.isArray(response)
      ? response
      : typeof response === 'object' && response !== null && 'data' in response
        ? response.data
        : null;
    if (!Array.isArray(records)) {
      throw new InvalidTransitApiResponseError('Não foi possível carregar as partidas.');
    }

    return records.flatMap((record: unknown) => {
      if (typeof record !== 'object' || record === null) return [];
      const eta = record as {
        eta_at?: unknown;
        eta_seconds?: unknown;
        stop_sequence?: unknown;
        stop_id?: unknown;
        trip_id?: unknown;
        stop_name?: unknown;
      };
      if (
        stopId !== undefined &&
        (typeof eta.stop_id !== 'string' || eta.stop_id !== stopId)
      ) {
        return [];
      }
      if (
        typeof eta.stop_sequence !== 'number' ||
        !Number.isFinite(eta.stop_sequence) ||
        typeof eta.trip_id !== 'string'
      ) {
        return [];
      }

      let estimatedUnix: number | undefined;
      if (typeof eta.eta_at === 'number' && Number.isFinite(eta.eta_at)) {
        estimatedUnix = Math.floor(
          eta.eta_at > 10_000_000_000
            ? eta.eta_at / TML_MILLISECONDS_PER_SECOND
            : eta.eta_at,
        );
      } else if (typeof eta.eta_seconds === 'number' && Number.isFinite(eta.eta_seconds)) {
        estimatedUnix = Math.floor(Date.now() / TML_MILLISECONDS_PER_SECOND) + eta.eta_seconds;
      }
      if (estimatedUnix === undefined) return [];

      const lineMatch = eta.trip_id.match(/\[([^\]]+)\]M([A-Za-z0-9]+)(?:-|$)/);
      const lineNumber = lineMatch
        ? lineMatch[2].replace(/^0+(?=\d)/, '')
        : undefined;
      const lineId = lineMatch && lineNumber
        ? `[${lineMatch[1]}]${lineNumber}`
        : undefined;
      const estimatedIso = new Date(estimatedUnix * TML_MILLISECONDS_PER_SECOND).toISOString();
      return [{
        trip_id: eta.trip_id,
        stop_id: typeof eta.stop_id === 'string' ? eta.stop_id : undefined,
        line_id: lineId,
        headsign: undefined,
        stop_sequence: eta.stop_sequence,
        estimated_arrival_unix: estimatedUnix,
        estimated_arrival: estimatedIso,
      }];
    });
  }

  getTripArrivals(tripId: string): Observable<Arrival[]> {
    return this.http
      .get<unknown>(
        `${TML_API_BASE_URL}/eta/by-trip/${encodeURIComponent(tripId)}`,
      )
      .pipe(map((response) => this.normalizeArrivalsResponse(response)));
  }

  getShape(shapeId: string): Observable<string> {
    return this.http
      .get<unknown>(
        `${TML_API_BASE_URL}/network/shapes/${encodeURIComponent(shapeId)}`,
      )
      .pipe(
        map((response) => {
          const data = typeof response === 'object' && response !== null && 'data' in response
            ? response.data
            : null;
          if (
            typeof data !== 'object' ||
            data === null ||
            !('encoded_polyline' in data) ||
            typeof data.encoded_polyline !== 'string'
          ) {
            throw new InvalidTransitApiResponseError(
              'Não foi possível carregar a forma da viagem.',
            );
          }
          return data.encoded_polyline;
        }),
      );
  }

  getPattern(patternId: string): Observable<Pattern> {
    const patternUrl = patternId.startsWith('[')
      ? `${PATTERNS_URL}/${encodeURIComponent(patternId)}`
      : `${PATTERNS_URL}`;
    return this.getRecords<TmlPatternRecord>(
      patternUrl,
      'Não foi possível carregar o padrão das partidas.',
    ).pipe(
      map((patterns) => {
        const patternRecord = patterns.find((pattern) =>
          pattern._id
            ? pattern._id === patternId || pattern._id.endsWith(`]${patternId}`)
            : pattern.id === patternId,
        ) ?? (patternId.startsWith('[') ? patterns[0] : undefined);
        const pattern: Pattern | undefined = patternRecord
          ? {
              id: (patternRecord.id ?? patternRecord._id ?? '').replace(/^\[[^\]]+\]/, ''),
              path: patternRecord.path ?? [],
              agency_id: patternRecord.agency_id,
              color: patternRecord.color,
              line_id: patternRecord.line_id,
              route_id: patternRecord.route_id,
              shape_id: patternRecord.shape_id,
              shape_polyline: patternRecord.shape_polyline,
              short_name: patternRecord.short_name,
              headsign: patternRecord.headsign,
              trips: patternRecord.trips,
            }
          : undefined;
        if (
          !pattern ||
          pattern.id !== patternId.replace(/^\[[^\]]+\]/, '') ||
          !Array.isArray(pattern.path) ||
          pattern.path.length === 0 ||
          !pattern.path.every(
            (stop) =>
              typeof stop === 'object' &&
              stop !== null &&
              typeof stop.stop_id === 'string' &&
              typeof stop.stop_sequence === 'number' &&
              Number.isFinite(stop.stop_sequence),
          )
        ) {
          throw new InvalidTransitApiResponseError(
            'O padrão devolvido não contém a sequência de paragens.',
          );
        }
        return pattern;
      }),
    );
  }

  private getRecords<T>(url: string, errorMessage: string): Observable<T[]> {
    return this.http.get<unknown>(url).pipe(
      map((response) => {
        const records = Array.isArray(response)
          ? response
          : typeof response === 'object' && response !== null && 'data' in response
            ? response.data
            : null;
        if (!Array.isArray(records)) {
          throw new InvalidTransitApiResponseError(errorMessage);
        }
        return records as T[];
      }),
    );
  }
}

export function normalizeVehicleRecords(records: VehicleRecord[]): VehiclePosition[] {
  return records.flatMap((record) => {
    const id = record.vehicle_id ?? record.id ?? record._id;
    const latitude = record.latitude ?? record.lat;
    const longitude = record.longitude ?? record.lon;
    if (
      !id ||
      typeof latitude !== 'number' ||
      !Number.isFinite(latitude) ||
      typeof longitude !== 'number' ||
      !Number.isFinite(longitude)
    ) {
      return [];
    }

    const position: VehiclePosition = {
      id,
      latitude,
      longitude,
      routeId: record.route_id ?? undefined,
      stopId: record.stop_id ?? undefined,
      agencyId: record.agency_id ?? undefined,
      patternId: record.pattern_id ?? undefined,
      tripId: record.trip_id ?? undefined,
      shapeId: record.shape_id ?? undefined,
    };
    if (typeof record.route_short_name === 'string' && record.route_short_name.trim()) {
      position.routeShortName = record.route_short_name.trim();
    }
    if (typeof record.bearing === 'number' && Number.isFinite(record.bearing)) {
      position.bearing = ((record.bearing % 360) + 360) % 360;
    }
    return [position];
  });
}
