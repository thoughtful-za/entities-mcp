import { peoplePhoneWeight } from "./phones.js";
import { rulesFor } from "./skills.js";

function weightOf(rules: SkillRules, key: string, fallback: number): number {
  return rules.weights[key] ?? fallback;
}
import type { EvidenceItem, ExtractedFact, ExtractedRecord, MatchDecision, PairScore, SkillRules } from "./skill-types.js";
import { nameParts, oneDigitApart, roleEmail } from "./text.js";

const NICKNAMES: Array<[string, string]> = [
  ["william", "bill"],
  ["robert", "bob"],
  ["elizabeth", "liz"],
  ["margaret", "peggy"],
  ["james", "jim"],
  ["joseph", "joe"],
  ["katherine", "kate"],
  ["nicholas", "nick"],
  ["alexander", "alex"],
  ["jennifer", "jenny"],
];

function values(record: ExtractedRecord, canonical: string): ExtractedFact[] {
  return record.facts.filter((fact) => fact.canonical === canonical && !fact.placeholder);
}

function phones(record: ExtractedRecord): ExtractedFact[] {
  return record.facts.filter((fact) => ["phone", "mobile", "landline"].includes(fact.canonical) && !fact.placeholder);
}

function shared(a: ExtractedFact[], b: ExtractedFact[]): ExtractedFact[] {
  const right = new Set(b.map((fact) => fact.normalized));
  return a.filter((fact) => right.has(fact.normalized));
}

function nicknameMatch(a: string, b: string): boolean {
  return NICKNAMES.some(([x, y]) => (a === x && b === y) || (a === y && b === x));
}

function comparePeopleNames(left: ExtractedRecord, right: ExtractedRecord, rules: SkillRules): { weight: number; different: boolean; exact: boolean } {
  const a = values(left, "full_name")[0]?.normalized ?? "";
  const b = values(right, "full_name")[0]?.normalized ?? "";
  if (!a || !b) return { weight: 0, different: false, exact: false };
  const pa = nameParts(a);
  const pb = nameParts(b);
  const swapped = [...pa].reverse().join(" ") === pb.join(" ");
  if (a === b || swapped) return { weight: weightOf(rules, "name_exact", 2), different: false, exact: true };
  const fa = pa[pa.length - 1] ?? "";
  const fb = pb[pb.length - 1] ?? "";
  const ia = pa[0]?.[0] ?? "";
  const ib = pb[0]?.[0] ?? "";
  if (fa && fa === fb && ia && ia === ib) return { weight: weightOf(rules, "name_partial", 1), different: false, exact: false };
  if (pa[0] && pb[0] && fa === fb && nicknameMatch(pa[0], pb[0])) return { weight: weightOf(rules, "name_partial", 1), different: false, exact: false };
  if (fa && fb && fa !== fb) return { weight: weightOf(rules, "name_family_diff", -1), different: true, exact: false };
  return { weight: 0, different: a !== b, exact: false };
}

function branchName(name: string): { base: string; branch?: string } {
  const match = name.match(/^(.*?)(?:\s+)(cape town|durban|johannesburg|pretoria|.+?)\s+(branch|store|depot)$/i);
  if (!match) return { base: name };
  return { base: match[1]!.trim(), branch: `${match[2]} ${match[3]}`.toLowerCase() };
}

export function scorePair(
  left: ExtractedRecord,
  right: ExtractedRecord,
  skillId: string,
  counts: Record<string, number> = {},
  rulesOverride?: SkillRules,
): PairScore {
  const rules = rulesOverride ?? rulesFor(skillId);
  const evidence: EvidenceItem[] = [];
  let score = 0;
  let strongIdentity = false;
  let contradiction = false;
  let blockingContradiction = false;
  let connection = false;
  let supportingSum = 0;
  let relatedReason: string | undefined;
  let clearlyDifferentName = false;

  const add = (item: EvidenceItem) => {
    evidence.push(item);
    score += item.weight;
    if (item.class === "strong") strongIdentity = true;
    if (item.class === "supporting") supportingSum += Math.max(0, item.weight);
    if (item.class === "connection") {
      connection = true;
      relatedReason = relatedReason ?? item.reason;
    }
    if (item.class === "contradiction") contradiction = true;
  };

  if (left.identicalKey && left.identicalKey === right.identicalKey) {
    add({ fact: "content", value: left.identicalKey, class: "strong", weight: weightOf(rules, "identical", 10), reason: "Identical normalized content" });
  }

  if (skillId === "people") scorePeople(left, right, rules, counts, add, (value) => {
    clearlyDifferentName = value;
  });
  else if (skillId === "organization") scoreOrg(left, right, rules, counts, add, (reason) => {
    relatedReason = reason;
    connection = true;
  }, () => {
    contradiction = true;
  });
  else if (skillId === "product") scoreProduct(left, right, rules, add, () => {
    contradiction = true;
    blockingContradiction = true;
    relatedReason = "variant of same model";
    connection = true;
  });
  else scoreGeneric(left, right, rules, counts, add);

  let decision: MatchDecision = "separate";
  if (blockingContradiction || (contradiction && skillId === "product")) decision = "separate";
  else if (contradiction && strongIdentity) decision = "uncertain";
  else if (contradiction) decision = "separate";
  else if (skillId === "people" && strongIdentity && clearlyDifferentName) decision = "uncertain";
  else if (score >= rules.sameAt && (strongIdentity || (!rules.mergeNeedsStrong && supportingSum >= 3))) decision = "same";
  else if (supportingSum >= 5 && !strongIdentity) decision = "uncertain";
  else if (score >= rules.uncertainMin && score <= rules.uncertainMax) decision = "uncertain";
  else if (connection && (score >= rules.relatedAt || (supportingSum === 0 && !strongIdentity))) decision = "related";
  else if (score >= 2 && supportingSum >= 2) decision = "separate";
  else decision = "separate";

  if (decision === "same" && rules.mergeNeedsStrong && !strongIdentity) decision = "uncertain";
  if (skillId === "organization" && decision !== "same" && score >= rules.sameAt && supportingSum >= 3) {
    decision = strongIdentity || supportingSum >= 4 ? "same" : decision;
  }

  return {
    leftId: left.id,
    rightId: right.id,
    score,
    decision,
    strongIdentity,
    contradiction,
    blockingContradiction,
    connection,
    supportingSum,
    clearlyDifferentName,
    relatedReason,
    evidence,
  };
}

function scorePeople(
  left: ExtractedRecord,
  right: ExtractedRecord,
  rules: SkillRules,
  counts: Record<string, number>,
  add: (item: EvidenceItem) => void,
  setDifferent: (value: boolean) => void,
): void {
  const names = comparePeopleNames(left, right, rules);
  setDifferent(names.different && !names.exact);
  if (names.weight !== 0) {
    const nameCount = counts[`full_name:${values(left, "full_name")[0]?.normalized ?? ""}`] ?? 1;
    const weight = nameCount > (rules.commonLimits.full_name ?? 20) ? 0 : names.weight;
    add({
      fact: "full_name",
      value: values(left, "full_name")[0]?.normalized ?? "",
      class: weight > 0 ? "supporting" : "noise",
      weight,
      reason: names.exact ? "Exact name match" : names.weight > 0 ? "Family name and initial or nickname agree" : "Family names differ",
    });
  }

  for (const phone of shared(phones(left), phones(right))) {
    const count = counts[`phone:${phone.normalized}`] ?? 2;
    const classified = rules.phoneClasses[phone.phoneClass ?? "unknown"] ?? peoplePhoneWeight(phone.phoneClass ?? "unknown");
    const common = count > (rules.commonLimits.mobile ?? 3);
    if (common || classified.role === "connection") {
      add({
        fact: "phone",
        value: phone.normalized,
        class: "connection",
        weight: 0,
        reason: common ? "Phone is shared by many people" : "Landline, VoIP or switchboard is connection only",
      });
    } else {
      add({
        fact: "phone",
        value: phone.normalized,
        class: classified.role === "strong" ? "strong" : "supporting",
        weight: classified.weight,
        reason: "Personal mobile agrees",
      });
    }
  }

  const leftIds = values(left, "national_id");
  const rightIds = values(right, "national_id");
  if (leftIds.length && rightIds.length) {
    const same = shared(leftIds, rightIds)[0];
    if (same) {
      add({
        fact: "national_id",
        value: same.normalized,
        class: same.invalidCheck ? "supporting" : "strong",
        weight: same.invalidCheck ? weightOf(rules, "national_id_invalid", 2) : weightOf(rules, "national_id", 10),
        reason: same.invalidCheck ? "National ID agrees but check digit is invalid" : "Valid national ID agrees",
      });
    } else if (leftIds.some((fact) => !fact.invalidCheck) && rightIds.some((fact) => !fact.invalidCheck)) {
      add({ fact: "national_id", value: leftIds[0]!.normalized, class: "contradiction", weight: 0, reason: "Different valid national IDs" });
    }
  }

  for (const email of shared(values(left, "email"), values(right, "email"))) {
    const count = counts[`email:${email.normalized}`] ?? 2;
    if (roleEmail(email.normalized) || count > (rules.commonLimits.email ?? 3)) {
      add({ fact: "email", value: email.normalized, class: "connection", weight: 0, reason: "Role or common email is connection only" });
    } else {
      add({ fact: "email", value: email.normalized, class: "strong", weight: weightOf(rules, "email", 6), reason: "Personal email agrees" });
    }
  }

  if (shared(values(left, "address"), values(right, "address")).length) {
    add({ fact: "address", value: values(left, "address")[0]!.normalized, class: "supporting", weight: weightOf(rules, "address", 2), reason: "Address agrees" });
  }

  const dobL = values(left, "date_of_birth")[0]?.normalized;
  const dobR = values(right, "date_of_birth")[0]?.normalized;
  if (dobL && dobR) {
    if (dobL === dobR) add({ fact: "date_of_birth", value: dobL, class: "noise", weight: 0, reason: "Birthday alone tells nothing" });
    else if (!oneDigitApart(dobL, dobR)) {
      add({ fact: "date_of_birth", value: dobL, class: "contradiction", weight: 0, reason: "Different full birth dates" });
    }
  }

  if (shared(values(left, "city"), values(right, "city")).length) {
    add({ fact: "city", value: values(left, "city")[0]!.normalized, class: "noise", weight: 0, reason: "City alone tells nothing" });
  }
  if (shared(values(left, "employer"), values(right, "employer")).length) {
    add({ fact: "employer", value: values(left, "employer")[0]!.normalized, class: "connection", weight: 0, reason: "same employer" });
  }
  if (shared(values(left, "passport_number"), values(right, "passport_number")).length) {
    add({ fact: "passport_number", value: values(left, "passport_number")[0]!.normalized, class: "strong", weight: weightOf(rules, "passport", 8), reason: "Passport agrees" });
  }
}

function scoreOrg(
  left: ExtractedRecord,
  right: ExtractedRecord,
  rules: SkillRules,
  counts: Record<string, number>,
  add: (item: EvidenceItem) => void,
  setRelated: (reason: string) => void,
  setContradiction: () => void,
): void {
  const nameL = values(left, "legal_name")[0]?.normalized ?? values(left, "trading_name")[0]?.normalized ?? "";
  const nameR = values(right, "legal_name")[0]?.normalized ?? values(right, "trading_name")[0]?.normalized ?? "";
  const branchL = branchName(nameL);
  const branchR = branchName(nameR);
  if (branchL.branch && branchR.branch && branchL.base === branchR.base && branchL.branch !== branchR.branch) {
    setRelated("branch of same organization");
    add({ fact: "branch", value: branchL.branch, class: "connection", weight: 0, reason: "branch of same organization" });
    return;
  }
  if (nameL && nameR) {
    if (nameL === nameR || branchL.base === branchR.base) add({ fact: "legal_name", value: nameL, class: "supporting", weight: weightOf(rules, "name_exact", 3), reason: "Organization name agrees" });
    else if (nameL.includes(nameR) || nameR.includes(nameL)) add({ fact: "legal_name", value: nameL, class: "supporting", weight: weightOf(rules, "name_partial", 1), reason: "Organization names overlap" });
  }

  const regL = values(left, "registration_number");
  const regR = values(right, "registration_number");
  if (regL.length && regR.length) {
    if (shared(regL, regR).length) add({ fact: "registration_number", value: regL[0]!.normalized, class: "strong", weight: weightOf(rules, "registration_number", 10), reason: "Registration number agrees" });
    else {
      setContradiction();
      add({ fact: "registration_number", value: regL[0]!.normalized, class: "contradiction", weight: 0, reason: "Different registration numbers" });
      if (nameL && nameR && (nameL === nameR || nameL.includes(nameR) || nameR.includes(nameL))) setRelated("related company");
    }
  }

  if (shared(values(left, "vat_number"), values(right, "vat_number")).length) {
    add({ fact: "vat_number", value: values(left, "vat_number")[0]!.normalized, class: "strong", weight: weightOf(rules, "vat_number", 8), reason: "VAT number agrees" });
  }
  if (shared(values(left, "website"), values(right, "website")).length) {
    add({ fact: "website", value: values(left, "website")[0]!.normalized, class: "strong", weight: weightOf(rules, "website", 6), reason: "Website domain agrees" });
  }
  if (shared(values(left, "email"), values(right, "email")).length) {
    add({ fact: "email", value: values(left, "email")[0]!.normalized, class: "supporting", weight: weightOf(rules, "email", 4), reason: "Email agrees" });
  }
  for (const phone of shared(phones(left), phones(right))) {
    const count = counts[`phone:${phone.normalized}`] ?? 2;
    if (count > (rules.commonLimits.phone ?? 3)) {
      add({ fact: "phone", value: phone.normalized, class: "connection", weight: 0, reason: "shared contact" });
    } else {
      add({ fact: "phone", value: phone.normalized, class: "supporting", weight: weightOf(rules, "phone", 3), reason: "Organization phone agrees" });
    }
  }
  if (shared(values(left, "address"), values(right, "address")).length) {
    add({ fact: "address", value: values(left, "address")[0]!.normalized, class: "supporting", weight: weightOf(rules, "address", 2), reason: "Address agrees" });
  }
}

function scoreProduct(
  left: ExtractedRecord,
  right: ExtractedRecord,
  rules: SkillRules,
  add: (item: EvidenceItem) => void,
  variantConflict: () => void,
): void {
  const gtinL = values(left, "gtin");
  const gtinR = values(right, "gtin");
  if (gtinL.length && gtinR.length) {
    const same = shared(gtinL, gtinR)[0];
    if (same) add({ fact: "gtin", value: same.normalized, class: same.invalidCheck ? "supporting" : "strong", weight: same.invalidCheck ? weightOf(rules, "gtin_invalid", 1) : weightOf(rules, "gtin", 10), reason: "GTIN agrees" });
    else add({ fact: "gtin", value: gtinL[0]!.normalized, class: "contradiction", weight: 0, reason: "Different GTINs" });
  }
  const brandSame = values(left, "brand")[0]?.normalized && values(left, "brand")[0]?.normalized === values(right, "brand")[0]?.normalized;
  if (brandSame) add({ fact: "brand", value: values(left, "brand")[0]!.normalized, class: "supporting", weight: weightOf(rules, "brand", 1), reason: "Brand agrees" });
  const skuSame = shared(values(left, "sku"), values(right, "sku"))[0];
  if (skuSame) {
    const sameSource = left.source && left.source === right.source;
    add({
      fact: "sku",
      value: skuSame.normalized,
      class: brandSame || sameSource ? "strong" : "supporting",
      weight: brandSame || sameSource ? weightOf(rules, "sku_same", 7) : weightOf(rules, "sku_other", 1),
      reason: brandSame || sameSource ? "SKU agrees for the same brand or source" : "SKU agrees across brands",
    });
  }
  const mpnSame = shared(values(left, "mpn"), values(right, "mpn"))[0];
  if (mpnSame && brandSame) add({ fact: "mpn", value: mpnSame.normalized, class: "strong", weight: weightOf(rules, "mpn", 8), reason: "MPN agrees with brand" });
  if (shared(values(left, "url"), values(right, "url")).length) {
    add({ fact: "url", value: values(left, "url")[0]!.normalized, class: "strong", weight: weightOf(rules, "url", 6), reason: "Product page agrees" });
  }
  const nameL = values(left, "product_name")[0]?.normalized;
  const nameR = values(right, "product_name")[0]?.normalized;
  if (nameL && nameR && (nameL === nameR || nameL.includes(nameR) || nameR.includes(nameL))) {
    add({ fact: "product_name", value: nameL, class: "supporting", weight: weightOf(rules, "product_name", 2), reason: "Product name agrees" });
  }
  const varL = values(left, "variant").map((fact) => fact.normalized).sort().join("|");
  const varR = values(right, "variant").map((fact) => fact.normalized).sort().join("|");
  if (varL && varR) {
    if (varL === varR) add({ fact: "variant", value: varL, class: "supporting", weight: weightOf(rules, "variant", 1), reason: "Variant agrees" });
    else {
      add({ fact: "variant", value: varL, class: "contradiction", weight: 0, reason: "Variant differs" });
      variantConflict();
    }
  }
}

function scoreGeneric(
  left: ExtractedRecord,
  right: ExtractedRecord,
  rules: SkillRules,
  counts: Record<string, number>,
  add: (item: EvidenceItem) => void,
): void {
  if (shared(values(left, "email"), values(right, "email")).length) {
    const email = shared(values(left, "email"), values(right, "email"))[0]!;
    add({
      fact: "email",
      value: email.normalized,
      class: roleEmail(email.normalized) ? "connection" : "strong",
      weight: roleEmail(email.normalized) ? 0 : weightOf(rules, "email", 6),
      reason: "Email agrees",
    });
  }
  for (const phone of shared(phones(left), phones(right))) {
    const count = counts[`phone:${phone.normalized}`] ?? 2;
    add({
      fact: "phone",
      value: phone.normalized,
      class: count > (rules.commonLimits.phone ?? 3) ? "connection" : "supporting",
      weight: count > (rules.commonLimits.phone ?? 3) ? 0 : weightOf(rules, "phone", 2),
      reason: "Phone agrees",
    });
  }
  if (shared(values(left, "url"), values(right, "url")).length || shared(values(left, "website"), values(right, "website")).length) {
    add({ fact: "url", value: "url", class: "strong", weight: weightOf(rules, "url", 5), reason: "URL agrees" });
  }
  const nameL = values(left, "name")[0]?.normalized ?? values(left, "full_name")[0]?.normalized;
  const nameR = values(right, "name")[0]?.normalized ?? values(right, "full_name")[0]?.normalized;
  if (nameL && nameR && nameL === nameR) add({ fact: "name", value: nameL, class: "supporting", weight: weightOf(rules, "name", 2), reason: "Name agrees" });
}
