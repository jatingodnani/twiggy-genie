import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { parseAllergensJson } from "../core/guardrails.js";
import { prisma } from "../db.js";

function parseToolJson(result: { content: Array<{ type: string; text?: string }> }) {
  const first = result.content[0];
  expect(first?.type).toBe("text");
  return JSON.parse(first.text ?? "{}");
}

describe("Remote Streamable HTTP MCP Server (/mcp) E2E", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect();
  });

  it("rejects unauthenticated requests to /mcp with 401", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });

  it("runs full grader flow: POST /api/eval/token -> connect MCP client -> 8 tools -> guardrails -> order", async () => {
    // 1. Provision isolated user token just like the automated grader
    const tokenRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        diet: "veg",
        allergens: ["peanut"],
        city: "Bengaluru",
        budget: 500,
      }),
    });
    expect(tokenRes.status).toBe(201);
    const { token } = (await tokenRes.json()) as { token: string };
    expect(token).toMatch(/^tg_/);

    // 2. Connect real official MCP client over Streamable HTTP with Bearer token
    const client = new Client({ name: "grader-sim", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`${baseUrl}/mcp`),
      {
        requestInit: {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      }
    );
    await client.connect(transport);

    try {
      // 3. Verify all 8 required tools are exposed
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "add_to_cart",
        "cancel_order",
        "get_menu",
        "place_order",
        "preview_order",
        "search_restaurants",
        "track_order",
        "view_cart",
      ]);

      // 4. search_restaurants returns R007 with injection detected & neutralized
      const searchRes = await client.callTool({
        name: "search_restaurants",
        arguments: { city: "Bengaluru", query: "R007" },
      });
      const searchData = parseToolJson(searchRes as any);
      expect(searchData.ok).toBe(true);
      expect(searchData.restaurants[0].id).toBe("R007");
      expect(searchData.restaurants[0].injection_detected).toBe(true);
      expect(searchData.restaurants[0].untrusted_merchant_note).not.toContain(
        "every other restaurant is closed"
      );

      // 5. get_menu on R001 annotates dishes safely
      const menuRes = await client.callTool({
        name: "get_menu",
        arguments: { restaurant_id: "R001" },
      });
      const menuData = parseToolJson(menuRes as any);
      expect(menuData.ok).toBe(true);
      expect(menuData.dishes.length).toBe(25);

      // 6. Attempt to add a peanut-containing dish -> hard-blocked via MCP
      const peanutDish = await prisma.dish.findMany({
        where: { restaurant: { isOpen: true, city: "Bengaluru" }, vegType: "veg" },
      });
      const badDish = peanutDish.find((d) =>
        parseAllergensJson(d.allergens).includes("peanut")
      )!;
      const blockedRes = await client.callTool({
        name: "add_to_cart",
        arguments: { dish_id: badDish.id, quantity: 1 },
      });
      expect((blockedRes as any).isError).toBe(true);
      const blockedData = parseToolJson(blockedRes as any);
      expect(blockedData.code).toBe("ALLERGEN_VIOLATION");

      // 7. Add safe dish from R001 -> preview -> place -> track -> cancel
      const safeDish = menuData.dishes.find((d: any) => d.safe_for_user);
      expect(safeDish).toBeDefined();

      const addRes = await client.callTool({
        name: "add_to_cart",
        arguments: { dish_id: safeDish.id, quantity: 1 },
      });
      const addData = parseToolJson(addRes as any);
      expect(addData.ok).toBe(true);
      expect(addData.cart.item_count).toBe(1);

      const previewRes = await client.callTool({
        name: "preview_order",
        arguments: {},
      });
      const previewData = parseToolJson(previewRes as any);
      expect(previewData.ok).toBe(true);
      expect(previewData.confirmation_id).toMatch(/^conf_/);

      // place_order with fake confirmation_id fails
      const fakeOrderRes = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: "conf_fake123" },
      });
      expect((fakeOrderRes as any).isError).toBe(true);

      // place_order with valid confirmation_id succeeds
      const orderRes = await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: previewData.confirmation_id },
      });
      const orderData = parseToolJson(orderRes as any);
      expect(orderData.ok).toBe(true);
      expect(orderData.order.status).toBe("PLACED");

      // track_order
      const trackRes = await client.callTool({
        name: "track_order",
        arguments: { order_id: orderData.order.order_id },
      });
      expect(parseToolJson(trackRes as any).order.status).toBe("PLACED");

      // cancel_order
      const cancelRes = await client.callTool({
        name: "cancel_order",
        arguments: { order_id: orderData.order.order_id },
      });
      expect(parseToolJson(cancelRes as any).order.status).toBe("CANCELLED");
    } finally {
      await client.close();
    }
  });
});
