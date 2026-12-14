/**
 * netlify/functions/_shared/contact-guard.mjs
 *
 * Spam defences for the contact form (contact.mts). Added Dec 2026, ported from
 * catsoncrack.co.uk, where a bot run of ~184 submissions (10-14 Dec) used the
 * form to mail its acknowledgement to other people's addresses and exhausted
 * the Resend daily allowance that order and shipping emails share.
 *
 * Every check here is cheap or fails open, except Turnstile, which fails closed
 * (an unreachable siteverify would otherwise be a free bypass). What each check
 * does on a hit is decided in contact.mts:
 *   origin, pageUri, honeypot, timing, rate-ip, rate-email -> silent discard
 *     (200 + a believable ref; one WARN line naming the check, no visitor data)
 *   turnstile, urls -> visible error, so a real visitor can fix and resend
 *   breaker -> submission saved to Sanity, no email sent, one alert per day
 *
 * Env vars:
 *   TURNSTILE_SECRET_KEY   server side; TURNSTILE_SITE_KEY is read by
 *                          src/pages/contact.astro at BUILD time (not secret)
 *   CONTACT_GUARD_SALT     salt for the hashed rate-limit keys (secret)
 *   CONTACT_DAILY_MAX      accepted submissions per UTC day before contact
 *                          emails pause for the rest of the day (default 30)
 *   ENDPOINT_CHECK_SECRET  lets Check-BrandEndpoints.ps1 past the bot checks
 *                          via the X-Endpoint-Check header (secret, >= 16 chars)
 */
import crypto from 'node:crypto';
import { takeSlot, hashKey } from './rate-limit.mjs';

export const MIN_SUBMIT_MS = 3000;
export const MAX_URLS = 2;
export const HONEYPOT_FIELDS = ['botcheck', 'fg_extra_note'];

const STORE = 'contact-guard';
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

// Hosts a genuine submission comes from. The Netlify site name covers the
// branch and deploy-preview hosts (<anything>--thefuglys.netlify.app).
const SITE_HOSTS = ['thefuglys.com', 'www.thefuglys.com'];
const NETLIFY_SITE_NAME = 'thefuglys';

const isLocalDev = () => process.env.NETLIFY_DEV === 'true' || process.env.CONTEXT === 'dev';

export function hostAllowed(host) {
  if (!host) return false;
  host = host.toLowerCase();
  if (SITE_HOSTS.includes(host)) return true;
  if (host === `${NETLIFY_SITE_NAME}.netlify.app` || host.endsWith(`--${NETLIFY_SITE_NAME}.netlify.app`)) return true;
  if ((host === 'localhost' || host === '127.0.0.1') && isLocalDev()) return true;
  return false;
}

function hostOf(url) {
  try { return new URL(String(url)).hostname; } catch { return ''; }
}

const header = (headers, name) => {
  const h = headers || {};
  return h[name] || h[name.toLowerCase()] || h[name.replace(/(^|-)([a-z])/g, (_, a, b) => a + b.toUpperCase())] || '';
};

/** The request was sent by a page on this site (Origin, else Referer). */
export function originOk(headers) {
  const src = header(headers, 'origin') || header(headers, 'referer');
  return hostAllowed(hostOf(src));
}

/** The form reports the page it was on; a direct POST sends none. */
export function pageUriOk(pageUri) {
  return hostAllowed(hostOf(pageUri));
}

/** Name of the first honeypot field holding anything, or ''. */
export function trippedHoneypot(payload) {
  return HONEYPOT_FIELDS.find(
    (f) => typeof payload?.[f] === 'string' && payload[f].trim().length > 0
  ) || '';
}

/** True only when both stamps are present and under the minimum. Missing stamps
 *  do not trip it (Turnstile and the origin checks cover a direct POST). */
export function tooFast(payload) {
  const elapsed = Number(payload?.fg_ts_submit) - Number(payload?.fg_ts_load);
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed < MIN_SUBMIT_MS;
}

// URL counting, as on Comic Strip Canvas: anything with a scheme or www., plus
// bare hostnames on a list of real TLDs (an open .[a-z]{2,} rule flags
// unspaced sentences like "great.Thanks"). The lookbehind skips email domains.
const URL_TLDS = [
  'com', 'net', 'org', 'io', 'co', 'uk', 'us', 'de', 'fr', 'nl', 'es', 'it',
  'pl', 'ru', 'cn', 'in', 'br', 'jp', 'au', 'ca', 'ch', 'se', 'no', 'dk', 'fi',
  'info', 'biz', 'me', 'tv', 'cc', 'xyz', 'top', 'shop', 'store', 'site',
  'online', 'club', 'live', 'link', 'click', 'icu', 'vip', 'pro', 'app', 'dev',
  'ai', 'gg', 'to', 'ly', 'art', 'blog', 'design', 'studio', 'agency', 'media',
  'email', 'fun', 'life', 'world',
].join('|');
const URL_RE = new RegExp(
  String.raw`(?<![@\w.-])(?:` +
    String.raw`(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>"']+` +
    '|' +
    String.raw`[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.(?:` + URL_TLDS +
    String.raw`)(?![a-z])(?:\/[^\s<>"']*)?` +
  ')',
  'gi'
);
export function countUrls(text) {
  if (typeof text !== 'string' || !text) return 0;
  const m = text.match(URL_RE);
  return m ? m.length : 0;
}

/** Check-BrandEndpoints.ps1 sends X-Endpoint-Check: <ENDPOINT_CHECK_SECRET>. */
export function isEndpointCheck(headers) {
  const secret = process.env.ENDPOINT_CHECK_SECRET || '';
  const sent = String(header(headers, 'x-endpoint-check') || '');
  if (secret.length < 16 || !sent) return false;
  const a = crypto.createHash('sha256').update(sent).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

const salt = () => process.env.CONTACT_GUARD_SALT || 'fg-contact-guard';
const utcDay = () => new Date().toISOString().slice(0, 10);
const allowed = (slot) => slot !== false; // takeSlot: false = over, true/number = allowed

/** Per-IP limits: 3 per 10 minutes and 10 per day. Returns the failed check or ''. */
export async function ipLimit(ip) {
  if (!ip || ip === 'unknown') return '';
  if (!allowed(await takeSlot(STORE, hashKey('ip10m', salt(), ip), 3, 10 * MIN))) return 'rate-ip';
  if (!allowed(await takeSlot(STORE, hashKey('ipday', salt(), ip), 10, DAY))) return 'rate-ip';
  return '';
}

/** Per-address limit: 2 submissions per 24 hours. */
export async function emailLimit(email) {
  const ok = await takeSlot(STORE, hashKey('email', salt(), email.toLowerCase()), 2, DAY);
  return allowed(ok) ? '' : 'rate-email';
}

/** Site-wide daily breaker. true = emails may be sent for this submission. */
export async function underDailyMax() {
  const max = Math.max(1, parseInt(process.env.CONTACT_DAILY_MAX || '30', 10) || 30);
  return allowed(await takeSlot(STORE, hashKey('daily', utcDay()), max, DAY));
}

/** At most one acknowledgement per address per 24 hours. */
export async function mayAcknowledge(email) {
  return allowed(await takeSlot(STORE, hashKey('ack', salt(), email.toLowerCase()), 1, DAY));
}

/** At most one "breaker tripped" alert per UTC day. */
export async function mayAlert() {
  return allowed(await takeSlot(STORE, hashKey('alert', utcDay()), 1, DAY));
}

/** One log line per blocked submission, naming the check and nothing else. */
export function logBlocked(check) {
  console.warn(`[contact] WARN blocked check=${check}`);
}
