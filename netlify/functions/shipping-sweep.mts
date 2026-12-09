// netlify/functions/shipping-sweep.mts
//
// Scheduled hourly. Finds wall-art parcels the carrier has gone quiet on -- a
// stall sends no webhook, so shipping-event can never see one -- and emails
// the team once per stall. Logic: _shared/shipping-sweep.mjs (identical on
// every brand site); thresholds and classifier: _shared/shipping-status.mjs.
//
// Wiring, all reused from shipping-event-background:
//   Sanity   shipping-deps.mts `sanity` (site-config + sanityWriteToken). No
//            variables of its own.
//   Alert    shipping-emails.mjs sendEmail + stallAlertEmail: same sender,
//            team address and branded wrapper as the parcel alert. A failed
//            send throws, so the parcel is not stamped and the next run tries again.
//   Stamp    server-patch.mjs serverPatch (published + open draft).
//
// Printful merchandise is never on a Sendcloud label, so it is never swept.
// Does nothing unless SHIPPING_ENABLED is "true". No path: scheduled
// functions have no public URL. Locally: netlify functions:invoke shipping-sweep

import { runShippingSweep, stallStampPath } from './_shared/shipping-sweep.mjs';
import { sendEmail, stallAlertEmail } from './_shared/shipping-emails.mjs';
import { serverPatch } from './_shared/server-patch.mjs';
import { shippingEnabled } from './_shared/shipping-client.mjs';
import { orderRefFor } from './_shared/order-ref.mjs';
import { sanity, getResend } from './_shared/shipping-deps.mts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export default async function handler(): Promise<Response> {
  if (!shippingEnabled()) return json({ skipped: 'SHIPPING_ENABLED is off' });
  if (!sanity.config().token) {
    console.error('shipping-sweep: missing Sanity write token, nothing swept');
    return json({ error: 'misconfigured' }, 500);
  }

  const sendTeamAlert = async ({ subject, lines, order }: any) => {
    const sent = await sendEmail(getResend(), stallAlertEmail({ id: order._id, test: order.test === true }, { subject, lines }));
    if (!sent.ok) throw new Error(sent.error);
  };
  const stamp = (orderId: string, parcelRef: string, iso: string) =>
    serverPatch(sanity, orderId, { set: { [stallStampPath(parcelRef)]: iso } });
  // '#ZQ9XK2BT', as in the brand's other emails (the query's orderNumber is the bare orderRef).
  const refFor = (o: any) => orderRefFor({ orderRef: o.orderNumber }) || o.orderNumber || o._id;

  const r: any = await runShippingSweep({ sanity, sendTeamAlert, stamp, refFor });
  return r.ok ? json(r.tally) : json({ error: r.error }, 500);
}

// Hourly: the thresholds are measured in days.
export const config = { schedule: '@hourly' };
