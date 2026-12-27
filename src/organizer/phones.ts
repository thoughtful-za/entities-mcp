import { parsePhoneNumberFromString, type NumberType } from "libphonenumber-js";
import type { PhoneClass } from "./skill-types.js";
import { isPlaceholder } from "./text.js";

export interface NormalizedPhone {
  e164: string;
  digits: string;
  phoneClass: PhoneClass;
  extension: boolean;
  countryUnknown: boolean;
}

function stripExt(raw: string): { body: string; extension: boolean } {
  const match = raw.match(/^(.*?)(?:\s*(?:ext\.?|x|#)\s*\d+)\s*$/i);
  if (match) return { body: match[1]!.trim(), extension: true };
  return { body: raw, extension: false };
}

function saClass(national: string): PhoneClass {
  const two = national.slice(0, 2);
  const three = national.slice(0, 3);
  const n = Number(two);
  if ((n >= 60 && n <= 79) || (n >= 81 && n <= 84)) return "mobile";
  if (two === "85") return "mobile_small";
  if (
    (n >= 10 && n <= 18) ||
    (n >= 21 && n <= 23) ||
    two === "27" ||
    two === "28" ||
    (n >= 31 && n <= 36) ||
    two === "39" ||
    (n >= 40 && n <= 49) ||
    two === "51" ||
    two === "53" ||
    two === "54" ||
    (n >= 56 && n <= 58)
  ) {
    return "landline";
  }
  if (two === "87") return "voip";
  if (three === "860" || three === "861") return "shared_cost";
  if (two === "80") return "toll_free";
  if ((n >= 862 && n <= 869) || (n >= 90 && n <= 92) || three.startsWith("86") || three.startsWith("90")) return "premium";
  return "unknown";
}

function fromLibrary(type: NumberType | undefined): PhoneClass {
  if (type === "MOBILE" || type === "PERSONAL_NUMBER") return "mobile";
  if (type === "FIXED_LINE_OR_MOBILE") return "fixed_or_mobile";
  if (type === "FIXED_LINE" || type === "VOIP" || type === "UAN") return type === "VOIP" ? "voip" : "landline";
  if (type === "TOLL_FREE") return "toll_free";
  if (type === "PREMIUM_RATE") return "premium";
  if (type === "SHARED_COST") return "shared_cost";
  return "unknown";
}

export function normalizePhone(raw: string): NormalizedPhone | null {
  if (isPlaceholder(raw)) return null;
  const { body, extension } = stripExt(raw);
  let compact = body.replace(/[^\d+]/g, "");
  if (compact.startsWith("00")) compact = `+${compact.slice(2)}`;
  const digitsOnly = compact.replace(/\D/g, "");
  if (digitsOnly.length < 7 || digitsOnly.length > 15) return null;

  let e164 = "";
  let countryUnknown = false;
  if (compact.startsWith("+27") || (digitsOnly.startsWith("27") && digitsOnly.length === 11) || (digitsOnly.startsWith("0") && digitsOnly.length === 10)) {
    const national = compact.startsWith("+27")
      ? digitsOnly.slice(2)
      : digitsOnly.startsWith("27")
        ? digitsOnly.slice(2)
        : digitsOnly.slice(1);
    if (national.length !== 9) return null;
    e164 = `+27${national}`;
  } else if (compact.startsWith("+")) {
    e164 = `+${digitsOnly}`;
  } else {
    countryUnknown = true;
    e164 = digitsOnly;
  }

  let phoneClass: PhoneClass = countryUnknown ? "country_unknown" : "unknown";
  if (e164.startsWith("+27") && e164.length === 12) {
    phoneClass = saClass(e164.slice(3));
  } else if (!countryUnknown) {
    const parsed = parsePhoneNumberFromString(e164);
    phoneClass = fromLibrary(parsed?.getType());
  }
  if (extension) phoneClass = "landline";
  return { e164, digits: e164.replace(/\D/g, ""), phoneClass, extension, countryUnknown };
}

export function peoplePhoneWeight(phoneClass: PhoneClass): { weight: number; role: "strong" | "supporting" | "connection" } {
  if (phoneClass === "mobile") return { weight: 7, role: "strong" };
  if (phoneClass === "mobile_small") return { weight: 5, role: "strong" };
  if (phoneClass === "fixed_or_mobile") return { weight: 4, role: "strong" };
  if (phoneClass === "country_unknown" || phoneClass === "unknown") return { weight: 1, role: "supporting" };
  return { weight: 0, role: "connection" };
}
