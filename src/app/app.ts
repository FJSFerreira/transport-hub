import { Component, OnDestroy, computed, effect, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription, forkJoin, map, of, switchMap } from 'rxjs';
import * as L from 'leaflet';
import 'leaflet.markercluster';
import type { Arrival } from './interfaces/arrival.interface';
import type { Coordinates } from './interfaces/coordinates.interface';
import type { Departure } from './interfaces/departure.interface';
import type { LineRecord } from './interfaces/line-record.interface';
import type { LineStyle } from './interfaces/line-style.interface';
import type { Pattern } from './interfaces/pattern.interface';
import type { Stop } from './interfaces/stop.interface';
import type { VehicleLineDetails } from './interfaces/vehicle-line-details.interface';
import type { VehiclePosition } from './interfaces/vehicle-position.interface';
import {
  getOperatorLineStyle,
  getStopMarkerBackground,
  getStopMarkerForeground,
  OPERATOR_CONFIGS,
} from './operator-config';
import { InvalidTransitApiResponseError } from './services/cmet-service';
import { SearchToolbarComponent } from './components/search-toolbar.component';
import { MapViewComponent } from './components/map-view.component';
import { DeparturesPanelComponent } from './components/departures-panel.component';
import { StopsListComponent } from './components/stops-list.component';
import { StatePanelComponent } from './components/state-panel.component';

const VEHICLE_REFRESH_INTERVAL = 60_000;
const ARRIVALS_REFRESH_INTERVAL = 60_000;
const VEHICLE_MIN_ZOOM = 15;
const INITIAL_MAP_CENTER = { latitude: 38.7223, longitude: -9.1393 };
let preservedMapView: { latitude: number; longitude: number; zoom: number } | null = null;
const DEFAULT_LINE_STYLE: LineStyle = {
  backgroundColor: '#edf4ef',
  color: '#2f7650',
};

export interface VehicleStopDetail {
  stopId: string;
  name: string;
  stopSequence: number;
  estimatedUnix?: number;
  scheduledUnix?: number;
}

export function decodeTmlPolyline(encoded: string): [number, number][] {
  let index = 0;
  let latitude = 0;
  let longitude = 0;
  const coordinates: [number, number][] = [];
  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    latitude += (result & 1) ? ~(result >> 1) : result >> 1;
    result = 0;
    shift = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    longitude += (result & 1) ? ~(result >> 1) : result >> 1;
    coordinates.push([latitude / 1e6, longitude / 1e6]);
  }
  return coordinates;
}
export { normalizeVehicleRecords } from './services/cmet-service';
export type { Arrival } from './interfaces/arrival.interface';
export type { LineStyle } from './interfaces/line-style.interface';
export type { Stop } from './interfaces/stop.interface';
export type { VehiclePosition } from './interfaces/vehicle-position.interface';

export function vehicleBearingArrowHtml(
  bearing: number | null | undefined,
  backgroundColor: string,
): string {
  if (typeof bearing !== 'number' || !Number.isFinite(bearing)) return '';
  return `<path
    d="M24 2 18 13l6-3 6 3L24 2Z"
    transform="rotate(${bearing} 24 24)"
    style="fill:#fff;stroke:${backgroundColor}"
  />`;
}

export function mergeOperatorStops(
  results: { operatorId: string; stops: Stop[] }[],
): Stop[] {
  const mergedStops = new Map<string, Stop>();

  for (const { operatorId, stops } of results) {
    for (const stop of stops) {
      const existing = mergedStops.get(stop.id);
      mergedStops.set(stop.id, {
        ...(existing ?? stop),
        line_ids: [...new Set([...(existing?.line_ids ?? []), ...(stop.line_ids ?? [])])],
        operatorIds: [
          ...new Set([...(existing?.operatorIds ?? []), ...(stop.operatorIds ?? []), operatorId]),
        ],
      });
    }
  }

  return [...mergedStops.values()];
}

export function distanceBetweenCoordinates(
  latitudeA: number,
  longitudeA: number,
  latitudeB: number,
  longitudeB: number,
): number {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const latitudeDelta = radians(latitudeB - latitudeA);
  const longitudeDelta = radians(longitudeB - longitudeA);
  const haversine =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(latitudeA)) *
      Math.cos(radians(latitudeB)) *
      Math.sin(longitudeDelta / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

export function selectUpcomingArrivals(
  arrivals: Arrival[],
  now: number,
  windowSeconds = 24 * 60 * 60,
): { arrival: Arrival; timestamp: number }[] {
  const until = now + windowSeconds;
  const future = arrivals
    .map((arrival) => {
      const estimate = arrival.estimated_arrival_unix;
      const scheduled = arrival.scheduled_arrival_unix;
      const estimateIsFuture = typeof estimate === 'number' && estimate >= now;
      const timestamp = estimateIsFuture
        ? estimate
        : typeof scheduled === 'number'
          ? scheduled
          : null;
      return { arrival, timestamp };
    })
    .filter(
      (item): item is { arrival: Arrival; timestamp: number } =>
        item.timestamp !== null && item.timestamp >= now && item.timestamp <= until,
    )
    .sort((a, b) => a.timestamp - b.timestamp);

  return future;
}

function normalizePatternId(patternId: string): string {
  return patternId.replace(/^\[[^\]]+\]/, '');
}

export function isPatternTerminatingAtStop(
  pattern: Pattern,
  stop: Stop,
  stopSequence?: number | null,
): boolean {
  if (pattern.path.length === 0) return false;
  const finalStop = pattern.path.reduce((last, candidate) =>
    candidate.stop_sequence > last.stop_sequence ? candidate : last,
  );
  if (finalStop.stop_id !== stop.id) return false;

  const stopOccurrences = pattern.path.filter((candidate) => candidate.stop_id === stop.id);
  if (stopOccurrences.length === 1) return true;
  return typeof stopSequence === 'number' && stopSequence === finalStop.stop_sequence;
}

export function buildScheduledArrivals(
  patterns: Pattern[],
  stop: Stop,
  now: number,
): Arrival[] {
  const lisbonParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Lisbon',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(now * 1000));
  const datePart = (type: string) =>
    Number(lisbonParts.find((part) => part.type === type)?.value);
  const year = datePart('year');
  const month = datePart('month');
  const day = datePart('day');
  const operationalDateNumbers: number[] = [];
  for (let offset = -1; offset <= 1; offset++) {
    const date = new Date(Date.UTC(year, month - 1, day + offset));
    operationalDateNumbers.push(
      date.getUTCFullYear() * 10_000 +
      (date.getUTCMonth() + 1) * 100 +
      date.getUTCDate(),
    );
  }

  const toUnix = (
    operationalYear: number,
    operationalMonth: number,
    operationalDay: number,
    hour: number,
    minute: number,
    second: number,
  ) => {
    const extraDay = Math.floor(hour / 24);
    const localHour = hour % 24;
    const guessDate = new Date(
      Date.UTC(operationalYear, operationalMonth - 1, operationalDay + extraDay, localHour, minute, second),
    );
    let guess = guessDate.getTime();
    for (let iteration = 0; iteration < 2; iteration++) {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Lisbon',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(new Date(guess));
      const value = (type: string) =>
        Number(parts.find((part) => part.type === type)?.value);
      const representedAsUtc = Date.UTC(
        value('year'),
        value('month') - 1,
        value('day'),
        value('hour'),
        value('minute'),
        value('second'),
      );
      const offset = guess - representedAsUtc;
      guess -= offset;
    }
    return Math.floor(guess / 1000);
  };

  const arrivals: Arrival[] = [];
  const arrivalKeys = new Set<string>();
  for (const pattern of patterns) {
    for (const trip of pattern.trips ?? []) {
      for (const entry of trip.schedule ?? []) {
        if (entry.stop_id !== stop.id) continue;
        if (isPatternTerminatingAtStop(pattern, stop, entry.stop_sequence)) continue;
        const time = entry.arrival_time_24h || entry.arrival_time;
        if (!time) continue;
        const match = time.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
        if (!match) continue;
        const lineId = pattern.line_id
          ? pattern.short_name || pattern.line_id
          : pattern.short_name;
        for (const operationalDate of operationalDateNumbers) {
          if (trip.valid_on && !trip.valid_on.includes(operationalDate)) continue;
          const operationalYear = Math.floor(operationalDate / 10_000);
          const operationalMonth = Math.floor((operationalDate % 10_000) / 100);
          const operationalDay = operationalDate % 100;
          const timestamp = toUnix(
            operationalYear,
            operationalMonth,
            operationalDay,
            Number(match[1]),
            Number(match[2]),
            Number(match[3] ?? 0),
          );
          if (timestamp < now || timestamp > now + 24 * 60 * 60) continue;
          const key = `${lineId ?? ''}:${timestamp}:${entry.stop_sequence}`;
          if (arrivalKeys.has(key)) continue;
          arrivalKeys.add(key);
          arrivals.push({
            line_id: lineId,
            headsign: pattern.headsign,
            pattern_id: pattern.id
                ? pattern.id.startsWith('[')
                  ? pattern.id
                  : pattern.agency_id
                    ? `[${pattern.agency_id}]${pattern.id}`
                    : pattern.id
              : null,
            stop_sequence: entry.stop_sequence,
            scheduled_arrival: new Date(timestamp * 1000).toISOString(),
            scheduled_arrival_unix: timestamp,
          });
        }
      }
    }
  }
  return arrivals;
}

export function enrichTmlArrivalsFromPatterns(
  arrivals: Arrival[],
  patterns: Pattern[],
): Arrival[] {
  return arrivals.map((arrival) => {
    if (!arrival.trip_id) return arrival;
    const tripPattern = patterns.find((candidate) =>
      candidate.trips?.some((trip) => trip.trip_ids?.includes(arrival.trip_id ?? '')),
    );
    if (tripPattern) {
      return {
        ...arrival,
        line_id: tripPattern.short_name || tripPattern.line_id || arrival.line_id,
        pattern_id: tripPattern.agency_id
          ? `[${tripPattern.agency_id}]${tripPattern.id}`
          : tripPattern.id,
        headsign: tripPattern.headsign,
      };
    }
    const operationalRoute = arrival.trip_id.match(/_\d{8}_([^_]+)_/)?.[1];
    if (!operationalRoute) return arrival;

    const pattern = patterns.find((candidate) => {
      if (!candidate.route_id) return false;
      const routeId = candidate.route_id.replace(/^\[[^\]]+\]/, '');
      return routeId === operationalRoute || routeId.startsWith(`${operationalRoute}_`);
    });
    if (!pattern) return arrival;

    return {
      ...arrival,
      line_id: pattern.short_name || pattern.line_id || arrival.line_id,
      pattern_id: pattern.agency_id
        ? `[${pattern.agency_id}]${pattern.id}`
        : pattern.id,
      headsign: pattern.headsign,
    };
  });
}

export function mergeEtaWithSchedule(etaArrivals: Arrival[], scheduledArrivals: Arrival[]): Arrival[] {
  const normalizedLine = (arrival: Arrival) =>
    arrival.line_id?.replace(/^\[[^\]]+\]/, '').replace(/_\d+$/, '') ?? '';
  const merged = etaArrivals.map((arrival) => ({ ...arrival }));
  const remainingScheduled: Arrival[] = [];

  for (const scheduled of scheduledArrivals) {
    const line = normalizedLine(scheduled);
    const scheduledTime = scheduled.scheduled_arrival_unix;
    if (typeof scheduledTime !== 'number') continue;
    const etaIndex = merged.findIndex((eta) => {
      const etaTime = eta.estimated_arrival_unix;
      const sameTime = typeof etaTime === 'number' &&
        Math.abs(etaTime - scheduledTime) <= 15 * 60;
      if (!sameTime) return false;
      const sameLine = normalizedLine(eta) === line;
      const sameStopSequence =
        eta.stop_sequence !== null &&
        eta.stop_sequence !== undefined &&
        scheduled.stop_sequence !== null &&
        scheduled.stop_sequence !== undefined &&
        eta.stop_sequence === scheduled.stop_sequence;
      return sameLine || sameStopSequence;
    });
    if (etaIndex >= 0) {
      merged[etaIndex] = {
        ...merged[etaIndex],
        line_id: scheduled.line_id ?? merged[etaIndex].line_id,
        scheduled_arrival: scheduled.scheduled_arrival,
        scheduled_arrival_unix: scheduledTime,
        headsign: merged[etaIndex].headsign ?? scheduled.headsign,
        pattern_id: merged[etaIndex].pattern_id ?? scheduled.pattern_id,
      };
    } else {
      remainingScheduled.push(scheduled);
    }
  }

  return [...merged, ...remainingScheduled];
}

export function isTerminatingAtStop(
  arrival: Arrival,
  pattern: Pattern,
  stop: Stop,
): boolean {
  if (
    !arrival.pattern_id ||
    normalizePatternId(arrival.pattern_id) !== pattern.id ||
    pattern.path.length === 0
  ) {
    return false;
  }
  return isPatternTerminatingAtStop(pattern, stop, arrival.stop_sequence);
}

@Component({
  imports: [
    SearchToolbarComponent,
    MapViewComponent,
    DeparturesPanelComponent,
    StopsListComponent,
    StatePanelComponent,
  ],
  selector: 'app-stops-page',
  templateUrl: './app.html',
  styles: ':host { display: block; height: 100dvh; overflow: hidden; }',
  styleUrl: './app.css',
})
export class App implements OnDestroy {
  private readonly operatorServices = OPERATOR_CONFIGS.map(({ id, service }) => ({
    id,
    service: inject(service),
  }));
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private map?: L.Map;
  private markerLayer?: L.MarkerClusterGroup;
  private vehicleLayer?: L.MarkerClusterGroup;
  private readonly markers = new Map<string, L.Marker>();
  private readonly vehicleMarkers = new Map<string, L.Marker>();
  private readonly vehiclePositions = new Map<string, VehiclePosition>();
  private readonly vehicleLinesByRoute = new Map<string, VehicleLineDetails>();
  private locationMarker?: L.CircleMarker;
  private markerUpdateTimer?: ReturnType<typeof setTimeout>;
  private arrivalsRequest?: Subscription;
  private arrivalsRefreshTimer?: ReturnType<typeof setInterval>;
  private vehicleRequest?: Subscription;
  private vehicleRefreshTimer?: ReturnType<typeof setInterval>;
  private routeSubscription?: Subscription;
  private routeStopId: string | null = null;
  private routeVehicleId: string | null = null;
  private vehicleShapeLayer?: L.Polyline;
  readonly selectedVehicle = signal<VehiclePosition | null>(null);
  readonly vehicleStops = signal<VehicleStopDetail[]>([]);
  readonly vehicleDetailsLoading = signal(false);
  private mapFocusFrame?: number;
  private lastMapCenter = { ...INITIAL_MAP_CENTER };
  private locationRequested = false;
  private initialMapLocationRequested = false;

  readonly stops = signal<Stop[]>([]);
  readonly lineStyles = signal<ReadonlyMap<string, LineStyle>>(new Map());
  readonly loading = signal(true);
  readonly error = signal('');
  readonly search = signal('');
  readonly view = signal<'map' | 'list'>('map');
  readonly stopsVisible = signal(true);
  readonly vehiclesVisible = signal(true);
  readonly visibleStopCount = signal(40);
  readonly stopBatchSize = 40;
  readonly distanceOrigin = signal<Coordinates>({
    ...INITIAL_MAP_CENTER,
    label: 'Centro do mapa',
  });
  readonly locating = signal(false);
  readonly locationError = signal('');
  readonly vehicleError = signal('');
  readonly selectedStop = signal<Stop | null>(null);
  readonly departures = signal<Departure[]>([]);
  readonly arrivalsLoading = signal(false);
  readonly arrivalsError = signal('');
  readonly filteredStops = computed(() => {
    const query = this.search().trim().toLocaleLowerCase('pt-PT');
    if (!query) return this.stops();

    return this.stops().filter((stop) =>
      [
        stop.id,
        stop.name,
        stop.municipality_name,
        stop.locality_name,
        stop.parish_name,
        ...(stop.line_ids ?? []),
      ]
        .filter((value): value is string => Boolean(value))
        .some((value) => value.toLocaleLowerCase('pt-PT').includes(query)),
    );
  });
  readonly distanceSortedStops = computed(() => {
    const origin = this.distanceOrigin();
    return this.filteredStops()
      .map((stop, index) => ({
        stop,
        index,
        distance: this.distanceToStop(stop, origin),
      }))
      .sort((a, b) => a.distance - b.distance || a.index - b.index)
      .map(({ stop }) => stop);
  });
  readonly visibleStops = computed(() => {
    return this.distanceSortedStops().slice(0, this.visibleStopCount());
  });

  constructor() {
    this.routeSubscription = this.route.paramMap.subscribe((params) => {
      this.routeStopId = params.get('stop') ?? params.get('stopId');
      this.routeVehicleId = params.get('vehicle') ?? params.get('vehicleId');
      const routeView = params.get('view');
      if (routeView === 'map' || routeView === 'list') {
        this.applyRouteView(routeView);
      }
      this.syncSelectedStop();
      this.syncSelectedVehicle();
    });

    effect((onCleanup) => {
      const stops = this.filteredStops();
      if (!this.markerLayer) return;

      this.markerUpdateTimer = setTimeout(() => this.renderMarkers(stops), 180);
      onCleanup(() => clearTimeout(this.markerUpdateTimer));
    });

    this.loadStops();
    this.loadLines();
  }

  private loadLines(): void {
    forkJoin(
      this.operatorServices.map(({ id, service }) =>
        service.getLines().pipe(map((records) => ({ operatorId: id, records }))),
      ),
    ).subscribe({
      next: (operatorLines) => {
        const styles = new Map<string, LineStyle>();
        this.vehicleLinesByRoute.clear();
        for (const { operatorId, records } of operatorLines) {
          for (const line of records) {
            const style = this.toLineStyle(line);
            if (style) {
              if (line.agency_id) {
                for (const key of [line.id, line.short_name]) {
                  if (key !== undefined && key !== null) {
                    styles.set(
                      this.operatorAgencyLineStyleKey(operatorId, line.agency_id, String(key)),
                      style,
                    );
                  }
                }
              }
              for (const key of [line.id, line.short_name]) {
                if (key !== undefined && key !== null) {
                  styles.set(this.operatorLineStyleKey(operatorId, String(key)), style);
                }
              }
            }

            const lineNumber =
              line.short_name || (line.id !== undefined ? String(line.id) : '');
            if (!lineNumber) continue;
            for (const routeId of line.route_ids ?? []) {
              this.vehicleLinesByRoute.set(this.vehicleRouteKey(operatorId, routeId), {
                lineNumber,
              });
            }
          }
        }
        this.lineStyles.set(styles);
        this.updateAllVehicleMarkers();
      },
      error: (error) => console.error('Could not load line colors.', error),
    });
  }

  private toLineStyle(line: LineRecord): LineStyle | null {
    const isHexColor = (value: string | undefined): value is string =>
      value !== undefined && /^#[\da-f]{3,8}$/i.test(value);
    if (!isHexColor(line.color) || !isHexColor(line.text_color)) return null;

    return { backgroundColor: line.color, color: line.text_color };
  }

  private loadStops(): void {
    this.loading.set(true);
    this.error.set('');
    forkJoin(
      this.operatorServices.map(({ id, service }) =>
        service.getStops().pipe(map((stops) => ({ operatorId: id, stops }))),
      ),
    )
      .pipe(map(mergeOperatorStops))
      .subscribe({
        next: (stops) => {
          this.stops.set(stops);
          this.loading.set(false);
          this.syncSelectedStop();
          setTimeout(() => {
            this.initializeMap();
            if (
              !this.initialMapLocationRequested &&
              this.view() === 'map' &&
              !this.routeStopId &&
              !preservedMapView
            ) {
              this.initialMapLocationRequested = true;
              this.centerOnCurrentLocation();
            }
          });
        },
        error: (error: unknown) => {
          this.error.set(
            error instanceof InvalidTransitApiResponseError
              ? error.message
              : 'Não foi possível carregar as paragens. Tente novamente.',
          );
          this.loading.set(false);
        },
      });
  }

  retry(): void {
    this.loadStops();
  }

  private initializeMap(): void {
    if (this.map) return;
    const container = document.getElementById('stops-map');
    if (!container || !container.clientWidth || !container.clientHeight) return;

    const initialCenter = preservedMapView
      ? [preservedMapView.latitude, preservedMapView.longitude] as [number, number]
      : [INITIAL_MAP_CENTER.latitude, INITIAL_MAP_CENTER.longitude] as [number, number];
    const initialZoom = preservedMapView?.zoom ?? 10;
    this.map = L.map(container, { zoomControl: false }).setView(initialCenter, initialZoom);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      maxZoom: 19,
    }).addTo(this.map);
    L.control.zoom({ position: 'bottomright' }).addTo(this.map);
    this.map.on('moveend', () => {
      const center = this.map?.getCenter();
      if (center) {
        this.lastMapCenter = { latitude: center.lat, longitude: center.lng };
        preservedMapView = {
          latitude: center.lat,
          longitude: center.lng,
          zoom: this.map?.getZoom() ?? 10,
        };
      }
    });
    this.map.on('zoomend', () => this.updateVehicleLayerVisibility());
    this.markerLayer = L.markerClusterGroup({
      chunkedLoading: true,
      maxClusterRadius: 54,
      showCoverageOnHover: false,
      iconCreateFunction: (cluster) => {
        const operatorIds = [
          ...new Set(
            cluster
              .getAllChildMarkers()
              .flatMap((marker) => {
                const stopMarkerOptions = marker.options as L.MarkerOptions & {
                  stopOperatorIds?: readonly string[];
                };
                return stopMarkerOptions.stopOperatorIds ?? [];
              }),
          ),
        ];
        const backgroundColor =
          getStopMarkerBackground(operatorIds) ?? 'rgb(255, 221, 0)';
        const foregroundColor = getStopMarkerForeground(operatorIds) ?? 'black';
        const count = cluster.getChildCount();
        const sizeClass =
          count < 10 ? 'marker-cluster-small'
            : count < 100 ? 'marker-cluster-medium'
              : 'marker-cluster-large';
        return L.divIcon({
          className: `marker-cluster ${sizeClass}`,
          html: `<div style="--stop-marker-background: ${backgroundColor}; --stop-marker-foreground: ${foregroundColor}"><span>${count}</span></div>`,
          iconSize: L.point(40, 40),
        });
      },
    });
    if (this.stopsVisible()) this.markerLayer.addTo(this.map);
    this.vehicleLayer = L.markerClusterGroup({
      chunkedLoading: true,
      maxClusterRadius: 54,
      showCoverageOnHover: false,
    });
    this.updateVehicleLayerVisibility();
    this.renderMarkers(this.filteredStops());
    this.startVehicleUpdates();
  }

  setStopsVisible(visible: boolean): void {
    this.stopsVisible.set(visible);
    if (!this.map || !this.markerLayer) return;
    if (visible) this.markerLayer.addTo(this.map);
    else this.map.removeLayer(this.markerLayer);
  }

  setVehiclesVisible(visible: boolean): void {
    this.vehiclesVisible.set(visible);
    this.updateVehicleLayerVisibility();
  }

  private updateVehicleLayerVisibility(): void {
    const map = this.map;
    const vehicleLayer = this.vehicleLayer;
    if (!map || !vehicleLayer) return;
    const shouldShow = this.vehiclesVisible() && map.getZoom() >= VEHICLE_MIN_ZOOM;
    if (shouldShow) vehicleLayer.addTo(map);
    else if (map.hasLayer(vehicleLayer)) map.removeLayer(vehicleLayer);
  }

  ngOnDestroy(): void {
    clearTimeout(this.markerUpdateTimer);
    this.stopArrivalsUpdates();
    this.arrivalsRequest?.unsubscribe();
    if (this.mapFocusFrame !== undefined) {
      cancelAnimationFrame(this.mapFocusFrame);
    }
    this.routeSubscription?.unsubscribe();
    this.stopVehicleUpdates();
    this.map?.remove();
  }

  private startVehicleUpdates(): void {
    this.refreshVehiclePositions();
    this.vehicleRefreshTimer = setInterval(
      () => this.refreshVehiclePositions(),
      VEHICLE_REFRESH_INTERVAL,
    );
  }

  private stopVehicleUpdates(): void {
    if (this.vehicleRefreshTimer) clearInterval(this.vehicleRefreshTimer);
    this.vehicleRefreshTimer = undefined;
    this.vehicleRequest?.unsubscribe();
    this.vehicleRequest = undefined;
  }

  private refreshVehiclePositions(): void {
    if (!this.vehicleLayer) return;
    this.vehicleRequest?.unsubscribe();
    this.vehicleRequest = forkJoin(
      this.operatorServices.map(({ id, service }) =>
        service.getVehiclePositions().pipe(
          map((positions) =>
            positions.map((position) => ({
              ...position,
              id: `${id}:${position.id}`,
              operatorId: id,
            })),
          ),
        ),
      ),
    )
      .pipe(map((operatorPositions) => operatorPositions.flat()))
      .subscribe({
        next: (positions) => {
          this.renderVehiclePositions(positions);
          this.vehicleError.set('');
        },
        error: (error: unknown) => {
          this.vehicleError.set(
            error instanceof InvalidTransitApiResponseError
              ? error.message
              : 'Não foi possível atualizar as posições dos veículos.',
          );
        },
      });
  }

  private renderVehiclePositions(positions: VehiclePosition[]): void {
    const vehicleLayer = this.vehicleLayer;
    if (!vehicleLayer) return;
    const activeIds = new Set<string>();
    for (const vehicle of positions) {
      activeIds.add(vehicle.id);
      this.vehiclePositions.set(vehicle.id, vehicle);
      const lineNumber = this.vehicleLineNumber(vehicle);
      const marker = this.vehicleMarkers.get(vehicle.id);
      if (marker) {
        marker.setLatLng([vehicle.latitude, vehicle.longitude]);
        marker.setIcon(this.vehicleIcon(vehicle));
      } else {
        const newMarker = L.marker([vehicle.latitude, vehicle.longitude], {
          icon: this.vehicleIcon(vehicle),
          alt: lineNumber ? `Linha ${lineNumber}` : 'Autocarro',
          zIndexOffset: 1000,
        }).addTo(vehicleLayer);
        newMarker.on('click', () => this.selectVehicle(vehicle));
        this.vehicleMarkers.set(vehicle.id, newMarker);
      }
    }

    for (const [id, marker] of this.vehicleMarkers) {
      if (activeIds.has(id)) continue;
      vehicleLayer.removeLayer(marker);
      this.vehicleMarkers.delete(id);
      this.vehiclePositions.delete(id);
    }
    this.syncSelectedVehicle();
  }

  private formatVehicleLineId(routeId: string): string {
    return this.formatLineId(routeId).replace(/_\d+$/, '');
  }

  private vehicleRouteKey(operatorId: string, routeId: string): string {
    return `${operatorId}:${this.formatLineId(routeId)}`;
  }

  private vehicleIcon(vehicle: VehiclePosition): L.DivIcon {
    const lineNumber = this.vehicleLineNumber(vehicle);
    const style = this.lineStyle(vehicle.operatorId, lineNumber, vehicle.agencyId);
    const isSelected = this.selectedVehicle()?.id === vehicle.id;
    const selectedRing = isSelected
      ? '<circle cx="24" cy="24" r="19" fill="none" stroke="#2f7650" stroke-width="4" />'
      : '';
    const escapedLineNumber = lineNumber.replace(/[&<>"']/g, (character) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[character] ?? character);
    return L.divIcon({
      className: 'vehicle-marker-icon',
      html: `<span class="vehicle-marker">
        <svg class="vehicle-marker-symbol" viewBox="0 0 48 48" aria-hidden="true">
          ${selectedRing}
          <circle cx="24" cy="24" r="15" style="fill:${style.backgroundColor}" />
          ${lineNumber ? `<text class="vehicle-marker-label" x="24" y="27" text-anchor="middle" style="fill:${style.color}">${escapedLineNumber}</text>` : ''}
          ${vehicleBearingArrowHtml(vehicle.bearing, style.backgroundColor)}
        </svg>
      </span>`,
      iconSize: [56, 56],
      iconAnchor: [28, 28],
    });
  }

  private vehicleLineNumber(vehicle: VehiclePosition): string {
    if (vehicle.routeShortName) return vehicle.routeShortName;
    const route = vehicle.routeId && vehicle.operatorId
      ? this.vehicleLinesByRoute.get(this.vehicleRouteKey(vehicle.operatorId, vehicle.routeId))
      : undefined;
    if (route) return route.lineNumber;
    return vehicle.routeId ? this.formatVehicleLineId(vehicle.routeId) : '';
  }

  private updateAllVehicleMarkers(): void {
    for (const [id, marker] of this.vehicleMarkers) {
      const vehicle = this.vehiclePositions.get(id);
      if (vehicle) marker.setIcon(this.vehicleIcon(vehicle));
    }
  }

  setSearch(event: Event): void {
    this.search.set((event.target as HTMLInputElement).value);
    this.visibleStopCount.set(this.stopBatchSize);
    document.querySelector('.stop-list')?.scrollTo({ top: 0 });
  }

  clearSearch(): void {
    this.search.set('');
    this.visibleStopCount.set(this.stopBatchSize);
    document.querySelector('.stop-list')?.scrollTo({ top: 0 });
  }

  loadMoreStops(event: Event): void {
    const list = event.currentTarget as HTMLElement;
    if (list.scrollTop + list.clientHeight < list.scrollHeight - 160) return;

    this.visibleStopCount.update((count) =>
      Math.min(count + this.stopBatchSize, this.filteredStops().length),
    );
  }

  centerOnCurrentLocation(): void {
    this.locationError.set('');
    if (!navigator.geolocation) {
      this.locationError.set('A localização não está disponível neste navegador.');
      return;
    }

    this.locating.set(true);
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        this.locating.set(false);
        const { latitude, longitude } = coords;
        this.lastMapCenter = { latitude, longitude };
        this.updateDistanceOrigin({ latitude, longitude, label: 'A sua localização' });
        this.initializeMap();
        if (!this.map) {
          this.locationError.set('O mapa ainda não está disponível.');
          return;
        }

        this.locationMarker?.remove();
        this.locationMarker = L.circleMarker([latitude, longitude], {
          radius: 7,
          color: '#ffffff',
          weight: 3,
          fillColor: '#367fdf',
          fillOpacity: 1,
        }).addTo(this.map);
        this.map.flyTo([latitude, longitude], Math.max(this.map.getZoom(), 15), {
          duration: 0.7,
        });
      },
      (error) => {
        this.locating.set(false);
        this.locationError.set(
          error.code === error.PERMISSION_DENIED
            ? 'Permita o acesso à localização para centrar o mapa.'
            : 'Não foi possível obter a sua localização.',
        );
      },
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 10_000 },
    );
  }

  formatDistance(stop: Stop): string {
    const distance = this.distanceToStop(stop, this.distanceOrigin());
    if (!Number.isFinite(distance)) return '—';
    if (distance < 1_000) return `${Math.round(distance)} m`;

    return `${(distance / 1_000).toLocaleString('pt-PT', {
      maximumFractionDigits: 1,
    })} km`;
  }

  setView(view: 'map' | 'list'): void {
    this.applyRouteView(view);
    if (!this.selectedStop()) {
      void this.router.navigate([view]);
    }
  }

  showStop(stop: Stop): void {
    void this.router.navigate(['stop', stop.id]);
  }

  private applyRouteView(view: 'map' | 'list'): void {
    if (this.view() === view) return;
    this.view.set(view);
    if (view === 'list') {
      const center = this.map?.getCenter();
      if (center) this.lastMapCenter = { latitude: center.lat, longitude: center.lng };
      this.stopVehicleUpdates();
      this.map?.remove();
      this.map = undefined;
      this.markerLayer = undefined;
      this.vehicleLayer = undefined;
      this.markers.clear();
      this.vehicleMarkers.clear();
      this.locationMarker = undefined;
      this.requestDistanceOrigin();
      return;
    }

    requestAnimationFrame(() => {
      this.initializeMap();
      this.map?.invalidateSize();
    });
  }

  private distanceToStop(stop: Stop, origin: Coordinates): number {
    if (
      !Number.isFinite(stop.latitude) ||
      !Number.isFinite(stop.longitude) ||
      !Number.isFinite(origin.latitude) ||
      !Number.isFinite(origin.longitude)
    ) {
      return Number.POSITIVE_INFINITY;
    }

    return distanceBetweenCoordinates(
      origin.latitude,
      origin.longitude,
      stop.latitude,
      stop.longitude,
    );
  }

  private updateDistanceOrigin(origin: Coordinates): void {
    this.distanceOrigin.set(origin);
    this.visibleStopCount.set(this.stopBatchSize);
    if (this.view() === 'list') {
      requestAnimationFrame(() => {
        document.querySelector('.stop-list')?.scrollTo({ top: 0 });
      });
    }
  }

  private requestDistanceOrigin(): void {
    this.updateDistanceOrigin({ ...this.lastMapCenter, label: 'Centro do mapa' });
    if (this.locationRequested) return;
    this.locationRequested = true;

    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        this.updateDistanceOrigin({
          latitude: coords.latitude,
          longitude: coords.longitude,
          label: 'A sua localização',
        });
      },
      () => this.updateDistanceOrigin({ ...this.lastMapCenter, label: 'Centro do mapa' }),
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 10_000 },
    );
  }

  private syncSelectedStop(): void {
    if (!this.routeStopId) {
      this.stopArrivalsUpdates();
      if (this.selectedStop()) {
        this.arrivalsRequest?.unsubscribe();
        this.selectedStop.set(null);
        this.departures.set([]);
        this.arrivalsLoading.set(false);
        this.arrivalsError.set('');
      }
      return;
    }

    const stop = this.stops().find((item) => item.id === this.routeStopId);
    if (!stop || this.selectedStop()?.id === stop.id) return;
    this.selectStop(stop);
  }

  private syncSelectedVehicle(): void {
    if (!this.routeVehicleId) {
      if (this.selectedVehicle()) {
        this.closeVehiclePanel();
      }
      return;
    }
    let routeVehicleId = this.routeVehicleId;
    try {
      routeVehicleId = decodeURIComponent(routeVehicleId);
    } catch {
      // Keep the raw route value if it is not valid URI encoding.
    }
    const bareRouteVehicleId = routeVehicleId.includes(':')
      ? routeVehicleId.slice(routeVehicleId.indexOf(':') + 1)
      : routeVehicleId;
    const vehicle = [...this.vehiclePositions.values()].find((item) =>
      item.id === routeVehicleId ||
      item.id.endsWith(`:${routeVehicleId}`) ||
      item.id.endsWith(routeVehicleId) ||
      item.id === bareRouteVehicleId ||
      item.id.endsWith(`:${bareRouteVehicleId}`) ||
      item.id.endsWith(bareRouteVehicleId),
    );
    if (!vehicle || this.selectedVehicle()?.id === vehicle.id) return;
    this.selectVehicle(vehicle);
  }

  selectStop(stop: Stop): void {
    this.stopArrivalsUpdates();
    this.selectedStop.set(stop);
    this.loadArrivals(stop);
    this.arrivalsRefreshTimer = setInterval(
      () => this.loadArrivals(stop),
      ARRIVALS_REFRESH_INTERVAL,
    );
    requestAnimationFrame(() => this.map?.invalidateSize({ pan: false }));
  }

  selectVehicle(vehicle: VehiclePosition): void {
    this.selectedVehicle.set(vehicle);
    this.updateAllVehicleMarkers();
    this.vehicleStops.set([]);
    this.vehicleDetailsLoading.set(true);
    void this.router.navigate(['vehicle', vehicle.id]);

    const operatorService = this.operatorServices.find(({ id }) => id === vehicle.operatorId);
    if (!operatorService || !vehicle.patternId) {
      this.vehicleDetailsLoading.set(false);
      this.highlightVehicleShape(vehicle);
      return;
    }
    const service = operatorService.service;
    forkJoin({
      pattern: service.getPattern(vehicle.patternId),
      eta: vehicle.tripId && service.getTripArrivals
        ? service.getTripArrivals(vehicle.tripId)
        : of([]),
      shape: service.getShape && (vehicle.shapeId || '')
        ? service.getShape(vehicle.shapeId!)
        : of(vehicle.shapeId ? '' : ''),
    }).subscribe({
      next: ({ pattern, eta, shape }) => {
        this.highlightPatternShape(pattern, shape);
        const now = Math.floor(Date.now() / 1000);
        const stopSequenceFromVehicle = vehicle.stopId
          ? pattern.path.find((entry) => entry.stop_id === vehicle.stopId)?.stop_sequence
          : undefined;
        const etaSequences = eta
          .map((arrival) => arrival.stop_sequence)
          .filter((sequence): sequence is number => typeof sequence === 'number');
        const currentSequence = stopSequenceFromVehicle
          ?? (etaSequences.length ? Math.min(...etaSequences) : 0);
        const details = pattern.path
          .filter((entry) => entry.stop_sequence >= currentSequence)
          .map((entry): VehicleStopDetail => {
            const stop = this.stops().find((item) => item.id === entry.stop_id);
            const scheduled = stop
              ? buildScheduledArrivals([pattern], stop, now)
              : [];
            const etaArrival = eta.find((arrival) =>
              arrival.stop_id === entry.stop_id ||
              arrival.stop_sequence === entry.stop_sequence,
            );
            const scheduledArrival = scheduled.find((arrival) =>
              arrival.stop_sequence === entry.stop_sequence,
            );
            return {
              stopId: entry.stop_id,
              name: stop?.name ?? `Paragem ${entry.stop_id}`,
              stopSequence: entry.stop_sequence,
              estimatedUnix: etaArrival?.estimated_arrival_unix ?? undefined,
              scheduledUnix: scheduledArrival?.scheduled_arrival_unix ?? undefined,
            };
          });
        this.vehicleStops.set(details);
        this.vehicleDetailsLoading.set(false);
      },
      error: () => {
        this.vehicleDetailsLoading.set(false);
      },
    });
  }

  closeVehiclePanel(): void {
    this.selectedVehicle.set(null);
    this.updateAllVehicleMarkers();
    this.vehicleStops.set([]);
    if (this.vehicleShapeLayer && this.map) {
      this.map.removeLayer(this.vehicleShapeLayer);
      this.vehicleShapeLayer = undefined;
    }
  }

  closeVehicleSelection(): void {
    this.closeVehiclePanel();
    void this.router.navigate([this.view()]);
  }

  private highlightVehicleShape(vehicle: VehiclePosition): void {
    if (!vehicle.shapeId) return;
    const operatorService = this.operatorServices.find(({ id }) => id === vehicle.operatorId)?.service;
    if (!operatorService?.getShape) return;
    operatorService.getShape(vehicle.shapeId).subscribe({
      next: (encodedPolyline) => {
        if (!this.map) return;
        if (this.vehicleShapeLayer) this.map.removeLayer(this.vehicleShapeLayer);
        this.vehicleShapeLayer = L.polyline(decodeTmlPolyline(encodedPolyline), {
          color: '#2f7650',
          weight: 5,
          opacity: 0.9,
        }).addTo(this.map);
        this.map.fitBounds(this.vehicleShapeLayer.getBounds(), {
          padding: [32, 32],
          maxZoom: 15,
        });
      },
    });
  }

  private highlightPatternShape(pattern: Pattern, shapeFallback = ''): void {
    if (!this.map) return;
    const encodedPolyline = pattern.shape_polyline || shapeFallback;
    if (!encodedPolyline) return;
    if (this.vehicleShapeLayer) this.map.removeLayer(this.vehicleShapeLayer);
    const coordinates = decodeTmlPolyline(encodedPolyline);
    this.vehicleShapeLayer = L.polyline(coordinates, {
      color: pattern.color ?? '#2f7650',
      weight: 5,
      opacity: 0.9,
    }).addTo(this.map);
    this.map.fitBounds(this.vehicleShapeLayer.getBounds(), {
      padding: [32, 32],
      maxZoom: 15,
    });
  }

  private stopArrivalsUpdates(): void {
    if (this.arrivalsRefreshTimer) clearInterval(this.arrivalsRefreshTimer);
    this.arrivalsRefreshTimer = undefined;
  }

  closeStopPanel(): void {
    if (this.mapFocusFrame !== undefined) {
      cancelAnimationFrame(this.mapFocusFrame);
      this.mapFocusFrame = undefined;
    }
    if (this.map) {
      const center = this.map.getCenter();
      preservedMapView = {
        latitude: center.lat,
        longitude: center.lng,
        zoom: this.map.getZoom(),
      };
    }
    this.stopArrivalsUpdates();
    this.arrivalsRequest?.unsubscribe();
    this.selectedStop.set(null);
    this.departures.set([]);
    this.arrivalsLoading.set(false);
    this.arrivalsError.set('');
    void this.router.navigate([this.view()]);
  }

  retryArrivals(): void {
    const stop = this.selectedStop();
    if (stop) this.loadArrivals(stop);
  }

  formatDeparture(timestamp: number): string {
    return new Date(timestamp * 1000).toLocaleTimeString('pt-PT', {
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  formatLineId(lineId?: string): string {
    return lineId?.replace(/^\[[^\]]+\]/, '') || '—';
  }

  lineStyle(operatorId: string | undefined, lineId?: string, agencyId?: string): LineStyle {
    if (!operatorId || !lineId) {
      return getOperatorLineStyle(operatorId) ?? DEFAULT_LINE_STYLE;
    }
    const normalizedLineId = this.formatLineId(lineId);
    if (agencyId) {
      for (const key of [lineId, normalizedLineId]) {
        const style = this.lineStyles().get(
          this.operatorAgencyLineStyleKey(operatorId, agencyId, key),
        );
        if (style) return style;
      }
      return getOperatorLineStyle(operatorId) ?? DEFAULT_LINE_STYLE;
    }

    const exactMatches = [
      this.operatorLineStyleKey(operatorId, lineId),
      this.operatorLineStyleKey(operatorId, normalizedLineId),
    ];
    for (const key of exactMatches) {
      const style = this.lineStyles().get(key);
      if (style) return style;
    }

    const suffix = `:${normalizedLineId}`;
    for (const [key, style] of this.lineStyles()) {
      if (key.startsWith(`${operatorId}:`) && key.endsWith(suffix)) return style;
    }
    return getOperatorLineStyle(operatorId) ?? DEFAULT_LINE_STYLE;
  }

  private operatorLineStyleKey(operatorId: string, lineId: string): string {
    return `${operatorId}:${lineId}`;
  }

  private operatorAgencyLineStyleKey(
    operatorId: string,
    agencyId: string,
    lineId: string,
  ): string {
    return `${operatorId}:${agencyId}:${lineId}`;
  }

  isEstimatedArrival(arrival: Arrival, timestamp: number): boolean {
    return arrival.estimated_arrival_unix === timestamp;
  }

  scheduledDepartureTime(arrival: Arrival, timestamp: number): string | null {
    const scheduled = arrival.scheduled_arrival_unix;
    if (!this.isEstimatedArrival(arrival, timestamp) || typeof scheduled !== 'number') {
      return null;
    }

    const scheduledTime = this.formatDeparture(scheduled);
    return scheduledTime === this.formatDeparture(timestamp) ? null : scheduledTime;
  }

  departureAriaLabel(arrival: Arrival, timestamp: number): string {
    const estimated = this.isEstimatedArrival(arrival, timestamp);
    const scheduledTime = this.scheduledDepartureTime(arrival, timestamp);
    return `${estimated ? 'Hora estimada' : 'Hora prevista'} ${this.formatDeparture(timestamp)}` +
      (scheduledTime ? `, horário previsto ${scheduledTime}` : '');
  }

  private loadArrivals(stop: Stop): void {
    this.arrivalsRequest?.unsubscribe();
    this.arrivalsLoading.set(true);
    this.arrivalsError.set('');
    this.departures.set([]);
    const now = Math.floor(Date.now() / 1000);
    this.arrivalsRequest = forkJoin(
      this.operatorServices.map(({ id, service }) =>
        (stop.operatorIds?.length && !stop.operatorIds.includes(id)
          ? of([])
          : service.getArrivals(stop.id)
        ).pipe(
          map((arrivals) =>
            selectUpcomingArrivals(arrivals, now).map((departure) => ({
              ...departure,
              operatorId: id,
            })),
          ),
        ),
      ),
    ).pipe(
      map((operatorDepartures) =>
        operatorDepartures.flat().sort((a, b) => a.timestamp - b.timestamp),
      ),
      switchMap((departures) =>
        forkJoin(
          this.operatorServices.map(({ id, service }) => {
            const operatorDepartures = departures.filter(
              (departure) => departure.operatorId === id,
            );
            const patternIds = [
              ...new Set(
                [
                  ...operatorDepartures
                    .map(({ arrival }) => arrival.pattern_id)
                    .filter((patternId): patternId is string => Boolean(patternId)),
                  ...(stop.pattern_ids ?? []),
                ],
              ),
            ];
            if (!patternIds.length) return of(operatorDepartures);
            return forkJoin(
              patternIds.map((patternId) => service.getPattern(patternId)),
            ).pipe(
              map((patterns) => {
                const patternsById = new Map(patterns.map((pattern) => [pattern.id, pattern]));
                const filteredEta = operatorDepartures.filter(({ arrival }) => {
                  const patternId = arrival.pattern_id
                    ? normalizePatternId(arrival.pattern_id)
                    : '';
                  const pattern = patternsById.get(patternId);
                  if (pattern) {
                    return !isTerminatingAtStop(arrival, pattern, stop);
                  }
                  return !patterns.some((candidate) =>
                    isPatternTerminatingAtStop(candidate, stop, arrival.stop_sequence),
                  );
                });
                const scheduled = buildScheduledArrivals(patterns, stop, now);
                const enrichedEta = enrichTmlArrivalsFromPatterns(
                  filteredEta.map(({ arrival }) => arrival),
                  patterns,
                );
                const merged = mergeEtaWithSchedule(
                  enrichedEta,
                  scheduled,
                );
                return selectUpcomingArrivals(merged, now).map((departure) => ({
                  ...departure,
                  operatorId: id,
                }));
              }),
            );
          }),
        ).pipe(
          map((operatorDepartures) =>
            operatorDepartures
              .flat()
              .sort((a, b) => a.timestamp - b.timestamp)
          ),
        ),
      ),
    ).subscribe({
      next: (departures) => {
        this.departures.set(departures);
        this.arrivalsLoading.set(false);
      },
      error: () => {
        this.arrivalsLoading.set(false);
        this.arrivalsError.set('Não foi possível carregar as partidas.');
      },
    });
  }

  private renderMarkers(stops: Stop[]): void {
    if (!this.markerLayer) return;

    this.markers.clear();
    const markers = stops
      .filter(
        (stop) =>
          Number.isFinite(stop.latitude) &&
          Number.isFinite(stop.longitude) &&
          Math.abs(stop.latitude) <= 90 &&
          Math.abs(stop.longitude) <= 180,
      )
      .map((stop) => {
        const backgroundColor = getStopMarkerBackground(stop.operatorIds);
        const foregroundColor = getStopMarkerForeground(stop.operatorIds);
        const markerStyles = [
          backgroundColor ? `--stop-marker-background: ${backgroundColor}` : undefined,
          foregroundColor ? `--stop-marker-foreground: ${foregroundColor}` : undefined,
        ]
          .filter((style): style is string => style !== undefined)
          .join('; ');
        const markerOptions: L.MarkerOptions & {
          stopOperatorIds?: readonly string[];
        } = {
          icon: L.divIcon({
            className: 'stop-marker',
            html: `<span${markerStyles ? ` style="${markerStyles}"` : ''}></span>`,
            iconSize: [18, 18],
            iconAnchor: [9, 9],
          }),
          title: stop.name,
          stopOperatorIds: stop.operatorIds,
        };
        const marker = L.marker([stop.latitude, stop.longitude], markerOptions);
        marker.on('click', () => this.showStop(stop));
        this.markers.set(stop.id, marker);
        return marker;
      });

    this.markerLayer.clearLayers();
    this.markerLayer.addLayers(markers);
  }
}
