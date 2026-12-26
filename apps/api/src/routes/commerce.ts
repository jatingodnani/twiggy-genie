import { Router } from "express";
import { z } from "zod";
import { addToCart, clearCart, viewCart } from "../core/cart.js";
import { getRestaurantMenu, searchRestaurants } from "../core/catalogue.js";
import { DomainError } from "../core/errors.js";
import {
  cancelOrder,
  listUserOrders,
  placeOrder,
  previewOrder,
  trackOrder,
} from "../core/orders.js";
import { orderEvents, type OrderStatusEvent } from "../core/simulator.js";
import { requireAuth } from "../middleware/auth.js";

export const commerceRouter = Router();
commerceRouter.use(requireAuth);

commerceRouter.get("/restaurants", async (req, res, next) => {
  try {
    const q = req.query;
    const result = await searchRestaurants(req.user!, {
      city: typeof q.city === "string" ? q.city : undefined,
      cuisine: typeof q.cuisine === "string" ? q.cuisine : undefined,
      query: typeof q.query === "string" ? q.query : undefined,
      maxPrice: q.max_price !== undefined ? Number(q.max_price) : undefined,
      minRating: q.min_rating !== undefined ? Number(q.min_rating) : undefined,
      maxEtaMinutes: q.max_eta !== undefined ? Number(q.max_eta) : undefined,
      openOnly: q.open_only === "true",
      limit: q.limit !== undefined ? Number(q.limit) : undefined,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

commerceRouter.get("/restaurants/:id/menu", async (req, res, next) => {
  try {
    const q = req.query;
    const result = await getRestaurantMenu(req.user!, {
      restaurantId: String(req.params.id),
      maxPrice: q.max_price !== undefined ? Number(q.max_price) : undefined,
      minSpice: q.min_spice !== undefined ? Number(q.min_spice) : undefined,
      maxSpice: q.max_spice !== undefined ? Number(q.max_spice) : undefined,
      safeOnly: q.safe_only === "true",
      query: typeof q.query === "string" ? q.query : undefined,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

commerceRouter.get("/cart", async (req, res, next) => {
  try {
    const cart = await viewCart(req.user!);
    res.json({ ok: true, ...cart });
  } catch (err) {
    next(err);
  }
});

const addCartSchema = z.object({
  dish_id: z.string().min(1),
  quantity: z.number().int().min(0).max(50).default(1),
});

commerceRouter.post("/cart/items", async (req, res, next) => {
  try {
    const parsed = addCartSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        code: "VALIDATION_ERROR",
        error: "Invalid cart item payload.",
        details: parsed.error.flatten(),
      });
      return;
    }
    const cart = await addToCart(req.user!, {
      dishId: parsed.data.dish_id,
      quantity: parsed.data.quantity,
    });
    res.json({ ok: true, ...cart });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

commerceRouter.delete("/cart", async (req, res, next) => {
  try {
    const cart = await clearCart(req.user!);
    res.json({ ok: true, ...cart });
  } catch (err) {
    next(err);
  }
});

commerceRouter.post("/orders/preview", async (req, res, next) => {
  try {
    const preview = await previewOrder(req.user!);
    res.json({ ok: true, ...preview });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

const placeOrderSchema = z.object({
  confirmation_id: z.string().min(1),
  high_value_confirmed: z.boolean().optional(),
});

commerceRouter.post("/orders", async (req, res, next) => {
  try {
    const parsed = placeOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        code: "VALIDATION_ERROR",
        error: "confirmation_id is required.",
      });
      return;
    }
    const order = await placeOrder(req.user!, {
      confirmationId: parsed.data.confirmation_id,
      highValueConfirmed: parsed.data.high_value_confirmed,
    });
    res.status(201).json({ ok: true, order });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

commerceRouter.get("/orders", async (req, res, next) => {
  try {
    const orders = await listUserOrders(req.user!);
    res.json({ ok: true, orders });
  } catch (err) {
    next(err);
  }
});

commerceRouter.get("/orders/:id", async (req, res, next) => {
  try {
    const order = await trackOrder(req.user!, String(req.params.id));
    res.json({ ok: true, order });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

commerceRouter.post("/orders/:id/cancel", async (req, res, next) => {
  try {
    const order = await cancelOrder(req.user!, String(req.params.id));
    res.json({ ok: true, order });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

/**
 * G3: Live order status updates pushed over Server-Sent Events (SSE).
 */
commerceRouter.get("/orders/:id/stream", async (req, res, next) => {
  try {
    const orderId = String(req.params.id);
    const initial = await trackOrder(req.user!, orderId);

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const send = (payload: unknown) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    send({
      type: "snapshot",
      order_id: initial.order_id,
      status: initial.status,
      status_history: initial.status_history,
      eta_minutes: initial.eta_minutes,
    });

    const listener = (event: OrderStatusEvent) => {
      send({
        type: "status_update",
        order_id: event.orderId,
        status: event.status,
        at: event.at,
      });
      if (event.status === "DELIVERED" || event.status === "CANCELLED") {
        cleanup();
        res.end();
      }
    };

    const heartbeat = setInterval(() => {
      res.write(": ping\n\n");
    }, 15_000);

    const cleanup = () => {
      clearInterval(heartbeat);
      orderEvents.off(`order:${orderId}`, listener);
    };

    orderEvents.on(`order:${orderId}`, listener);
    req.on("close", cleanup);
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});
