---
skill: organization
version: 1.0.0
status: active
applies_to: [organization, organizations, organisation, organisations, company, companies, business, businesses, suppliers, vendors]
extends: shared-spec 1.0.0
visibility: internal, operator-only
---

# Skill: organization (1.0.0)

Decides when two records describe the same organization. Branches, franchises and
subsidiaries are related, not the same, unless the records clearly describe the same
legal entity or the same trading unit.

## 1. Canonical facts

| Canonical name | Cardinality | Aliases (examples) | Normalizer | Role |
|---|---|---|---|---|
| legal_name | single | registered name, company name | name | supporting |
| trading_name | multi | trade name, brand, trading as, t/a, dba | name | supporting |
| registration_number | multi | reg no, cipc, company registration, enterprise number | registration_number | strong identity |
| vat_number | multi | vat, vat no, tax number | text | strong identity |
| website | multi | url, site, homepage, domain | url | strong identity for the domain |
| email | multi | e-mail, contact email | email | strong if own domain, connection if shared mailbox provider and personal |
| phone | multi | tel, telephone, contact number, switchboard | phone | supporting, lowered by rarity |
| address | multi | street, physical address, premises | text | supporting |
| city | single | town | text | noise alone |
| industry | single | sector, category | text | noise |
| contact_person | multi | contact, representative, manager | name | connection only |
| branch | multi | branch name, store, location name | text | supporting for branch level |

## 2. Name comparison

- Normalize: lowercase, remove legal suffixes (pty ltd, (pty) ltd, ltd, limited, inc,
  cc, npc, plc, gmbh), remove punctuation, collapse spaces.
- Same normalized legal or trading name: +3.
- One name contains the other, or token similarity is high: +1.
- Different names with the same registration number: not a contradiction (name change,
  trading name). Use the registration number.
- Branch words (branch, store, depot, "cape town branch") after the name: if both records
  name different branches, they are related (same group), not the same.

## 3. Identifiers

| Identifier | Agreement | Weight |
|---|---|---|
| registration_number | exact after removing spaces and slashes | +10 |
| registration_number | different valid numbers | contradiction, unless one is a branch record of the other: then related |
| vat_number | exact | +8 |
| website domain | same registrable domain, not a platform domain | +6 |
| website domain | platform domain (facebook.com, linkedin.com, example-marketplace site) | compare full path: +4 if same page |
| email | same address at own domain | +4 |
| email | same role address at own domain | +4 |
| phone | same number | +3, lowered by rarity |
| address, street level | exact or near | +2 |
| contact_person | same person | connection only, link "shared contact" |
| city | exact | 0 |

South African company registration numbers have the form YYYY/NNNNNN/NN, for example
2019/123456/07 (invented). Compare digits only: 201912345607.

Phone numbers: for organizations a shared landline, VoIP or mobile can all support the
same organization, because a company phone belongs to the company. Rarity decides:
- common_limit for a phone: 3 organized organizations. Above that it is connection only
  (for example a shared call centre, a group switchboard, or an accountant's office).
- A phone that belongs to a person (contact person mobile) is connection only between
  organizations.

Website domains: ignore "www." and paths for domain comparison, except on platform
domains.

## 4. Decisions

- same_at: 6. related_at: 1.
- A merge needs a strong identity agreement, or name agreement plus at least one of
  phone, address or email agreement.
- Uncertain band: score 3 to 5.
- Different valid registration numbers: separate, and related if they share a name,
  domain or address (group companies).

## 5. Related links

- same group, different branch: "branch of same organization"
- different registration numbers, shared name or domain: "related company"
- shared contact person: "shared contact"

## 6. Examples (invented data)

Example A: same company, different formats.

    Record 1: Example Traders (Pty) Ltd, reg 2019/123456/07, www.exampletraders.co.za
    Record 2: {"company": "Example Traders", "website": "https://exampletraders.co.za/contact", "tel": "031 555 0111"}

    registration number only on record 1: no comparison.
    domain exampletraders.co.za agrees: +6
    name agrees after removing (Pty) Ltd: +3
    score 9: same.

Example B: branches.

    Record 1: Example Traders Cape Town branch, 021 555 0120
    Record 2: Example Traders Durban branch, 031 555 0111

    names share "Example Traders" but name different branches.
    decision: separate, related link "branch of same organization".

Example C: shared accountant phone.

    A landline on 12 organizations, all with different names and registration numbers.
    Above common_limit 3: connection only. Link "shared contact" if useful, no merge.

## Machine-readable rules

```json
{
  "sameAt": 6,
  "relatedAt": 1,
  "uncertainMin": 3,
  "uncertainMax": 5,
  "candidateLimit": 12,
  "mergeNeedsStrong": false,
  "commonLimits": { "phone": 3, "email": 3 },
  "weights": {
    "name_exact": 3,
    "name_partial": 1,
    "registration_number": 10,
    "vat_number": 8,
    "website": 6,
    "email": 4,
    "phone": 3,
    "address": 2,
    "identical": 10
  },
  "phoneClasses": {},
  "facts": [
    { "name": "legal_name", "cardinality": "single", "aliases": ["registered name", "company name", "company", "name", "legal_name"], "normalizer": "name", "role": "supporting" },
    { "name": "trading_name", "cardinality": "multi", "aliases": ["trade name", "brand", "trading as", "t/a", "dba"], "normalizer": "name", "role": "supporting" },
    { "name": "registration_number", "cardinality": "multi", "aliases": ["reg no", "cipc", "company registration", "enterprise number", "reg", "registration_number"], "normalizer": "registration_number", "role": "identity" },
    { "name": "vat_number", "cardinality": "multi", "aliases": ["vat", "vat no", "tax number"], "normalizer": "text", "role": "identity" },
    { "name": "website", "cardinality": "multi", "aliases": ["url", "site", "homepage", "domain", "website"], "normalizer": "url", "role": "identity" },
    { "name": "email", "cardinality": "multi", "aliases": ["e-mail", "contact email", "email"], "normalizer": "email", "role": "identity" },
    { "name": "phone", "cardinality": "multi", "aliases": ["tel", "telephone", "contact number", "switchboard", "phone"], "normalizer": "phone", "role": "supporting" },
    { "name": "address", "cardinality": "multi", "aliases": ["street", "physical address", "premises", "address"], "normalizer": "text", "role": "supporting" },
    { "name": "city", "cardinality": "single", "aliases": ["town", "city"], "normalizer": "text", "role": "noise" },
    { "name": "industry", "cardinality": "single", "aliases": ["sector", "category", "industry"], "normalizer": "text", "role": "noise" },
    { "name": "contact_person", "cardinality": "multi", "aliases": ["contact", "representative", "manager"], "normalizer": "name", "role": "connection" },
    { "name": "branch", "cardinality": "multi", "aliases": ["branch name", "store", "location name", "branch"], "normalizer": "text", "role": "supporting" }
  ]
}
```
