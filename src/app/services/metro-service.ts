import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, forkJoin, map, of, shareReplay, switchMap } from 'rxjs';
import type { Arrival } from '../interfaces/arrival.interface';
import type { LineRecord } from '../interfaces/line-record.interface';
import type { OperatorService } from '../interfaces/operator-service.interface';
import type { Pattern } from '../interfaces/pattern.interface';
import type { Stop } from '../interfaces/stop.interface';
import type { VehiclePosition } from '../interfaces/vehicle-position.interface';

const STOPS_URL = '/api/metro/stops';
const DESTINATIONS_URL = '/api/metro/destinations';

type MetroRecord = Record<string, unknown>;

@Injectable({ providedIn: 'root' })
export class MetroService implements OperatorService {
  private readonly http = inject(HttpClient);
  private destinations$?: Observable<Map<string, string>>;

  getStops(): Observable<Stop[]> {
    return forkJoin({
      response: this.http.get<unknown>(STOPS_URL),
      destinations: this.getDestinations(),
    }).pipe(map(({ response }) => normalizeMetroStops(response)));
  }

  getLines(): Observable<LineRecord[]> {
    return of([]);
  }

  getVehiclePositions(): Observable<VehiclePosition[]> {
    return of([]);
  }

  getArrivals(stopId: string): Observable<Arrival[]> {
    return this.getDestinations().pipe(
      switchMap((destinations) =>
        this.http
          .get<unknown>(`/api/metro/stations/${encodeURIComponent(stopId)}/arrivals`)
          .pipe(map((response) => normalizeMetroArrivals(response, destinations, Date.now()))),
      ),
    );
  }

  getPattern(patternId: string): Observable<Pattern> {
    return of({ id: patternId, path: [] });
  }

  private getDestinations(): Observable<Map<string, string>> {
    if (!this.destinations$) {
      this.destinations$ = this.http
        .get<unknown>(DESTINATIONS_URL)
        .pipe(map(normalizeMetroDestinations), shareReplay({ bufferSize: 1, refCount: false }));
    }
    return this.destinations$;
  }
}

function isRecord(value: unknown): value is MetroRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getText(record: MetroRecord, keys: string[]): string | undefined {
  const value = keys.map((key) => record[key]).find((item) => item !== undefined && item !== null);
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

function parseCoordinate(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) {
    return undefined;
  }
  const coordinate = Number(value);
  return Number.isFinite(coordinate) ? coordinate : undefined;
}

function getRecords(response: unknown, description: string): MetroRecord[] {
  const records = Array.isArray(response)
    ? response
    : isRecord(response)
      ? (response['resposta'] ?? response['data'] ?? response['estacoes'] ?? response['items'])
      : null;
  if (!Array.isArray(records) || !records.every(isRecord)) {
    throw new Error(`The Metro ${description} service returned an invalid response.`);
  }
  return records;
}

function normalizeMetroStops(response: unknown): Stop[] {
  return getRecords(response, 'stations').flatMap((record): Stop[] => {
    const id = getText(record, [
      'id',
      'codEstacao',
      'codigoEstacao',
      'idEstacao',
      'stationId',
      'stationCode',
      'code',
      'stop_id',
    ]);
    const latitude = parseCoordinate(record['latitude'] ?? record['lat'] ?? record['stop_lat']);
    const longitude = parseCoordinate(
      record['longitude'] ?? record['lon'] ?? record['lng'] ?? record['stop_lon'],
    );
    if (
      !id ||
      latitude === undefined ||
      longitude === undefined ||
      Math.abs(latitude) > 90 ||
      Math.abs(longitude) > 180
    ) {
      return [];
    }

    return [
      {
        id,
        name:
          getText(record, [
            'nomeEstacao',
            'nome',
            'name',
            'stationName',
            'designation',
            'stop_name',
          ]) ?? id,
        latitude,
        longitude,
      },
    ];
  });
}

function normalizeMetroDestinations(response: unknown): Map<string, string> {
  const destinations = new Map<string, string>();
  for (const record of getRecords(response, 'destinations')) {
    const id = getText(record, [
      'id_destino',
      'id',
      'idDestino',
      'codigoDestino',
      'codDestino',
      'codigo',
    ]);
    const name = getText(record, [
      'nome_destino',
      'nome',
      'nomeDestino',
      'descricao',
      'descricaoDestino',
      'designacao',
      'name',
    ]);
    if (id && name) destinations.set(id, name);
  }
  return destinations;
}

function normalizeMetroArrivals(
  response: unknown,
  destinations: Map<string, string>,
  now: number,
): Arrival[] {
  return getRecords(response, 'waiting times').flatMap((record) => {
    const destinationId = getText(record, ['destino']);
    if (!destinationId) return [];

    const headsign = destinations.get(destinationId) ?? destinationId;
    return [1, 2, 3].flatMap((sequence): Arrival[] => {
      const waitSeconds = parseWaitSeconds(record[`tempoChegada${sequence}`]);
      if (waitSeconds === undefined) return [];

      const timestamp = Math.floor(now / 1000 + waitSeconds);
      return [
        {
          headsign,
          estimated_arrival: new Date(timestamp * 1000).toISOString(),
          estimated_arrival_unix: timestamp,
        },
      ];
    });
  });
}

function parseWaitSeconds(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : undefined;
}
