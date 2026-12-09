/**
 * The post-delivery sequence, ported from Pixel8: the buyer's own referral
 * code (FUG- / RAT- / MEOW- / BIKE-), then this brand's MailerLite
 * "<XX> - Customers" group, whose automation sends the emails.
 *
 * WHEN. Once per order, at the first of:
 *
 *   merchandise   Printful's package_shipped, after the "It's shipped" email
 *                 (printful-webhook.mjs, through printful-shipped.mjs).
 *                 Printful never reports delivery, so shipped is the signal.
 *   wall art      the carrier's Delivered for the wall-art parcels
 *                 (shipmentResult.state 'delivered' / shipmentResult.deliveredAt,
 *                 written only by the tracking webhook: shipping-events.mjs).
 *                 NOT the dispatch email, which goes when In-house Status is
 *                 set to Dispatched by hand -- on Pixel8 that sent "Did it
 *                 arrive safely?" for a parcel the carrier never scanned
 *                 (P8-XLR5CIKB, Dec 2026). The dispatch email still calls this
 *                 (trigger 'wallart'); it does nothing until delivery.
 *                 Wall art sent by hand with no Sendcloud label never starts it.
 *   mixed order   whichever of those comes first; every later package or
 *                 the other half finds the claim and does nothing
 *
 * ONCE ONLY. postDeliveryStartedAt is claimed through readDecideWrite
 * (ifRevisionId on the published order, draft mirrored by serverPatch) before
 * anything is created, so of any number of racing calls exactly one starts.
 *
 * A buyer who ticked "Don't send me offers or referral emails" gets neither a
 * code nor MailerLite, and no claim is written. An order with no
 * marketingConsent predates the box: it is added (the service emails still
 * go) with <prefix>_marketing_ok = 'no', so it never gets the referral email. The customer email has
 * already gone; it is transactional and unaffected.
 *
 * Never throws, and always runs AFTER the email that called it: a referral
 * or MailerLite problem is logged and written to postDeliveryError for
 * Studio, and never holds up or undoes that email.
 */
import { readDecideWrite, serverPatch } from './server-patch.mjs';
import { marketingRefused, referralEmailAllowed } from './marketing-consent.mjs';
import { friendCodeFor } from './referral.mjs';
import { addShippedCustomer } from './mailerlite-customer.mjs';
import { orderRefFor } from './order-ref.mjs';
import { setting } from './site-config.mjs';

/**
 * Has the wall art reached the buyer? Only the carrier's word counts
 * (shipmentResult, written by the tracking webhook) -- never In-house Status,
 * never time elapsed.
 */
export function wallArtDelivered(order) {
  const r = order?.shipmentResult || {};
  return r.state === 'delivered' || Boolean(r.deliveredAt);
}

/** The referral code on an earlier order from this email, if any. */
export const EARLIER_CODE_QUERY =
  `*[_type == "order" && !(_id in path("drafts.**")) && _id != $id && lower(customerEmail) == $email && defined(referralCode)]` +
  ` | order(_createdAt asc)[0].referralCode`;

const defaultStripe = async (key) => {
  const { default: Stripe } = await import('stripe');
  return new Stripe(key);
};

/**
 * @param {object} p
 * @param {object} p.sanity        @sanity/client (or the test fake) with a write token
 * @param {string} p.id            the order's published id
 * @param {'merch'|'wallart'} p.trigger  which shipment email called this
 * @param {object} [p.log]
 * @param {object} [deps]          tests swap the Stripe and MailerLite calls
 * @returns {Promise<{ skipped?: string, referralCode?: string, mailerlite?: object, error?: string }>}
 */
export async function startPostDelivery({ sanity, id, trigger, log = console }, deps = {}) {
  const {
    friendCode = friendCodeFor,
    addCustomer = addShippedCustomer,
    stripeKey = process.env.STRIPE_SECRET_KEY,
    makeStripe = defaultStripe,
    now = () => Date.now(),
  } = deps;
  let name = id || '?';
  try {
    if (!id || String(id).startsWith('drafts.')) return { skipped: 'no published order' };
    if (!sanity) return { skipped: 'no Sanity client' };

    let skip = null;
    const claim = await readDecideWrite(sanity, id, (fresh) => {
      if (!fresh) { skip = 'order not found'; return null; }
      if (fresh.postDeliveryStartedAt) { skip = 'already started'; return null; }
      if (marketingRefused(fresh.marketingConsent)) { skip = 'refused'; return null; }
      if (trigger === 'wallart' && !wallArtDelivered(fresh)) { skip = 'wall art not delivered yet'; return null; }
      return { set: { postDeliveryStartedAt: new Date(now()).toISOString() } };
    });
    // The fresh, full order as it was claimed: never a caller's projection.
    const order = claim.doc;
    name = orderRefFor(order) || id;
    if (!claim.written) {
      const why = skip || 'nothing to do';
      log.log(`post-delivery: ${name}: ${why === 'refused' ? 'buyer refused marketing at checkout; no referral code, not added to MailerLite' : why}`);
      return { skipped: why };
    }

    if (!referralEmailAllowed(order.marketingConsent)) {
      log.log(`post-delivery: ${name}: no marketingConsent (order predates the opt-out box): marketing_ok = no, no referral email`);
    }

    const problems = [];
    let referralCode = '';
    try {
      if (!stripeKey) throw new Error('STRIPE_SECRET_KEY is not set');
      const email = String(order.customerEmail || '').trim().toLowerCase();
      const earlier = email ? await sanity.fetch(EARLIER_CODE_QUERY, { email, id }) : null;
      const stripe = earlier ? null : await makeStripe(stripeKey);
      referralCode = await friendCode(stripe, { email, orderRef: name, existingCode: earlier || null });
      await serverPatch(sanity, id, { set: { referralCode } });
    } catch (err) {
      log.error(`post-delivery: ${name}: referral code failed:`, err?.message || err);
      problems.push(`referral code: ${err?.message || err}`);
    }

    const group = setting('MAILERLITE_CUSTOMERS_GROUP');
    const ml = await addCustomer(order, { referralCode, firstShipped: trigger });
    if (ml.ok) log.log(`post-delivery: ${name}: added to MailerLite "${group}"${referralCode ? ` with ${referralCode}` : ''} (first shipped: ${trigger})`);
    else {
      log.error(`post-delivery: ${name}: MailerLite ${ml.skipped ? 'skipped' : 'failed'}:`, ml.skipped || ml.status || '', ml.error || '');
      problems.push(`MailerLite: ${ml.skipped || `${ml.status || ''} ${String(ml.error || '').slice(0, 200)}`.trim()}`);
    }

    if (problems.length) {
      await serverPatch(sanity, id, { set: { postDeliveryError: `${new Date(now()).toISOString()} — ${problems.join('; ')}` } })
        .catch((e) => log.error(`post-delivery: ${name}: could not record the error:`, e?.message || e));
    }
    return { referralCode, mailerlite: ml };
  } catch (err) {
    log.error(`post-delivery: ${name}: failed:`, err?.message || err);
    return { error: err?.message || String(err) };
  }
}
