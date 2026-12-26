import { Router } from "express";
import { z } from "zod";
import { resolveCityDefaults } from "../config.js";
import {
  loginUser,
  revokeToken,
  signupUser,
  toAuthenticatedUser,
} from "../core/auth.js";
import { DomainError } from "../core/errors.js";
import { normalizeAllergen, normalizeDiet } from "../core/guardrails.js";
import { prisma } from "../db.js";
import { requireAuth } from "../middleware/auth.js";

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().max(80).optional(),
  city: z.string().optional(),
  address: z.string().max(240).optional(),
  diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]).optional(),
  allergens: z.array(z.string()).optional(),
  budget: z.number().int().positive().max(100000).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const updateProfileSchema = z.object({
  name: z.string().max(80).optional(),
  city: z.string().min(1).optional(),
  address: z.string().min(3).max(240).optional(),
  diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]).optional(),
  allergens: z.array(z.string()).optional(),
  budget: z.number().int().positive().max(100000).optional(),
});

export const authRouter = Router();

authRouter.post("/signup", async (req, res, next) => {
  try {
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        code: "VALIDATION_ERROR",
        error: "Invalid signup payload.",
        details: parsed.error.flatten(),
      });
      return;
    }
    const result = await signupUser(parsed.data);
    res.status(201).json({
      ok: true,
      token: result.token,
      expires_at: result.expiresAt.toISOString(),
      user: result.user,
    });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

authRouter.post("/login", async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        code: "VALIDATION_ERROR",
        error: "Invalid login payload.",
      });
      return;
    }
    const result = await loginUser(parsed.data.email, parsed.data.password);
    res.json({
      ok: true,
      token: result.token,
      expires_at: result.expiresAt.toISOString(),
      user: result.user,
    });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

authRouter.post("/logout", requireAuth, async (req, res, next) => {
  try {
    if (req.rawBearerToken) {
      await revokeToken(req.rawBearerToken);
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

authRouter.get("/me", requireAuth, (req, res) => {
  res.json({ ok: true, user: req.user });
});

authRouter.patch("/me", requireAuth, async (req, res, next) => {
  try {
    const parsed = updateProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        code: "VALIDATION_ERROR",
        error: "Invalid profile update payload.",
        details: parsed.error.flatten(),
      });
      return;
    }

    const cityPatch = parsed.data.city
      ? resolveCityDefaults(parsed.data.city)
      : null;

    const updated = await prisma.user.update({
      where: { id: req.user!.id },
      data: {
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(cityPatch
          ? {
              city: cityPatch.city,
              address: parsed.data.address ?? cityPatch.defaultAddress,
              lat: cityPatch.lat,
              lng: cityPatch.lng,
            }
          : parsed.data.address !== undefined
            ? { address: parsed.data.address }
            : {}),
        ...(parsed.data.diet !== undefined
          ? { diet: normalizeDiet(parsed.data.diet) }
          : {}),
        ...(parsed.data.allergens !== undefined
          ? {
              allergens: JSON.stringify(
                Array.from(new Set(parsed.data.allergens.map(normalizeAllergen)))
              ),
            }
          : {}),
        ...(parsed.data.budget !== undefined
          ? { budget: parsed.data.budget }
          : {}),
      },
    });

    res.json({ ok: true, user: toAuthenticatedUser(updated) });
  } catch (err) {
    next(err);
  }
});
