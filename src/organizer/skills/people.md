---
skill: people
version: 1.0.0
status: active
applies_to: [people, person, contacts, contact, customers, staff, employees]
extends: shared-spec 1.0.0
visibility: internal, operator-only
---

# Skill: people (1.0.0)

Decides when two records describe the same person, when they only show a connection
between people, and when they are different people.

## 1. Canonical facts

| Canonical name | Cardinality | Aliases (examples) | Normalizer | Role |
|---|---|---|---|---|
| full_name | single | name, fullname, contact name, customer | name | supporting |
| given_name | single | first name, firstname, forename | name | supporting |
| family_name | single | surname, last name, lastname | name | supporting |
| nickname | multi | aka, also known as, known as | name | supporting |
| phone | multi | tel, telephone, phone number, contact number | phone | by phone class |
| mobile | multi | cell, cellphone, mobile number, cell number, whatsapp | phone | strong identity if personal mobile |
| landline | multi | office, office tel, work phone, tel (office) | phone | connection only |
| email | multi | e-mail, mail, email address | email | strong identity if personal |
| national_id | multi | id number, id no, identity number, sa id | id_number | strong identity |
| passport_number | multi | passport, passport no | text | strong identity |
| date_of_birth | single | dob, birthday, birth date, born | date | noise alone |
| address | multi | street, home address, residential address, postal address | text | supporting |
| city | single | town, location | text | noise alone |
| employer | multi | company, organisation, works at, workplace | name | connection only |
| job_title | single | role, position, title | text | noise |
| website | multi | url, homepage, profile | url | supporting |
| social_handle | multi | linkedin, facebook, x, twitter, instagram, handle | url | strong identity if a personal profile |

A phone written under any label is classified by its number (section 3), not by its label.
A label helps only when the number itself cannot be classified.

## 2. Name comparison

- Compare full names after normalization: lowercase, remove titles (mr, mrs, ms, dr, prof),
  remove punctuation, split into parts.
- Exact full name match: supporting, +2.
- Same family name and same first initial, or a nickname pair from the nickname list in
  this skill: supporting, +1. Similar looking names are not treated as nicknames unless
  the list says so.
- Name order swapped (Mokoena Thandi vs Thandi Mokoena): treat as exact.
- Different family names: not a contradiction by itself (marriage, spelling, data entry).
  Subtract 1. If a strong identity also agrees and the names are clearly different, the
  pair is uncertain and goes to the panel. Do not auto-merge.
- A common name counts less. If the same full name belongs to more than 20 organized
  people, it adds 0.

Nickname list: thandi/thandeka is not assumed. Counted pairs include
william/bill, robert/bob, elizabeth/liz, margaret/peggy, james/jim, joseph/joe,
katherine/kate, nicholas/nick, alexander/alex, jennifer/jenny.

## 3. Phone numbers

### 3.1 Normalize

1. Remove spaces, dashes, dots, brackets. Keep a leading + or 00.
2. Cut off extensions: "ext", "ext.", "x", "#" followed by digits. A number with an
   extension is treated as a switchboard line: connection only.
3. If it starts with 00, replace 00 with +.
4. South Africa: if it starts with +27, keep it. If it starts with 27 and has 11 digits,
   add +. If it starts with 0 and has 10 digits, replace the 0 with +27.
5. Other countries: if it starts with +, keep it. A local number without a country code
   that is not a valid South African number is kept as digits only and marked
   country_unknown. country_unknown numbers match only other numbers with the same digits,
   and count as supporting at most.
6. Store as E.164 (+ and digits). ITU E.164 allows at most 15 digits.

### 3.2 Classify South African numbers (+27, 9 digits after +27)

| Starts with (after +27) | Kind | Class for people |
|---|---|---|
| 60 to 69, 70 to 79 | mobile | strong identity, +7 |
| 81 to 84 | mobile | strong identity, +7 |
| 85 | mobile or small operator line | strong identity, +5 |
| 10 to 18, 21 to 23, 27, 28, 31 to 36, 39, 40 to 49, 51, 53, 54, 56 to 58 | geographic landline | connection only |
| 87 | VoIP, often business | connection only |
| 860, 861 | shared cost | connection only |
| 80 | toll free | connection only |
| 862 to 869, 90 to 92 | premium rate | connection only |
| anything else | unknown | supporting at most, +1 |

Notes:
- Mobile prefixes do not show the current network, because numbers can be ported.
- A mobile number can be shared by a family or used by a business. The rarity rule
  (shared spec 7.3) lowers it when many people hold it.
- A landline can be a home phone. For people it still counts as connection only, because
  family members share it. It can add +1 as supporting only if the full name also matches
  and the address matches.

### 3.3 International numbers

Use a phone metadata library to get the number type:
MOBILE, FIXED_LINE, FIXED_LINE_OR_MOBILE, VOIP, TOLL_FREE, PREMIUM_RATE, SHARED_COST, UAN,
PERSONAL_NUMBER.

| Library type | Class for people |
|---|---|
| MOBILE, PERSONAL_NUMBER | strong identity, +7 |
| FIXED_LINE_OR_MOBILE | strong identity, +4 |
| FIXED_LINE, VOIP, UAN | connection only |
| TOLL_FREE, PREMIUM_RATE, SHARED_COST | connection only |
| unknown | supporting at most, +1 |

If no library is available, use the South African table for +27 and treat other numbers as
unknown.

### 3.4 Rarity

- common_limit for a mobile: 3 organized people. Above that it becomes connection only.
- common_limit for an email: 3 organized people.

## 4. Other identifiers

| Identifier | Agreement | Weight |
|---|---|---|
| national_id, valid check digit | exact | +10 |
| national_id | different valid numbers | contradiction |
| passport_number with same issuing country | exact | +8 |
| email, personal domain or personal looking | exact | +6 |
| email, role address (info@, sales@, admin@, accounts@, support@) | exact | connection only |
| social_handle, personal profile | exact | +6 |
| address, street level | exact or near | +2 |
| date_of_birth | exact | 0 (noise) |
| date_of_birth | different full dates | contradiction, unless one is clearly a typo (one digit different): then 0 |
| city | exact | 0 |
| employer | exact | connection only, related link "same employer" |

South African ID number: 13 digits. The first 6 are the date of birth (YYMMDD), which is
why a birthday match tells nothing. The last digit is a Luhn check digit. An invalid check
digit lowers the ID to supporting (+2).

## 5. Decisions

- same_at: 7. related_at: 1.
- A merge needs at least one strong identity agreement, or a valid national_id agreement.
  Supporting evidence alone (name + address + birthday) never merges without the panel.
- Uncertain band: score 4 to 6, or supporting evidence that sums to 5 or more.
- Contradiction: different valid national IDs, or different full birth dates that are not
  a one-digit typo. A contradiction blocks a merge. If a strong identity also agrees, the
  pair is uncertain and goes to the panel.
- A shared personal mobile with a clearly different name is uncertain, not an auto-merge.

## 6. Related links

Connection-only matches create links, not merges:

- shared company landline, VoIP or switchboard: "same workplace or household phone"
- shared employer: "same employer"
- shared role email: "same organization contact"

## 7. Examples (invented data)

Example A: personal mobile, same person.

    Record 1: {"name": "Thandi Mokoena", "mobile": "082 555 0142", "city": "Durban"}
    Record 2: name: T. Mokoena; cell: +27 82 555 0142; employer: Example Traders

    mobile +27 82 555 0142 agrees, personal mobile, held by 2 people: +7
    name T. Mokoena vs Thandi Mokoena: family name and initial agree: +1
    score 8, no contradiction: same. Merge. Newest record time wins for each fact.

Example B: company landline, connection only.

    Record 1: Sipho Dlamini, tel 011 555 0190, Example Traders
    Record 2: Lerato Nkosi, office 011 555 0190, Example Traders

    landline +27 11 555 0190 agrees: connection only, 0
    names differ: 0
    employer agrees: connection only
    decision: separate, related link "same workplace or household phone".

Example C: birthday only, nothing.

    Record 1: Johan van der Merwe, born 1988-04-12, Cape Town
    Record 2: Ayesha Patel, birthday 12/04/1988, Cape Town

    birthday agrees: 0. city agrees: 0. names differ.
    decision: separate.

Example D: supporting only, uncertain.

    Record 1: Nomsa Khumalo, 14 Example Street, Pretoria, nomsa.k@example.com
    Record 2: N. Khumalo, 14 Example St, Pretoria

    name +1, address +2. No phone, no email on record 2.
    score 3: separate by rules, close enough for an internal possible-duplicate link.
    Supporting evidence alone never merges without the panel.

Example E: mobile shared by many.

    A mobile +27 71 555 0177 appears on 25 organized people (a sales agent's phone).
    It is above common_limit 3, so it counts as connection only.

## Machine-readable rules

```json
{
  "sameAt": 7,
  "relatedAt": 1,
  "uncertainMin": 4,
  "uncertainMax": 6,
  "candidateLimit": 12,
  "mergeNeedsStrong": true,
  "commonLimits": { "mobile": 3, "email": 3, "phone": 3, "full_name": 20 },
  "weights": {
    "name_exact": 2,
    "name_partial": 1,
    "name_family_diff": -1,
    "national_id": 10,
    "national_id_invalid": 2,
    "email": 6,
    "passport": 8,
    "address": 2,
    "identical": 10
  },
  "phoneClasses": {
    "mobile": { "role": "strong", "weight": 7 },
    "mobile_small": { "role": "strong", "weight": 5 },
    "fixed_or_mobile": { "role": "strong", "weight": 4 },
    "landline": { "role": "connection", "weight": 0 },
    "voip": { "role": "connection", "weight": 0 },
    "toll_free": { "role": "connection", "weight": 0 },
    "premium": { "role": "connection", "weight": 0 },
    "shared_cost": { "role": "connection", "weight": 0 },
    "unknown": { "role": "supporting", "weight": 1 },
    "country_unknown": { "role": "supporting", "weight": 1 }
  },
  "facts": [
    { "name": "full_name", "cardinality": "single", "aliases": ["name", "fullname", "full name", "contact name", "customer"], "normalizer": "name", "role": "supporting" },
    { "name": "given_name", "cardinality": "single", "aliases": ["first name", "firstname", "forename"], "normalizer": "name", "role": "supporting" },
    { "name": "family_name", "cardinality": "single", "aliases": ["surname", "last name", "lastname"], "normalizer": "name", "role": "supporting" },
    { "name": "nickname", "cardinality": "multi", "aliases": ["aka", "also known as", "known as"], "normalizer": "name", "role": "supporting" },
    { "name": "phone", "cardinality": "multi", "aliases": ["tel", "telephone", "phone number", "contact number", "phone"], "normalizer": "phone", "role": "identity" },
    { "name": "mobile", "cardinality": "multi", "aliases": ["cell", "cellphone", "mobile number", "cell number", "whatsapp", "mobile"], "normalizer": "phone", "role": "identity" },
    { "name": "landline", "cardinality": "multi", "aliases": ["office", "office tel", "work phone"], "normalizer": "phone", "role": "connection" },
    { "name": "email", "cardinality": "multi", "aliases": ["e-mail", "mail", "email address", "email"], "normalizer": "email", "role": "identity" },
    { "name": "national_id", "cardinality": "multi", "aliases": ["id number", "id no", "identity number", "sa id", "national_id"], "normalizer": "id_number", "role": "identity" },
    { "name": "passport_number", "cardinality": "multi", "aliases": ["passport", "passport no"], "normalizer": "text", "role": "identity" },
    { "name": "date_of_birth", "cardinality": "single", "aliases": ["dob", "birthday", "birth date", "born", "date_of_birth"], "normalizer": "date", "role": "noise" },
    { "name": "address", "cardinality": "multi", "aliases": ["street", "home address", "residential address", "postal address", "address"], "normalizer": "text", "role": "supporting" },
    { "name": "city", "cardinality": "single", "aliases": ["town", "location", "city"], "normalizer": "text", "role": "noise" },
    { "name": "employer", "cardinality": "multi", "aliases": ["company", "organisation", "organization", "works at", "workplace", "employer"], "normalizer": "name", "role": "connection" },
    { "name": "job_title", "cardinality": "single", "aliases": ["role", "position", "title", "job_title"], "normalizer": "text", "role": "noise" },
    { "name": "website", "cardinality": "multi", "aliases": ["url", "homepage", "profile", "website"], "normalizer": "url", "role": "supporting" },
    { "name": "social_handle", "cardinality": "multi", "aliases": ["linkedin", "facebook", "twitter", "instagram", "handle"], "normalizer": "url", "role": "identity" }
  ]
}
```
