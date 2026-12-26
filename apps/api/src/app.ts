import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { CONFIG } from "./config.js";
import { DomainError } from "./core/errors.js";
import { handleMcpMethodNotAllowed, handleMcpPost } from "./mcp/server.js";
import { requireAuth } from "./middleware/auth.js";
import { authRouter } from "./routes/auth.js";
import { commerceRouter } from "./routes/commerce.js";
import { evalRouter } from "./routes/eval.js";

export function createApp() {
  const app = express();

  app.use(
    cors({
      origin: CONFIG.corsOrigin === "*" ? true : CONFIG.corsOrigin.split(","),
      credentials: true,
    })
  );
  app.use(express.json({ limit: "1mb" }));

  // Public health check
  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      service: "twiggy-genie-api",
      mcp_endpoint: "/mcp",
      timestamp: new Date().toISOString(),
    });
  });

  // Automated grader token provisioning (public by contract)
  app.use("/api/eval", evalRouter);

  // User auth & profile
  app.use("/api/auth", authRouter);

  // Authenticated commerce REST API (used by Genie web UI)
  app.use("/api", commerceRouter);

  // Authenticated remote Streamable HTTP MCP server
  app.post("/mcp", requireAuth, handleMcpPost);
  app.get("/mcp", requireAuth, handleMcpMethodNotAllowed);
  app.delete("/mcp", requireAuth, handleMcpMethodNotAllowed);

  // 404 handler
  app.use((_req, res) => {
    res.status(404).json({
      ok: false,
      code: "NOT_FOUND",
      error: "Route not found.",
    });
  });

  // Centralized error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    console.error("[api] unhandled error:", err);
    res.status(500).json({
      ok: false,
      code: "INTERNAL_ERROR",
      error: "An unexpected server error occurred.",
    });
  });

  return app;
}
