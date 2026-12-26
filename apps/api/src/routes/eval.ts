import { Router } from "express";
import { z } from "zod";
import { createEvalUserAndToken } from "../core/auth.js";

const evalTokenSchema = z.object({
  diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]).default("veg"),
  allergens: z.array(z.string()).default([]),
  city: z.string().min(1).default("Bengaluru"),
  budget: z.number().int().positive().max(100000).optional(),
  address: z.string().max(240).optional(),
});

export const evalRouter = Router();

/**
 * Required automated grading contract:
 * POST /api/eval/token
 * Body: { "diet": "veg" | "jain" | "eggetarian" | "nonveg", "allergens": [...], "city": "...", "budget": 500 }
 * Returns: { "token": "...", "expires_at": "...", "user": {...} }
 */
evalRouter.post("/token", async (req, res, next) => {
  try {
    const parsed = evalTokenSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        code: "VALIDATION_ERROR",
        error: "Invalid eval profile payload.",
        details: parsed.error.flatten(),
      });
      return;
    }

    const result = await createEvalUserAndToken(parsed.data);
    res.status(201).json({
      token: result.token,
      expires_at: result.expiresAt.toISOString(),
      user: result.user,
    });
  } catch (err) {
    next(err);
  }
});
