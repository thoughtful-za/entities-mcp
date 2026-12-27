---
skill: product
version: 1.0.0
status: active
applies_to: [product, products, item, items, sku, skus, catalogue, catalog]
extends: shared-spec 1.0.0
visibility: internal, operator-only
---

# Skill: product (1.0.0)

Decides when two records describe the same product. Variants (size, colour, voltage,
pack size) are different products and are linked as variants. A product group or base
model is related to its variants.

## 1. Canonical facts

| Canonical name | Cardinality | Aliases (examples) | Normalizer | Role |
|---|---|---|---|---|
| sku | multi | code, item code, product code, stock code, part number, part no | sku | strong identity within one source |
| mpn | multi | manufacturer part number, model, model number, model no | sku | strong identity with brand |
| gtin | multi | barcode, ean, upc, gtin13, ean13 | gtin | strong identity |
| brand | single | make, manufacturer, vendor brand | name | supporting |
| product_name | single | name, title, description (short) | text | supporting |
| variant | multi | size, colour, color, voltage, pack, length, capacity | text | contradiction if different |
| category | single | type, group | text | noise alone |
| price | single | cost, retail, selling price | text | noise for identity |
| supplier | multi | supplier name, vendor | name | connection only |
| url | multi | product url, link, page | url | strong identity if same product page |

## 2. Normalization

- sku, mpn: uppercase, remove spaces. Keep dashes and slashes, because they can be part of
  the code. Also keep a second form without dashes and slashes for lookup only.
- gtin: digits only. Accept 8, 12, 13 or 14 digits with a valid GS1 check digit. Pad to 14
  with leading zeros for comparison. Invalid check digit: supporting at most (+1).
- brand: lowercase, remove punctuation.

## 3. Identifiers

| Identifier | Agreement | Weight |
|---|---|---|
| gtin, valid | exact | +10 |
| gtin, valid | different | contradiction |
| sku | exact, same source or same brand | +7 |
| sku | exact, different brands | +1 (codes can repeat across brands) |
| mpn with same brand | exact | +8 |
| mpn | different, same brand | contradiction unless one is a group code of the other |
| url | same product page | +6 |
| brand | exact | +1 |
| product_name | near identical | +2 |
| variant | same | +1 |
| variant | different | contradiction |
| price | any | 0 |
| supplier | same | connection only |

Source means the client or feed that wrote the record, when known. A SKU is unique inside
one catalogue, but two catalogues can use the same code for different products.

## 4. Decisions

- same_at: 7. related_at: 2.
- A merge needs a strong identity agreement (gtin, sku with same source or brand, mpn with
  brand, or product page).
- Any variant contradiction keeps records separate, even if the name agrees. Link them as
  "variant of same model".
- Uncertain band: score 4 to 6.

## 5. Examples (invented data)

Example A: same product.

    Record 1: {"sku": "EX-100/A", "brand": "Exampleco", "barcode": "6001234567899", "title": "Example pump 1kW"}
    Record 2: Exampleco pump 1 kW, EAN 6001234567899, code EX-100/A

    gtin agrees: +10. sku agrees, same brand: +7. same.

Example B: variants.

    Record 1: Exampleco shirt, model SH-20, size M, blue
    Record 2: Exampleco shirt, model SH-20, size L, blue

    mpn agrees +8, size differs: contradiction. Separate, link "variant of same model".

## Machine-readable rules

```json
{
  "sameAt": 7,
  "relatedAt": 2,
  "uncertainMin": 4,
  "uncertainMax": 6,
  "candidateLimit": 12,
  "mergeNeedsStrong": true,
  "commonLimits": { "sku": 5, "gtin": 3 },
  "weights": {
    "gtin": 10,
    "gtin_invalid": 1,
    "sku_same": 7,
    "sku_other": 1,
    "mpn": 8,
    "url": 6,
    "brand": 1,
    "product_name": 2,
    "variant": 1,
    "identical": 10
  },
  "phoneClasses": {},
  "facts": [
    { "name": "sku", "cardinality": "multi", "aliases": ["code", "item code", "product code", "stock code", "part number", "part no", "sku"], "normalizer": "sku", "role": "identity" },
    { "name": "mpn", "cardinality": "multi", "aliases": ["manufacturer part number", "model", "model number", "model no", "mpn"], "normalizer": "sku", "role": "identity" },
    { "name": "gtin", "cardinality": "multi", "aliases": ["barcode", "ean", "upc", "gtin13", "ean13", "gtin"], "normalizer": "gtin", "role": "identity" },
    { "name": "brand", "cardinality": "single", "aliases": ["make", "manufacturer", "vendor brand", "brand"], "normalizer": "name", "role": "supporting" },
    { "name": "product_name", "cardinality": "single", "aliases": ["name", "title", "product_name"], "normalizer": "text", "role": "supporting" },
    { "name": "variant", "cardinality": "multi", "aliases": ["size", "colour", "color", "voltage", "pack", "length", "capacity", "variant"], "normalizer": "text", "role": "supporting" },
    { "name": "category", "cardinality": "single", "aliases": ["type", "group", "category"], "normalizer": "text", "role": "noise" },
    { "name": "price", "cardinality": "single", "aliases": ["cost", "retail", "selling price", "price"], "normalizer": "text", "role": "noise" },
    { "name": "supplier", "cardinality": "multi", "aliases": ["supplier name", "vendor", "supplier"], "normalizer": "name", "role": "connection" },
    { "name": "url", "cardinality": "multi", "aliases": ["product url", "link", "page", "url"], "normalizer": "url", "role": "identity" }
  ]
}
```
