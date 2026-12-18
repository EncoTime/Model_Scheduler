/**
 * Tiny bridge helper so agy-runner imports parseAgyUsageJson cleanly.
 */
import { parseAgyUsageJson } from '../agy-quota.mjs';

export function parseAgyQuotaOrEmpty(raw) {
  return parseAgyUsageJson(raw);
}
