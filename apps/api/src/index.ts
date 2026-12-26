import { createApp } from "./app.js";
import { CONFIG } from "./config.js";
import { startOrderSimulator, stopOrderSimulator } from "./core/simulator.js";
import { prisma } from "./db.js";

const app = createApp();

const server = app.listen(CONFIG.port, () => {
  console.log(`Twiggy Genie API running on http://localhost:${CONFIG.port}`);
  console.log(`MCP Streamable HTTP endpoint: http://localhost:${CONFIG.port}/mcp`);
  console.log(`Eval token endpoint: POST http://localhost:${CONFIG.port}/api/eval/token`);
  startOrderSimulator();
});

async function shutdown(signal: string) {
  console.log(`\nReceived ${signal}, shutting down...`);
  stopOrderSimulator();
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
