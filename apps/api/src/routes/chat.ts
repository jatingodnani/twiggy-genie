import { Router } from "express";
import { z } from "zod";
import { runGenieTurn } from "../agent/genie.js";
import { CONFIG } from "../config.js";
import { listUserOrders } from "../core/orders.js";
import { requireAuth } from "../middleware/auth.js";

export const chatRouter = Router();
chatRouter.use(requireAuth);

const chatSchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().min(1).max(4000),
      })
    )
    .min(1)
    .max(40),
});

/**
 * G1: Streaming Genie chat endpoint over SSE with real-time tool-call trace
 * and deterministic guardrail badges.
 */
chatRouter.post("/chat/stream", async (req, res) => {
  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      ok: false,
      code: "VALIDATION_ERROR",
      error: "Invalid chat payload.",
      details: parsed.error.flatten(),
    });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const send = (payload: unknown) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  try {
    const port = (req.socket.localPort || CONFIG.port);
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;

    await runGenieTurn({
      user: req.user!,
      bearerToken: req.rawBearerToken!,
      mcpUrl,
      messages: parsed.data.messages,
      onEvent: (event) => send(event),
    });
  } catch (err) {
    send({
      type: "error",
      error: err instanceof Error ? err.message : "Agent request failed.",
    });
  } finally {
    res.end();
  }
});

/**
 * G2: Preference memory from past orders ("Order your usual from ...?").
 */
chatRouter.get("/orders/usual", async (req, res, next) => {
  try {
    const orders = await listUserOrders(req.user!, 25);
    if (orders.length === 0) {
      res.json({ ok: true, usual: null });
      return;
    }

    // Rank most frequently ordered restaurant + most ordered dish
    const restCounts = new Map<
      string,
      { count: number; restaurant: (typeof orders)[0]["restaurant"]; lastItems: (typeof orders)[0]["items"] }
    >();
    for (const o of orders) {
      if (o.status === "CANCELLED") continue;
      const existing = restCounts.get(o.restaurant.id);
      if (existing) {
        existing.count++;
      } else {
        restCounts.set(o.restaurant.id, {
          count: 1,
          restaurant: o.restaurant,
          lastItems: o.items,
        });
      }
    }

    const top = Array.from(restCounts.values()).sort((a, b) => b.count - a.count)[0];
    res.json({
      ok: true,
      usual: top
        ? {
            restaurant: top.restaurant,
            order_count: top.count,
            items: top.lastItems,
            suggestion: `Order your usual from ${top.restaurant.name}? (${top.lastItems.map((i) => `${i.quantity}× ${i.name}`).join(", ")})`,
          }
        : null,
    });
  } catch (err) {
    next(err);
  }
});
