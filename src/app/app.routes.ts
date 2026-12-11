import { Routes, UrlMatchResult, UrlSegment } from '@angular/router';
import { App } from './app';

function viewMatcher(segments: UrlSegment[]): UrlMatchResult | null {
  if (segments.length !== 1) return null;

  const view = segments[0].path;
  if (view !== 'map' && view !== 'list') return null;

  return {
    consumed: segments,
    posParams: { view: segments[0] },
  };
}

export const routes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'map' },
  { matcher: viewMatcher, component: App },
  { path: 'stop/:stopId', component: App },
  { path: 'vehicle/:vehicleId', component: App },
  { path: '**', redirectTo: 'map' },
];
