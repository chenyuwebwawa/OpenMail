import { config } from '../config.js';
import { getSetting } from '../db.js';

export const MiB = 1024 * 1024;

export function validQuota(mb) {
  return Number.isSafeInteger(mb) && mb > 0 && Number.isSafeInteger(mb * MiB);
}

export function defaultQuotaMB() {
  const mb = Number(getSetting('default_quota_mb', config.maxMailboxSize));
  return validQuota(mb) ? mb : 1024;
}

export function smtpMaxBytes() {
  const mb = Number(getSetting('smtp_max_mb'));
  return Number.isSafeInteger(mb) && mb > 0 ? mb * MiB : config.smtpMaxSize;
}
