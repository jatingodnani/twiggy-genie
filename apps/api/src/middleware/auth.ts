import type { Request, Response, NextFunction } from "express";
import {
  resolveUserFromBearerToken,
  type AuthenticatedUser,
} from "../core/auth.js";
import { DomainError } from "../core/errors.js";

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      rawBearerToken?: string;
    }
  }
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    const user = await resolveUserFromBearerToken(authHeader);
    req.user = user;
    req.rawBearerToken = authHeader?.slice(7).trim();
    next();
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    res.status(401).json({
      ok: false,
      code: "UNAUTHORIZED",
      error: "Authentication required.",
    });
  }
}
