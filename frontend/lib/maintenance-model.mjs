// PUBLICSITE-0059 FR-016 (G05-T15; TrangLoi màn 6), frontend half only: if an API
// call answers 503 `{code: 'maintenance'}`, the shell shows the maintenance screen.
// No backend returns that code yet; the backend guard is a separate FR-016 ticket.
// `public/js/api.js` announces that once on `window`; the learner shell shows
// the maintenance screen. Reads and the public pages stay open, so the screen
// points at them.

export const MAINTENANCE_EVENT = 'aver:maintenance';

/** True for the error `api.js` throws for the maintenance 503 (never for another 503). */
export function isMaintenanceError(error) {
  return Boolean(error) && error.status === 503 && error.code === 'maintenance';
}
