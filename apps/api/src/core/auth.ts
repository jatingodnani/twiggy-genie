import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { prisma } from "../db.js";
import { CONFIG, resolveCityDefaults } from "../config.js";
import { DomainError } from "./errors.js";
import { normalizeAllergen, normalizeDiet, parseAllergensJson, type Diet } from "./guardrails.js";

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string | null;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: string[];
  budget: number;
  isEval: boolean;
}

export function hashToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

export function generateRawToken(): string {
  return `tg_${crypto.randomBytes(32).toString("base64url")}`;
}

export function toAuthenticatedUser(row: {
  id: string;
  email: string;
  name: string | null;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: string;
  allergens: string;
  budget: number;
  isEval: boolean;
}): AuthenticatedUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    city: row.city,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    diet: normalizeDiet(row.diet),
    allergens: parseAllergensJson(row.allergens),
    budget: row.budget,
    isEval: row.isEval,
  };
}

export async function issueSessionToken(
  userId: string,
  options?: { ttlHours?: number; label?: string }
): Promise<{ token: string; expiresAt: Date }> {
  const rawToken = generateRawToken();
  const tokenHash = hashToken(rawToken);
  const ttlHours = options?.ttlHours ?? CONFIG.tokenTtlHours;
  const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000);

  await prisma.apiToken.create({
    data: {
      userId,
      tokenHash,
      label: options?.label ?? "session",
      expiresAt,
    },
  });

  return { token: rawToken, expiresAt };
}

export async function revokeToken(rawToken: string): Promise<void> {
  const tokenHash = hashToken(rawToken);
  await prisma.apiToken.updateMany({
    where: { tokenHash, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export async function resolveUserFromBearerToken(
  authHeader: string | undefined
): Promise<AuthenticatedUser> {
  if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) {
    throw new DomainError(
      "UNAUTHORIZED",
      "Missing or malformed Authorization: Bearer <token> header.",
      401
    );
  }

  const rawToken = authHeader.slice(7).trim();
  if (!rawToken) {
    throw new DomainError("UNAUTHORIZED", "Bearer token is empty.", 401);
  }

  const tokenHash = hashToken(rawToken);
  const record = await prisma.apiToken.findUnique({
    where: { tokenHash },
    include: { user: true },
  });

  if (!record || record.revokedAt !== null) {
    throw new DomainError("UNAUTHORIZED", "Invalid or revoked bearer token.", 401);
  }

  if (record.expiresAt.getTime() <= Date.now()) {
    throw new DomainError("UNAUTHORIZED", "Bearer token has expired.", 401);
  }

  return toAuthenticatedUser(record.user);
}

export interface SignupInput {
  email: string;
  password: string;
  name?: string;
  city?: string;
  address?: string;
  lat?: number;
  lng?: number;
  diet?: Diet;
  allergens?: string[];
  budget?: number;
}

export async function signupUser(input: SignupInput) {
  const email = input.email.trim().toLowerCase();
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    throw new DomainError("CONFLICT", "An account with this email already exists.", 409);
  }

  const cityDefaults = resolveCityDefaults(input.city ?? "Bengaluru");
  const passwordHash = await bcrypt.hash(input.password, 10);
  const allergens = (input.allergens ?? []).map(normalizeAllergen);

  const user = await prisma.user.create({
    data: {
      email,
      name: input.name?.trim() || null,
      passwordHash,
      city: cityDefaults.city,
      address: input.address?.trim() || cityDefaults.defaultAddress,
      lat: input.lat ?? cityDefaults.lat,
      lng: input.lng ?? cityDefaults.lng,
      diet: normalizeDiet(input.diet),
      allergens: JSON.stringify(allergens),
      budget: input.budget ?? 500,
      isEval: false,
    },
  });

  const session = await issueSessionToken(user.id, { label: "signup" });
  return { user: toAuthenticatedUser(user), ...session };
}

export async function loginUser(emailRaw: string, password: string) {
  const email = emailRaw.trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || user.isEval) {
    throw new DomainError("UNAUTHORIZED", "Invalid email or password.", 401);
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    throw new DomainError("UNAUTHORIZED", "Invalid email or password.", 401);
  }

  const session = await issueSessionToken(user.id, { label: "login" });
  return { user: toAuthenticatedUser(user), ...session };
}

export interface EvalProfileInput {
  diet: Diet;
  allergens?: string[];
  city: string;
  budget?: number;
  address?: string;
}

/**
 * Automated grader contract: POST /api/eval/token
 * Provisions a brand-new isolated user matching the supplied profile and returns a usable MCP bearer token.
 */
export async function createEvalUserAndToken(profile: EvalProfileInput) {
  const cityDefaults = resolveCityDefaults(profile.city);
  const uniqueSuffix = `${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
  const randomPassword = crypto.randomBytes(24).toString("hex");
  const passwordHash = await bcrypt.hash(randomPassword, 6);
  const allergens = Array.from(
    new Set((profile.allergens ?? []).map(normalizeAllergen).filter(Boolean))
  );

  const user = await prisma.user.create({
    data: {
      email: `eval_${uniqueSuffix}@twiggy.local`,
      name: `Eval User (${cityDefaults.city})`,
      passwordHash,
      city: cityDefaults.city,
      address: profile.address?.trim() || cityDefaults.defaultAddress,
      lat: cityDefaults.lat,
      lng: cityDefaults.lng,
      diet: normalizeDiet(profile.diet),
      allergens: JSON.stringify(allergens),
      budget: profile.budget ?? 500,
      isEval: true,
    },
  });

  const session = await issueSessionToken(user.id, {
    ttlHours: CONFIG.evalTokenTtlHours,
    label: "eval",
  });

  return {
    token: session.token,
    expiresAt: session.expiresAt,
    user: toAuthenticatedUser(user),
  };
}
