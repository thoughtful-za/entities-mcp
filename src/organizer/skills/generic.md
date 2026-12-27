---
skill: generic
version: 1.0.0
status: active
applies_to: ["*"]
extends: shared-spec 1.0.0
visibility: internal, operator-only
---

# Skill: generic fallback (1.0.0)

Used for any type that has no skill of its own. It is careful: it merges only on strong,
rare identifiers or on identical content, and sends unclear pairs to the panel.

## 1. Canonical facts

The model maps keys to snake_case names and keeps the original key as an alias. Patterned
identifiers are extracted by code from anywhere in the content, whatever the keys are:

| Identifier | Normalizer | Default role |
|---|---|---|
| email | email | strong identity, +6, role addresses connection only |
| phone | phone (people skill section 3) | depends on type hint, see below |
| url | url | strong identity, +5, platform domains compare full path |
| national_id, registration_number, gtin | as in type skills | strong identity |
| uuid or long code (10+ letters and digits, mixed) | text | strong identity, +6 |
| name or title | name | supporting, +2 |
| date | date | noise |
| place, city, country | text | noise alone |
| other text | text | supporting, +1 if long and rare |

## 2. Type hints

If the type name or the content clearly describes people, organizations or products, use
the matching type skill's phone and identifier rules. Hints:

- people: person, people, contact, customer, client, staff, user, member
- organization: company, business, supplier, vendor, organisation, organization, shop
- product: product, item, sku, part, model, catalogue

Without a hint, a phone is supporting (+2), lowered by rarity (common_limit 3).

## 3. Decisions

- Identical normalized content (same text or same JSON after key sorting): same, no model
  needed.
- same_at: 8. related_at: 2.
- A merge needs at least one strong identity agreement.
- Uncertain band: score 4 to 7, goes to the panel.
- Any contradiction on a strong identifier: separate.

## 4. Example (invented data)

    Type: "events"
    Record 1: {"title": "Example Trade Day", "date": "2026-03-14", "venue": "Example Hall", "contact": "events@exampletraders.co.za"}
    Record 2: Example Trade Day, 14 March 2026, Example Hall

    title agrees +2, venue +1, date agrees 0. email only on record 1.
    score 3: separate. Not sent to panel (below uncertain band).

## Machine-readable rules

```json
{
  "sameAt": 8,
  "relatedAt": 2,
  "uncertainMin": 4,
  "uncertainMax": 7,
  "candidateLimit": 12,
  "mergeNeedsStrong": true,
  "commonLimits": { "phone": 3, "email": 3 },
  "weights": {
    "email": 6,
    "phone": 2,
    "url": 5,
    "name": 2,
    "identical": 10
  },
  "phoneClasses": {},
  "facts": [
    { "name": "email", "cardinality": "multi", "aliases": ["email", "e-mail", "contact"], "normalizer": "email", "role": "identity" },
    { "name": "phone", "cardinality": "multi", "aliases": ["phone", "tel", "mobile"], "normalizer": "phone", "role": "supporting" },
    { "name": "url", "cardinality": "multi", "aliases": ["url", "website", "link"], "normalizer": "url", "role": "identity" },
    { "name": "name", "cardinality": "single", "aliases": ["name", "title"], "normalizer": "name", "role": "supporting" },
    { "name": "date", "cardinality": "single", "aliases": ["date"], "normalizer": "date", "role": "noise" },
    { "name": "city", "cardinality": "single", "aliases": ["city", "venue", "place", "country"], "normalizer": "text", "role": "noise" }
  ]
}
```
