import { vi } from 'vitest';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting, HttpTestingController } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { TestBed } from '@angular/core/testing';
import {
  App,
  distanceBetweenCoordinates,
  isTerminatingAtStop,
  isPatternTerminatingAtStop,
  mergeOperatorStops,
  normalizeVehicleRecords,
  selectUpcomingArrivals,
  vehicleBearingArrowHtml,
} from './app';
import { routes } from './app.routes';
import { DepartureItemComponent } from './components/departure-item.component';
import {
  getStopMarkerBackground,
  getStopMarkerForeground,
  OPERATOR_CONFIGS,
} from './operator-config';
import { CmetService } from './services/cmet-service';
import { CpService } from './services/cp-service';
import { MetroService } from './services/metro-service';

describe('App', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter(routes)],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });

  it('loads CP stations through the configured operator service', () => {
    const cpConfig = OPERATOR_CONFIGS.find(({ id }) => id === 'cp');
    expect(cpConfig).toMatchObject({
      name: 'Comboios de Portugal',
      stopBackgroundColor: 'rgb(37, 128, 59)',
      stopForegroundColor: 'white',
      service: CpService,
    });

    const service = TestBed.inject(CpService);
    let stops: unknown;
    service.getStops().subscribe((result) => (stops = result));
    http.expectOne('/api/cp/stations').flush({
      data: [
        {
          stationId: 123,
          stationName: 'Lisboa',
          latitude: '38.7139',
          longitude: '-9.1394',
        },
        { stationId: 'invalid', stationName: 'Invalid', latitude: null, longitude: null },
      ],
    });
    expect(stops).toEqual([
      {
        id: '123',
        name: 'Lisboa',
        latitude: 38.7139,
        longitude: -9.1394,
      },
    ]);
    service.getLines().subscribe((lines) => expect(lines).toEqual([]));
    service.getVehiclePositions().subscribe((positions) => expect(positions).toEqual([]));
  });

  it('loads CP departures for the current date and time', () => {
    const now = new Date();
    const expectedDate = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    ].join('-');
    const expectedStart =
      `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    let arrivals: unknown;
    TestBed.inject(CpService)
      .getArrivals('94-31278')
      .subscribe((result) => (arrivals = result));

    const request = http.expectOne((candidate) =>
      candidate.url.match(
        /^\/api\/cp\/stations\/94-31278\/timetable\/\d{4}-\d{2}-\d{2}$/,
      ) !== null,
    );
    expect(request.request.params.get('view')).toBe('DEPARTURES');
    expect(request.request.params.get('start')).toBe(expectedStart);
    const requestDate = request.request.url.split('/').pop();
    expect(requestDate).toBe(expectedDate);
    request.flush({
      stationStops: [
        {
          trainNumber: 4411,
          trainService: { code: 'R', designation: 'Regional' },
          trainDestination: { code: '94-40154', designation: 'Tomar' },
          arrivalTime: '10:11',
          departureTime: '10:11',
          ETA: '10:13',
          ETD: '10:13',
          supression: { code: 'CANCELLED', designation: 'Suprimido' },
        },
      ],
    });

    expect(arrivals).toEqual([
      {
        line_id: 'R',
        headsign: 'Tomar',
        cancelled: true,
        scheduled_arrival: '10:11',
        scheduled_arrival_unix: Math.floor(
          new Date(`${requestDate}T10:11:00`).getTime() / 1000,
        ),
        estimated_arrival: '10:13',
        estimated_arrival_unix: Math.floor(
          new Date(`${requestDate}T10:13:00`).getTime() / 1000,
        ),
      },
    ]);
  });

  it('rejects invalid CP stations responses', () => {
    let error: unknown;
    TestBed.inject(CpService).getStations().subscribe({
      error: (responseError: unknown) => (error = responseError),
    });
    http.expectOne('/api/cp/stations').flush({ unexpected: [] });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('invalid response');
  });

  it('loads Metro stations through the configured operator service', () => {
    const metroConfig = OPERATOR_CONFIGS.find(({ id }) => id === 'metro');
    expect(metroConfig).toMatchObject({
      name: 'Metropolitano de Lisboa',
      service: MetroService,
    });

    const service = TestBed.inject(MetroService);
    let stops: unknown;
    service.getStops().subscribe((result) => (stops = result));
    http.expectOne('/api/metro/stops').flush({
      codigo: '200',
      resposta: [
        {
          stop_id: 'RAT',
          stop_name: 'Rato',
          stop_lat: '38.7208',
          stop_lon: '-9.1558',
        },
        { stop_id: 'invalid', stop_name: 'Invalid', stop_lat: null, stop_lon: null },
      ],
    });
    http.expectOne('/api/metro/destinations').flush({
      codigo: '200',
      resposta: [
        { id_destino: '1', nome_destino: 'Odivelas' },
        { id_destino: '2', nome_destino: 'Senhor Roubado' },
      ],
    });

    expect(stops).toEqual([
      {
        id: 'RAT',
        name: 'Rato',
        latitude: 38.7208,
        longitude: -9.1558,
      },
    ]);

    const now = Math.floor(Date.now() / 1000);
    let arrivals: unknown;
    service.getArrivals('RAT').subscribe((result) => (arrivals = result));
    http.expectOne('/api/metro/stations/RAT/arrivals').flush({
      codigo: '200',
      resposta: [
        { destino: '1', tempoChegada1: 2, tempoChegada2: '5', tempoChegada3: null },
        { destino: '2', tempoChegada1: 3, tempoChegada2: '', tempoChegada3: 'invalid' },
      ],
    });

    expect(arrivals).toHaveLength(3);
    const arrivalRecords = arrivals as {
      headsign: string;
      estimated_arrival_unix: number;
    }[];
    expect(arrivalRecords.map(({ headsign }) => headsign)).toEqual([
      'Odivelas',
      'Odivelas',
      'Senhor Roubado',
    ]);
    const timestampBase = arrivalRecords[0].estimated_arrival_unix - 2;
    expect(timestampBase).toBeGreaterThanOrEqual(now);
    expect(timestampBase).toBeLessThanOrEqual(now + 1);
    expect(arrivalRecords.map(({ estimated_arrival_unix }) => estimated_arrival_unix)).toEqual([
      timestampBase + 2,
      timestampBase + 5,
      timestampBase + 3,
    ]);
  });

  it('refreshes departures every 60 seconds while a station is open', () => {
    let refreshCallback: (() => void) | undefined;
    const timerId = 123;
    const setIntervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((handler, delay) => {
        if (delay === 60_000 && typeof handler === 'function') {
          refreshCallback = () => handler();
        }
        return timerId;
      });
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();

    http.expectOne('https://api.carrismetropolitana.pt/v2/stops').flush([]);
    http.expectOne('/api/cp/stations').flush([]);
    http.expectOne('/api/metro/stops').flush([]);
    http.expectOne('/api/metro/destinations').flush([]);
    http.expectOne('https://api.carrismetropolitana.pt/v2/lines').flush([]);

    fixture.componentInstance.selectStop({
      id: 'RAT',
      name: 'Rato',
      latitude: 38.7208,
      longitude: -9.1558,
      operatorIds: ['metro'],
    });
    http.expectOne('/api/metro/stations/RAT/arrivals').flush({ resposta: [] });
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
    expect(refreshCallback).toBeDefined();

    refreshCallback?.();
    http.expectOne('/api/metro/stations/RAT/arrivals').flush({ resposta: [] });

    fixture.componentInstance.closeStopPanel();
    expect(clearIntervalSpy).toHaveBeenCalledWith(timerId);
    fixture.destroy();
  });

  describe('selectUpcomingArrivals', () => {
    it('uses configured stop-marker background and foreground colors', () => {
      expect(getStopMarkerBackground(['cmet'])).toBe('rgb(255, 221, 0)');
      expect(getStopMarkerForeground(['cmet'])).toBe('white');
      expect(getStopMarkerBackground(undefined)).toBeUndefined();
      expect(getStopMarkerBackground(['unknown-operator'])).toBeUndefined();
      expect(getStopMarkerForeground(['unknown-operator'])).toBeUndefined();
      expect(
        getStopMarkerBackground(['operator-a', 'operator-b', 'operator-a'], {
          'operator-a': '#112233',
          'operator-b': '#445566',
        }),
      ).toBe('conic-gradient(#112233 0% 50%, #445566 50% 100%)');
    });

    it('hides future trips terminating at the selected stop', () => {
      const currentStop = {
        id: '180291',
        name: 'Estação de São João',
        latitude: 0,
        longitude: 0,
      };
      expect(isTerminatingAtStop(
        {
          pattern_id: '[BNA17]2927_0_1',
          stop_sequence: 41,
        },
        {
          id: '2927_0_1',
          path: [
            { stop_id: '181007', stop_sequence: 0 },
            { stop_id: '180291', stop_sequence: 32 },
          ],
        },
        currentStop,
      )).toBe(true);
      expect(isTerminatingAtStop(
        {
          pattern_id: '[BNA17]2927_0_2',
          stop_sequence: 0,
        },
        {
          id: '2927_0_2',
          path: [
            { stop_id: '180291', stop_sequence: 0 },
            { stop_id: '181007', stop_sequence: 31 },
          ],
        },
        currentStop,
      )).toBe(false);

      const scheduledPattern = {
        id: '2927_0_1',
        path: [
          { stop_id: '181007', stop_sequence: 0 },
          { stop_id: '180291', stop_sequence: 32 },
        ],
      };
      expect(isPatternTerminatingAtStop(scheduledPattern, currentStop, 32)).toBe(true);
      expect(isPatternTerminatingAtStop(scheduledPattern, currentStop, 0)).toBe(false);
    });

    it('merges stops from operators while preserving each operator and line', () => {
      expect(
        mergeOperatorStops([
          {
            operatorId: 'cmet',
            stops: [{
              id: 'shared',
              name: 'Shared stop',
              latitude: 38.9,
              longitude: -9,
              line_ids: ['1001'],
            }],
          },
          {
            operatorId: 'other-operator',
            stops: [{
              id: 'shared',
              name: 'Alternate name',
              latitude: 38.91,
              longitude: -9.01,
              line_ids: ['2001'],
            }],
          },
        ]),
      ).toEqual([
        {
          id: 'shared',
          name: 'Shared stop',
          latitude: 38.9,
          longitude: -9,
          line_ids: ['1001', '2001'],
          operatorIds: ['cmet', 'other-operator'],
        },
      ]);
    });

    it('keeps circular-route departures and hides only the return to the same stop', () => {
      const currentStop = {
        id: '180291',
        name: 'Estação de São João',
        latitude: 0,
        longitude: 0,
      };
      const circularPattern = {
        id: '2337_0_3',
        path: [
          { stop_id: '180291', stop_sequence: 0 },
          { stop_id: '180599', stop_sequence: 1 },
          { stop_id: '180291', stop_sequence: 20 },
        ],
      };

      expect(isTerminatingAtStop(
        { pattern_id: '[BNA17]2337_0_3', stop_sequence: 0 },
        circularPattern,
        currentStop,
      )).toBe(false);
      expect(isTerminatingAtStop(
        { pattern_id: '[BNA17]2337_0_3', stop_sequence: 20 },
        circularPattern,
        currentStop,
      )).toBe(true);
    });

    it('shows future trips only within the next 24 hours', () => {
      const now = 1_000;
      const selected = selectUpcomingArrivals(
        [
          { line_id: 'past', scheduled_arrival_unix: 999 },
          { line_id: 'first', scheduled_arrival_unix: 1_100 },
          { line_id: 'second', scheduled_arrival_unix: 1_500 },
          { line_id: 'third', scheduled_arrival_unix: 2_000 },
          { line_id: 'later', scheduled_arrival_unix: now + 24 * 60 * 60 },
          { line_id: 'outside', scheduled_arrival_unix: now + 24 * 60 * 60 + 1 },
        ],
        now,
      );

      expect(selected.map(({ arrival }) => arrival.line_id)).toEqual([
        'first',
        'second',
        'third',
        'later',
      ]);
    });

    it('loads patterns after removing the agency prefix from the pattern ID', () => {
      let response: unknown;
      TestBed.inject(CmetService)
        .getPattern('[BNA17]2337_0_3')
        .subscribe((pattern) => (response = pattern));

      http.expectOne('https://api.carrismetropolitana.pt/v2/patterns/2337_0_3').flush([
        {
          id: '2337_0_3',
          path: [
            { stop_id: '180291', stop_sequence: 0 },
            { stop_id: '180598', stop_sequence: 17 },
          ],
        },
      ]);

      expect(response).toEqual({
        id: '2337_0_3',
        path: [
          { stop_id: '180291', stop_sequence: 0 },
          { stop_id: '180598', stop_sequence: 17 },
        ],
      });
    });

    describe('distanceBetweenCoordinates', () => {
      it('calculates the distance between two geographic coordinates', () => {
        expect(distanceBetweenCoordinates(0, 0, 1, 0)).toBeCloseTo(111_195, 0);
      });
    });

    it('excludes trips that have already departed', () => {
      const selected = selectUpcomingArrivals(
        [
          { line_id: 'past', scheduled_arrival_unix: 999 },
          { line_id: 'soon', scheduled_arrival_unix: 1_100 },
          { line_id: 'later', scheduled_arrival_unix: 8_201 },
        ],
        1_000,
      );

      expect(selected.map(({ arrival }) => arrival.line_id)).toEqual(['soon', 'later']);
    });
  });

  it('normalizes vehicle JSON records and ignores invalid coordinates', () => {
    expect(
      normalizeVehicleRecords([
        {
          id: '[LA77N]765',
          lat: 38.75,
          lon: -9.19,
          bearing: 225,
          route_id: '[LA77N]1721_0',
          stop_id: '180598',
        },
        {
          id: '[LA77N]766',
          lat: 38.76,
          lon: -9.20,
          bearing: null,
        },
        { id: 'invalid', lat: null, lon: -9.19 },
      ]),
    ).toEqual([
      {
        id: '[LA77N]765',
        latitude: 38.75,
        longitude: -9.19,
        bearing: 225,
        routeId: '[LA77N]1721_0',
        stopId: '180598',
      },
      {
        id: '[LA77N]766',
        latitude: 38.76,
        longitude: -9.20,
      },
    ]);
  });

  it('omits the vehicle bearing arrow when bearing is missing or null', () => {
    expect(vehicleBearingArrowHtml(null, '#112233')).toBe('');
    expect(vehicleBearingArrowHtml(undefined, '#112233')).toBe('');
    expect(vehicleBearingArrowHtml(Number.NaN, '#112233')).toBe('');
    expect(vehicleBearingArrowHtml(225, '#112233')).toContain('rotate(225 24 24)');
  });

  afterEach(() => {
    http.verify();
    vi.restoreAllMocks();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    http.expectOne('https://api.carrismetropolitana.pt/v2/stops').flush([
      {
        id: '180598',
        long_name: 'R António Sérgio 21',
        lat: 38.961093,
        lon: -8.988657,
        line_ids: ['2331', '2337'],
      },
    ]);
    http.expectOne('/api/cp/stations').flush([]);
    http.expectOne('/api/metro/stops').flush([]);
    http.expectOne('/api/metro/destinations').flush([]);
    http.expectOne('https://api.carrismetropolitana.pt/v2/lines').flush([
      {
        id: '2331',
        short_name: '2331',
        color: '#C61D23',
        text_color: '#FFFFFF',
      },
    ]);
    expect(compiled.querySelector('.workspace')).toBeTruthy();
    expect(compiled.querySelector('.view-switch')).toBeTruthy();
    expect(compiled.querySelector('.results-bar')).toBeNull();
    expect(compiled.querySelector('.search-bar .locate-control')).toBeTruthy();
    const layerToggles = compiled.querySelectorAll<HTMLButtonElement>('.map-layer-toggle');
    expect(layerToggles).toHaveLength(2);
    layerToggles[0].click();
    fixture.detectChanges();
    expect(fixture.componentInstance.stopsVisible()).toBe(false);
    expect(compiled.querySelector('.intro')).toBeNull();
    expect(compiled.querySelector('footer')).toBeNull();
    expect(fixture.componentInstance.stops()[0]).toMatchObject({
      id: '180598',
      name: 'R António Sérgio 21',
      latitude: 38.961093,
      longitude: -8.988657,
    });
    expect(fixture.componentInstance.lineStyle('cmet', '[BNA17]2331')).toEqual({
      backgroundColor: '#C61D23',
      color: '#FFFFFF',
    });
    expect(fixture.componentInstance.lineStyle('cp', '2331')).toEqual({
      backgroundColor: 'rgb(37, 128, 59)',
      color: 'white',
    });
    const estimated = Date.UTC(2026, 0, 1, 12, 30) / 1000;
    expect(
      fixture.componentInstance.scheduledDepartureTime(
        {
          estimated_arrival_unix: estimated,
          scheduled_arrival_unix: estimated + 300,
        },
        estimated,
      ),
    ).toBe(fixture.componentInstance.formatDeparture(estimated + 300));
    expect(
      fixture.componentInstance.scheduledDepartureTime(
        {
          estimated_arrival_unix: estimated,
          scheduled_arrival_unix: estimated + 30,
        },
        estimated,
      ),
    ).toBeNull();
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('displays normalized line numbers and omits the scheduled-time label', () => {
    const fixture = TestBed.createComponent(DepartureItemComponent);
    fixture.componentRef.setInput('departure', {
      operatorId: 'cp',
      arrival: {
        line_id: '[LA77N]1721_0',
        estimated_arrival_unix: 1_000,
        scheduled_arrival_unix: 1_200,
      },
      timestamp: 1_000,
    });
    fixture.componentRef.setInput('lineStyles', new Map([
      ['cmet:1721', { backgroundColor: '#112233', color: '#ffffff' }],
      ['cp:1721', { backgroundColor: '#445566', color: '#ffffff' }],
    ]));
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('.departure-line')?.textContent?.trim()).toBe('1721');
    expect(fixture.componentInstance.lineStyle()).toEqual({
      backgroundColor: '#445566',
      color: '#ffffff',
    });
    expect(element.querySelector('.scheduled-departure')?.textContent).not.toContain('programada');
  });

  it('marks a cancelled departure time and destination', () => {
    const fixture = TestBed.createComponent(DepartureItemComponent);
    fixture.componentRef.setInput('departure', {
      operatorId: 'cp',
      arrival: {
        line_id: '4411',
        headsign: 'Tomar',
        cancelled: true,
        estimated_arrival_unix: 1_000,
        scheduled_arrival_unix: 1_200,
      },
      timestamp: 1_000,
    });
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('.departure-details strong')?.classList).toContain('cancelled');
    expect(element.querySelector('time')?.classList).toContain('cancelled');
    expect(element.querySelector('.realtime-indicator')).toBeNull();
    expect(fixture.componentInstance.scheduledDepartureTime()).toBeNull();
    expect(fixture.componentInstance.departureAriaLabel()).toContain('partida cancelada');
  });
});
