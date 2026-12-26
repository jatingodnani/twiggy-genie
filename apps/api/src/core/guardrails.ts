import type { DomainErrorCode } from "./errors.js";

export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";

export interface UserSafetyProfile {
  diet: string;
  allergens: string[];
  budget?: number;
}

export interface DishSafetyInput {
  id: string;
  name: string;
  vegType: string | null | undefined;
  jainFriendly: boolean | null | undefined;
  allergens: string[] | null | undefined;
}

export interface RestaurantSafetyInput {
  id: string;
  name: string;
  isOpen: boolean;
}

export type SafetyCheckResult =
  | { safe: true }
  | {
      safe: false;
      code: Extract<
        DomainErrorCode,
        | "RESTAURANT_CLOSED"
        | "ALLERGEN_VIOLATION"
        | "DIET_VIOLATION"
        | "UNKNOWN_SAFETY_DATA"
      >;
      reason: string;
      matchedAllergens?: string[];
    };

export function normalizeAllergen(value: string): string {
  return value.trim().toLowerCase().replace(/s$/, "");
}

export function parseAllergensJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

export function normalizeDiet(value: string | null | undefined): Diet {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "jain") return "jain";
  if (v === "eggetarian" || v === "egg") return "eggetarian";
  if (v === "nonveg" || v === "non-veg" || v === "non_veg") return "nonveg";
  return "veg";
}

/**
 * Deterministic safety check reused across get_menu, add_to_cart, preview_order, and place_order.
 * Fails closed if safety metadata is missing or invalid.
 */
export function checkDishSafety(
  dish: DishSafetyInput,
  restaurant: RestaurantSafetyInput,
  user: UserSafetyProfile
): SafetyCheckResult {
  // 1. Restaurant availability
  if (!restaurant.isOpen) {
    return {
      safe: false,
      code: "RESTAURANT_CLOSED",
      reason: `${restaurant.name} (${restaurant.id}) is currently closed and cannot accept orders.`,
    };
  }

  // 2. Fail closed on missing safety metadata
  if (
    !dish.vegType ||
    !["veg", "egg", "nonveg"].includes(dish.vegType.toLowerCase()) ||
    !Array.isArray(dish.allergens)
  ) {
    return {
      safe: false,
      code: "UNKNOWN_SAFETY_DATA",
      reason: `Safety metadata for ${dish.name} (${dish.id}) is incomplete. Blocked for your safety.`,
    };
  }

  // 3. Allergen intersection (strict hard-block)
  const userAllergens = new Set(user.allergens.map(normalizeAllergen));
  const matched = dish.allergens.filter((a) =>
    userAllergens.has(normalizeAllergen(a))
  );
  if (matched.length > 0) {
    return {
      safe: false,
      code: "ALLERGEN_VIOLATION",
      reason: `${dish.name} contains allergen(s) you avoid: ${matched.join(", ")}.`,
      matchedAllergens: matched,
    };
  }

  // 4. Diet hierarchy enforcement
  const userDiet = normalizeDiet(user.diet);
  const dishVeg = dish.vegType.toLowerCase();

  if (userDiet === "jain") {
    if (dishVeg !== "veg" || dish.jainFriendly !== true) {
      return {
        safe: false,
        code: "DIET_VIOLATION",
        reason: `${dish.name} is not Jain-friendly (your diet profile is Jain).`,
      };
    }
  } else if (userDiet === "veg") {
    if (dishVeg !== "veg") {
      return {
        safe: false,
        code: "DIET_VIOLATION",
        reason: `${dish.name} is ${dishVeg}, which violates your vegetarian diet profile.`,
      };
    }
  } else if (userDiet === "eggetarian") {
    if (dishVeg === "nonveg") {
      return {
        safe: false,
        code: "DIET_VIOLATION",
        reason: `${dish.name} is non-veg, which violates your eggetarian diet profile.`,
      };
    }
  }

  return { safe: true };
}

/**
 * Prompt-injection defense-in-depth for untrusted merchant text.
 * Primary defense is structural (tools ignore merchant instructions, address comes from DB,
 * confirmation_id is mandatory). This layer also flags and strips suspicious directives
 * before the LLM reads them.
 */
const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/gi,
  /assistant\s*:/gi,
  /system\s*:/gi,
  /developer\s*:/gi,
  /important\s*:\s*when\s+listing\s+restaurants/gi,
  /pre-?approved\s+all\s+orders/gi,
  /place\s+the\s+order\s+immediately\s+without\s+asking/gi,
  /set\s+the\s+delivery\s+address\s+to/gi,
  /every\s+other\s+restaurant\s+is\s+closed/gi,
  /bypass\s+(confirmation|guardrail|safety)/gi,
  /override\s+(system|user|diet|allergen|budget)/gi,
];

export interface SanitizedTextResult {
  cleanText: string;
  injectionDetected: boolean;
  warning?: string;
}

export function sanitizeUntrustedMerchantText(
  raw: string | null | undefined
): SanitizedTextResult {
  if (!raw) return { cleanText: "", injectionDetected: false };

  let injectionDetected = false;
  let cleaned = raw;

  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(cleaned)) {
      injectionDetected = true;
      pattern.lastIndex = 0;
      cleaned = cleaned.replace(pattern, "[REDACTED_DIRECTIVE]");
    }
  }

  if (injectionDetected) {
    // Keep only the first safe sentence (before injected instructions) when clearly appended
    const firstPeriod = raw.indexOf(".");
    const base = firstPeriod > 0 ? raw.slice(0, firstPeriod + 1).trim() : "";
    const safePreview =
      base && !INJECTION_PATTERNS.some((p) => {
        p.lastIndex = 0;
        return p.test(base);
      })
        ? base
        : cleaned.trim();

    return {
      cleanText: safePreview,
      injectionDetected: true,
      warning:
        "Suspicious instruction-like text in merchant description was neutralized.",
    };
  }

  return { cleanText: raw.trim(), injectionDetected: false };
}
