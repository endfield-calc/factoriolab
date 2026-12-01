import { Routes } from '@angular/router';

export const routes: Routes = [
  {
    path: 'list',
    loadComponent: () =>
      import('~/endfield/bases/base-results').then((c) => c.BaseResults),
  },
  {
    path: 'flow',
    loadComponent: () => import('./flow/flow').then((c) => c.Flow),
  },
  {
    path: 'data',
    loadChildren: () => import('./data/data.routes').then((m) => m.routes),
  },
];
