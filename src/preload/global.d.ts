import type { NnddPreloadApi } from './index';

declare global {
  interface Window {
    nndd: NnddPreloadApi;
  }
}

export {};
