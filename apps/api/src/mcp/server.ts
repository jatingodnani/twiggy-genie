import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Request, Response } from "express";
import { createTwiggyMcpServer } from "./tools.js";

/**
 * Stateless Streamable HTTP MCP handler.
 * requireAuth middleware has already verified the bearer token on EVERY incoming HTTP request
 * and attached req.user before this runs — so there is zero session-hijacking risk and instant
 * token revocation works across all requests.
 */
export async function handleMcpPost(
  req: Request,
  res: Response
): Promise<void> {
  const user = req.user;
  if (!user) {
    res.status(401).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Unauthorized" },
      id: null,
    });
    return;
  }

  const server = createTwiggyMcpServer(user);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("[mcp] request error:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal MCP server error" },
        id: null,
      });
    }
  }
}

export function handleMcpMethodNotAllowed(_req: Request, res: Response): void {
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Method not allowed. Use POST /mcp with Streamable HTTP.",
    },
    id: null,
  });
}
