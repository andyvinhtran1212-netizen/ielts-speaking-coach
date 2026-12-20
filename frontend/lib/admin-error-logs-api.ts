import 'client-only';

import { getBrowserJson } from '@/lib/browser-api';

export async function getAdminErrorLogStats() {
  return getBrowserJson('/admin/error-logs/stats');
}
