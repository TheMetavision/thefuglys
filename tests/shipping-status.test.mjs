// The name-first classifier and the stall sweep, wired into the wall-art
// shipping path. Identical in thefuglys, labrats, catsoncrack and bikerbabies.

import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeSanity, fakeResend, quiet } from './_fake-sanity.mjs';
import { classifyEvent, classifyStatus } from '../netlify/functions/_shared/tracking-status.mjs';
import { parcelEventPatch, applyParcelEvent } from '../netlify/functions/_shared/shipping-events.mjs';
import { runShippingSweep, OPEN_STATES, OPEN_ORDERS, stallStampPath } from '../netlify/functions/_shared/shipping-sweep.mjs';
import { stallAlertEmail } from '../netlify/functions/_shared/shipping-emails.mjs';
import { orderRefFor } from '../netlify/functions/_shared/order-ref.mjs';
import { SITE_CONFIG } from '../netlify/functions/_shared/site-config.mjs';

const NOW = Date.parse('2026-12-09T09:00:00Z');
const PRINTFUL_FIELDS = { status: 'shipped', printfulOrderId: '987', carrier: 'ROYAL MAIL', trackingNumber: 'PF-RM-1', trackingUrl: 'https://track.test/PF', shippedAt: '2026-11-04T09:00:00Z' };

const order = (over = {}) => ({
  _id: 'order.abc', _type: 'order', _rev: 'r1', orderRef: 'ZQ9XK2BT', stripeSessionId: 'cs_test_aaaaaaaazq9xk2bt',
  placedAt: '2026-12-01T10:00:00Z', customerName: 'Ada Lovelace', customerEmail: 'ada@example.com',
  hasInhouse: true, inhouseStatus: 'dispatched', dispatchEmailSentAt: '2026-12-08T10:42:00Z', wallArtTrackingNumber: 'H01',
  ...PRINTFUL_FIELDS,
  shipmentResult: {
    state: 'in_transit', dispatchedAt: '2026-12-08T10:31:03Z', labelCreatedAt: '2026-12-06T20:33:23Z',
    parcels: [{ parcelRef: '1', labelId: 'L1', status: 'in_transit', carrier: 'hermes_c2c_gb', trackingNumber: 'H01' }],
    events: [],
  },
  ...over,
});
const findsIt = (doc) => async (q, p) => (p.r === 'ZQ9XK2BT' ? [{ _id: doc._id, placedAt: doc.placedAt, labelled: true }] : []);
const ev = (statusCode, status, over = {}) => ({ kind: 'parcel', orderRef: 'ZQ9XK2BT', parcelRef: '1', statusCode, status, at: '2026-12-08T18:17:58Z', ...over });

/* -------------------------------------------------------- classifier wiring */

test('8 Dec regression: 62990 "At sorting centre" is in transit, no alert, nothing written to state', () => {
  assert.equal(classifyStatus(62990, 'At sorting centre'), 'in_transit');
  const { effects, set } = parcelEventPatch(order(), ev(62990, 'At sorting centre'));
  assert.equal(effects.alert, false);
  assert.equal(set['shipmentResult.state'], undefined);
  assert.equal(set['shipmentResult.parcels'][0].status, 'in_transit');
});

test('unrecognised status: quiet, no status change, never a first scan', () => {
  const doc = order({ shipmentResult: { state: 'label_created', parcels: [{ parcelRef: '1', labelId: 'L1', status: 'pre_transit' }], events: [] } });
  const { effects, set } = parcelEventPatch(doc, ev(77777, 'Something new'));
  assert.equal(effects.alert, false);
  assert.equal(effects.firstScan, false);
  assert.equal(set['shipmentResult.parcels'][0].status, 'pre_transit');
  assert.equal(set['shipmentResult.events'][0].kind, 'unknown');
});

test('a cancelled label alerts the team (Alan, Dec 2026: alert me)', () => {
  const v = classifyEvent({ statusCode: 2000, status: 'Cancelled' });
  assert.equal(v.alert, true);
  assert.equal(v.kind, 'pre_transit', 'not a scan, not an exception state');
});

test('applyParcelEvent: 62990 sends nothing; a real problem emails the team, Printful untouched', async () => {
  const quietDoc = order();
  const s1 = fakeSanity({ [quietDoc._id]: quietDoc }, { fetch: findsIt(quietDoc) });
  const r1 = fakeResend();
  await applyParcelEvent(ev(62990, 'At sorting centre'), { sanity: s1, getResend: () => r1, log: quiet, now: () => NOW, postDelivery: async () => {} });
  assert.equal(r1.sent.length, 0);

  const doc = order();
  const s2 = fakeSanity({ [doc._id]: doc }, { fetch: findsIt(doc) });
  const r2 = fakeResend();
  await applyParcelEvent(ev(8, 'Delivery attempt failed', { at: '2026-12-09T08:00:00Z' }), { sanity: s2, getResend: () => r2, log: quiet, now: () => NOW, postDelivery: async () => {} });
  assert.equal(r2.sent.length, 1);
  assert.match(r2.sent[0].subject, /#ZQ9XK2BT: wall-art parcel 1 has a delivery problem/);
  assert.match(r2.sent[0].html, /Why/);
  const saved = s2.store.get(doc._id);
  assert.equal(saved.shipmentResult.state, 'exception');
  for (const [k, v] of Object.entries(PRINTFUL_FIELDS)) assert.equal(saved[k], v, `Printful's ${k} must not change`);
});

test('post-delivery starts (trigger wallart) on the carrier\'s Delivered, once', async () => {
  const doc = order();
  const sanity = fakeSanity({ [doc._id]: doc }, { fetch: findsIt(doc) });
  const calls = [];
  const deps = { sanity, getResend: () => fakeResend(), log: quiet, now: () => NOW, postDelivery: async (a) => { calls.push(a); } };
  await applyParcelEvent(ev(62990, 'At sorting centre'), deps);
  assert.equal(calls.length, 0);
  await applyParcelEvent(ev(11, 'Delivered', { at: '2026-12-09T08:00:00Z' }), deps);
  await applyParcelEvent(ev(11, 'Delivered', { at: '2026-12-09T08:00:00Z' }), deps);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].id, calls[0].trigger], [doc._id, 'wallart']);
});

/* -------------------------------------------------------------------- sweep */

const open = (over = {}) => ({
  _id: 'order.abc', _type: 'order', orderNumber: 'ZQ9XK2BT', customerName: 'Ada', customerEmail: 'ada@example.com',
  state: 'label_created', labelCreatedAt: '2026-12-02T20:27:24Z', dispatchedAt: null,
  parcels: [{ parcelRef: '1', carrier: 'hermes_c2c_gb', trackingNumber: 'H01', status: 'pre_transit' }],
  events: [{ at: '2026-12-02T20:27:24Z', parcelRef: '1', status: 'Ready to send', statusCode: 1000 }],
  ...over,
});

test('sweep: a label never scanned alerts once past 48h, named as #REF, and is stamped', async () => {
  const alerts = [];
  const stamps = [];
  const refFor = (o) => orderRefFor({ orderRef: o.orderNumber }) || o.orderNumber;
  const r = await runShippingSweep({
    sanity: { fetch: async (q, p) => { assert.equal(q, OPEN_ORDERS); assert.deepEqual(p.openStates, OPEN_STATES); return [open()]; } },
    sendTeamAlert: async (a) => alerts.push(a), stamp: async (...a) => stamps.push(a), refFor,
    now: new Date('2026-12-04T21:00:00Z'), log: quiet,
  });
  assert.equal(r.tally.alerted, 1);
  assert.equal(alerts[0].subject, '#ZQ9XK2BT: parcel 1 has not moved');
  assert.deepEqual(stamps, [['order.abc', '1', '2026-12-04T21:00:00.000Z']]);
});

test('sweep: quiet within the limits and after a stamp with nothing new', async () => {
  const alerts = [];
  const deps = { sendTeamAlert: async (a) => alerts.push(a), stamp: async () => {}, log: quiet };
  await runShippingSweep({ ...deps, sanity: { fetch: async () => [open()] }, now: new Date('2026-12-04T19:00:00Z') });
  await runShippingSweep({ ...deps, sanity: { fetch: async () => [open({ parcels: [{ ...open().parcels[0], stallAlertedAt: '2026-12-04T21:00:00Z' }] })] }, now: new Date('2026-12-09T09:00:00Z') });
  assert.equal(alerts.length, 0);
});

test('stall stamp path and email', () => {
  assert.equal(stallStampPath('1'), 'shipmentResult.parcels[parcelRef=="1"].stallAlertedAt');
  const m = stallAlertEmail({ id: 'order.abc' }, { subject: '#ZQ9XK2BT: parcel 1 has not moved', lines: ['no scan <b>'] });
  assert.equal(m.to.length, 1);
  assert.match(m.subject, new RegExp(`⚠ ${SITE_CONFIG.BRAND_SHORT} #ZQ9XK2BT: wall-art parcel 1 has not moved`));
  assert.match(m.html, /&lt;b&gt;/);
  assert.match(m.html, /type=order/);
});
