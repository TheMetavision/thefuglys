# The Fuglys -- agent handoff

---

## Path migration (May 2026)

Generated 2026-05-02 during the Downloads -> Projects migration.

### Path change

- **Old path:** `C:\Users\chris\Downloads\The Fuglys Astro Site\merged`
- **New path:** `C:\Users\chris\Projects\thefuglys`

Any older agent instructions, scripts, or notes that reference the old path should be treated as referring to the new path.

### Quick stack reference

- **Brand:** The Fuglys
- **Sanity project ID:** `ngx60q2x`
- **Sanity Studio:** thefuglys.sanity.studio
- **GitHub remote:** https://github.com/TheMetavision/thefuglys.git
- **Cowork agent ownership:** Axiom (build) + Arc (content)
- **Stack:** Astro + Sanity CMS + Netlify (per Metavision house standard)

---

## Sendcloud shipping (wall art only) -- feat/sendcloud-dispatch

Read `docs/SHIPPING.md`. In short:

- Only in-house wall art ships via the metavision-shipping service (brand
  `FUGLYS`). Printful ships merchandise and sends its own email
  (`printful-webhook.mjs`); never touch that path or the order's `status`,
  `carrier`, `trackingNumber`, `trackingUrl`, `shippedAt`,
  `printfulOrderId`. Wall art has `wallArtCarrier` / `wallArtTrackingNumber`.
- Everything Sendcloud is behind `SHIPPING_ENABLED` (functions + build) and
  `SANITY_STUDIO_SHIPPING_ENABLED` (Studio). The hand-dispatch wall-art email
  (In-house Status -> Dispatched + wall-art tracking) works without the flag.
- Sanity webhooks: both slots used once "Fuglys orders" ->
  `/api/sanity-orders-webhook` exists. Never add a third: route new
  order/return jobs through `_shared/orders-router.mjs`.
- Non-secret settings go in `netlify/functions/_shared/site-config.mjs`
  (functions env is capped at 4 KB). Internal keys derive from
  `SHIPPING_SECRET` (`_shared/shipping-internal.mjs`).
- The shipping modules are identical in thefuglys, labrats, catsoncrack and
  bikerbabies; only site-config.mjs, returns.astro, the order schema and
  sanity.config.js differ. Change one, copy to all four.
- Operator fields: `shipment.status`, `parcelPlan`, `inhouseStatus`, wall-art
  carrier/tracking. Server fields: `shipmentResult`, dispatch-email stamps;
  written with `_shared/server-patch.mjs` (published + draft).
- One dispatch-email module with an atomic claim: `_shared/dispatch-email.mjs`.
- Tracking statuses: `_shared/shipping-status.mjs` (status NAME first, id only
  as a fallback; unrecognised = quiet) via `_shared/tracking-status.mjs`.
  Never add guessed ids (62990 was guessed "Refused by recipient"; it is Evri's
  "At sorting centre"). Stalls send no webhook: `shipping-sweep` (hourly,
  `_shared/shipping-sweep.mjs`) emails the team once per stall and stamps
  `parcels[].stallAlertedAt`. Those three files are identical on EVERY brand
  site, pinned by `tests/shipping-shared-modules.test.mjs`: change all, re-pin all.


---

## Post-delivery sequence and referrals -- feat/post-delivery-sequence

Ported from Pixel8. In short:

- Once per order, at the first of: Printful package_shipped (merch; Printful
  never reports delivery) or the carrier's Delivered for the wall art
  (`shipmentResult`, from the tracking webhook) -- NOT the wall-art dispatch
  email, which a hand-set In-house Status sends before any scan (Pixel8
  P8-XLR5CIKB, Dec 2026). Hand-sent wall art with no label never starts it: the buyer's referral code and the MailerLite "<XX> - Customers"
  group (`_shared/post-delivery.mjs`). Claimed with `postDeliveryStartedAt`
  via readDecideWrite / serverPatch; never blocks or undoes the email.
- Brand values (BRAND_KEY, code prefixes, coupon ids, MailerLite group id,
  field prefix) live in `_shared/site-config.mjs` only. The new shared modules
  (post-delivery, referral, referral-reward, mailerlite-customer,
  marketing-consent, printful-shipped, dispatch-email) are identical in the
  four repos: change one, copy to all four. `tests/post-delivery.test.mjs`
  is identical too.
- MailerLite: MailerLite's built-in `name` (first name) plus brand-prefixed
  fields; never the unprefixed CSC fields, never `status`.
- Consent: the cart drawer's "Don't send me offers or referral emails" box ->
  create-checkout `metadata.marketing_opt_out` -> order `marketingConsent`.
  'refused' = no code, no MailerLite.
- Friend-code reward: stripe-webhook `rewardStep` (first delivery only, and
  `referredBy` is claimed first) -> `_shared/referral-reward.mjs`.
- printful-webhook writes through `_shared/printful-shipped.mjs` +
  server-patch (draft mirrored); every package goes in `printfulShipments`,
  and a 409 between two packages re-reads and retries.
- Privacy wording to publish first: docs/POLICY-GO-LIVE.md, Group C.
