import { beforeEach } from 'vitest';

// The browser loads /js/runtime-config.js before anything calls the API. Tests
// start from that state, with every exam room off; a test that needs another
// config, or none yet, sets it itself.
beforeEach(() => {
  if (typeof window === 'undefined') return;
  const win = window as { __AVER_RUNTIME_CONFIG__?: unknown };
  win.__AVER_RUNTIME_CONFIG__ ??= { examRoomSurfaces: [] };
});
