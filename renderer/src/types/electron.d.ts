import { ElectronAPI } from '../../../main/preload';

declare global {
  interface Window {
    electronAPI: ElectronAPI;
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
  }
}