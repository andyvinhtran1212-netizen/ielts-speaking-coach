// PUBLICSITE-0059 FR-016 (G05-T15; TrangLoi màn 6): the API answers a learner
// write with 503 `{code: 'maintenance'}` while the `maintenance_mode` flag is on.
// `public/js/api.js` announces that once on `window`; the learner shell shows
// the maintenance screen. Reads and the public pages stay open, so the screen
// points at them.

export const MAINTENANCE_EVENT = 'aver:maintenance';

/** True for the error `api.js` throws for the maintenance 503 (never for another 503). */
export function isMaintenanceError(error) {
  return Boolean(error) && error.status === 503 && error.code === 'maintenance';
}
