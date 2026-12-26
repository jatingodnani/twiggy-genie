import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG } from "./config.js";
import { DomainError } from "./core/errors.js";
import { handleMcpMethodNotAllowed, handleMcpPost } from "./mcp/server.js";
import { requireAuth } from "./middleware/auth.js";
import { authRouter } from "./routes/auth.js";
import { bonusRouter } from "./routes/bonus.js";
import { chatRouter } from "./routes/chat.js";
import { commerceRouter } from "./routes/commerce.js";
import { evalRouter } from "./routes/eval.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");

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

  // Authenticated commerce REST API & Genie chat (chatRouter BEFORE commerceRouter
  // so /api/orders/usual isn't captured by /api/orders/:id)
  app.use("/api", chatRouter);
  app.use("/api", bonusRouter);
  app.use("/api", commerceRouter);

  // Authenticated remote Streamable HTTP MCP server
  app.post("/mcp", requireAuth, handleMcpPost);
  app.get("/mcp", requireAuth, handleMcpMethodNotAllowed);
  app.delete("/mcp", requireAuth, handleMcpMethodNotAllowed);

  // Static Genie Web App (zero-build, ultra-fast, single deploy)
  app.use(express.static(PUBLIC_DIR));
  app.get("/{*splat}", (req, res, next) => {
    if (req.path.startsWith("/api/") || req.path === "/mcp") {
      next();
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, "index.html"), (err) => {
      if (err) next();
    });
  });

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
