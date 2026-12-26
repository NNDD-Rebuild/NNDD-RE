/// <reference types="vite/client" />
import type { NnddPreloadApi } from '../preload';

declare global {
  interface Window {
    nndd: NnddPreloadApi;
  }
}
