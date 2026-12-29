# Participant workspace

Watchlists and alerts, RFQ templates, API keys, signed webhooks and
the fleet register. All records belong to one participant company;
another company gets `404`, never a hint the record exists.

## Watchlists and alerts

`POST /api/watchlists` with `gpu`, `condition`
(`new|refurbished|used|as_is`; `AS-IS`, `AS_IS` and grade `D` are
accepted spellings of `as_is`, as are grades `A|B|C`), `max_price_cents`, and
optional `side` (`any|buy|sell`) and `asset_type`
(`bare|node|rack`). `GET /api/watchlists`,
`POST /api/watchlists/:id/pause|resume|delete`, and
`POST /api/watchlists/evaluate` complete the surface.

Alerts land in the existing in-app notifications
(`GET /api/notifications`) as `watchlist_alert` / `price_alert`:

- **Matching RFQ** — only if the watchlist owner is *invited* to that
  RFQ. An uninvited watchlist learns nothing, not even that the RFQ
  exists. The RFQ grade floor must accept the watched condition (a
  used watch does not match a grade-B-minimum request).
- **Quote at or below max** — only to the RFQ creator, who already
  sees that blind quote. The alert is anonymised (no dealer id/name,
  in the notification or any webhook delivery) until award. Rival
  dealers never receive it.
- **Cited price at or below max** — evaluated on watchlist creation
  and on `evaluate`, using the cited median for the
  gpu/condition/unit lane, labelled as real public data. Repeated
  evaluation at the same median does not re-alert.

## RFQ templates

`POST /api/rfq-templates` `{name, payload}` where payload is a
whitelisted set of RFQ-create fields (unknown fields are rejected).
`condition_minimum` is accepted as the canonical alias of
`grade_minimum` (including `AS_IS`); when both are present, or an
instantiate override supplies `condition_minimum`, it wins over any
stored `grade_minimum`.
Names are unique per company. `POST /api/rfq-templates/:id/instantiate`
with optional `overrides` creates a real RFQ through the normal
validation and invite-privacy path; overrides win over the template.

## API keys

`POST /api/api-keys` `{name, scopes}` with scopes a subset of
`read|write` (`write` includes read). The secret (`ak_…`) is shown
once; only its SHA-256 hash is stored. Send it as `x-api-key` or
`Authorization: Bearer ak_…`. `GET /api/api-keys` shows metadata
only; `POST /api/api-keys/:id/revoke` revokes. An invalid, revoked
or expired key is a hard `401`. Keys cannot mint or revoke
credentials, bind an award, move settlement, e-sign a document
(`POST /api/trades/:id/documents/:docId/sign` → 403
`api_key_cannot_sign`) or freeze a dispute
(`POST /api/trades/:id/dispute/freeze` → 403
`api_key_cannot_freeze`) — those stay human actions. A write key
can still create RFQs and submit quotes.

## Signed webhooks

`POST /api/webhooks` `{name, url, event_types}` (HTTPS, or HTTP on
localhost; no embedded credentials). Event types:
`rfq_published`, `quote_deadline`, `award`, `watchlist_alert`,
`price_alert`. The secret (`whsec_…`) is shown once; only its
SHA-256 hash is stored.

Deliveries are queued in an outbox — **no external send is
connected**. Each `webhook_deliveries` row carries the canonical
JSON payload and `signature = "sha256=" + HMAC-SHA256(key =
SHA-256(secret), canonical payload)`, so a receiver holding the
secret can recompute the key and verify. Inspect with
`GET /api/webhooks/deliveries`; queue a signed test row with
`POST /api/webhooks/:id/test`; `disable`/`enable` toggle delivery.

## Fleet register

`POST /api/fleet` with `serial`, `gpu`, `condition`
(`new|refurbished|used|as_is`; `AS-IS`, `AS_IS` and grade `D` are
accepted spellings of `as_is`), optional
`asset_type`/`catalog_sku`, `location_city`, `location_state`,
`location_country`, `location_region`, and `status`
(`in_service|storage|listed|maintenance|retired|sold`). Serials are
unique per company. `GET /api/fleet`, `GET /api/fleet/:id`,
`POST /api/fleet/:id/update|delete`.

Valuation is the **cited median** of real public observations for
the gpu/condition/unit lane and one metric class — median asks
preferred, appraisal/reference values only when no median ask
exists; the two are never blended (same for watchlist cited-price
alerts). Range observations contribute their midpoint; rental
medians and Sample rows never count. Returned with `metric`, `n`, sources
and observed dates, and labelled "not a settled trade price".
Where no cited lane exists (for example refurbished or `as_is`),
the value is `null` — no number is invented.

Watchlist and fleet responses carry the stored `condition`
(`new|refurbished|used|as_is`), its canonical display form
`condition_display` (`NEW|REFURBISHED|USED|AS_IS`) and the legacy
`grade` (`A|B|C|D`). The workspace UI selects include `as_is`.

## Owner view

`GET /api/owner/workspace` (owner dashboard, "Watchlists & fleet")
shows counts, the fleet register with cited-median values,
watchlists, API-key metadata (never hashes or secrets) and the
signed webhook outbox.
