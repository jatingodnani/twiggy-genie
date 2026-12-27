import { Router } from "express";
import { z } from "zod";
import {
  addGroupOrderItem,
  checkoutGroupToHostCart,
  createGroupOrder,
  getGroupMenu,
  getGroupOrder,
  groupEvents,
  removeGroupOrderItem,
} from "../core/groups.js";
import { DomainError } from "../core/errors.js";
import { checkDishSafety, parseAllergensJson } from "../core/guardrails.js";
import { prisma } from "../db.js";
import { requireAuth } from "../middleware/auth.js";

export const bonusRouter = Router();

/**
 * Bonus: Time-of-day + city + safety-profile aware smart suggestions.
 */
bonusRouter.get("/suggestions", requireAuth, async (req, res, next) => {
  try {
    const user = req.user!;
    const hour = new Date().getHours();

    let slot: { label: string; cuisines: string[]; greeting: string; maxSpice: number };
    if (hour >= 6 && hour < 11) {
      slot = {
        label: "Morning Breakfast",
        cuisines: ["South Indian", "Healthy"],
        greeting: "Good morning! Light, quick breakfasts safe for your profile.",
        maxSpice: 3,
      };
    } else if (hour >= 11 && hour < 15) {
      slot = {
        label: "Lunch Rush",
        cuisines: ["North Indian", "Biryani", "South Indian"],
        greeting: "Lunchtime picks — fast delivery and high ratings.",
        maxSpice: 4,
      };
    } else if (hour >= 15 && hour < 19) {
      slot = {
        label: "Evening Cravings",
        cuisines: ["Street Food", "Desserts", "Chinese"],
        greeting: "Tea-time snacks & desserts near you.",
        maxSpice: 4,
      };
    } else if (hour >= 19 && hour < 23) {
      slot = {
        label: "Dinner Picks",
        cuisines: ["North Indian", "Biryani", "Chinese"],
        greeting: "Hearty dinner favourites safe for your diet & allergens.",
        maxSpice: 5,
      };
    } else {
      slot = {
        label: "Late-Night Bites",
        cuisines: ["Biryani", "Street Food", "Desserts"],
        greeting: "Late-night cravings? Quick comfort food in your city.",
        maxSpice: 4,
      };
    }

    const dishes = await prisma.dish.findMany({
      where: {
        restaurant: {
          city: user.city,
          isOpen: true,
          cuisine: { in: slot.cuisines },
        },
        price: { lte: user.budget },
        spiceLevel: { lte: slot.maxSpice },
      },
      include: { restaurant: true },
      orderBy: { rating: "desc" },
      take: 80,
    });

    const picks = dishes
      .filter(
        (d) =>
          checkDishSafety(
            {
              id: d.id,
              name: d.name,
              vegType: d.vegType,
              jainFriendly: d.jainFriendly,
              allergens: parseAllergensJson(d.allergens),
            },
            {
              id: d.restaurant.id,
              name: d.restaurant.name,
              isOpen: d.restaurant.isOpen,
            },
            { diet: user.diet, allergens: user.allergens }
          ).safe
      )
      .slice(0, 4)
      .map((d) => ({
        dish_id: d.id,
        name: d.name,
        price: d.price,
        spice_level: d.spiceLevel,
        rating: d.rating,
        prep_minutes: d.prepMinutes,
        restaurant_id: d.restaurant.id,
        restaurant_name: d.restaurant.name,
        cuisine: d.restaurant.cuisine,
      }));

    res.json({
      ok: true,
      time_slot: slot.label,
      greeting: slot.greeting,
      city: user.city,
      picks,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Bonus: Group Orders (host creates shareable link; friends join & add dishes live).
 */
const createGroupSchema = z.object({
  restaurant_id: z.string().min(1),
  title: z.string().max(80).optional(),
});

bonusRouter.post("/groups", requireAuth, async (req, res, next) => {
  try {
    const parsed = createGroupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        code: "VALIDATION_ERROR",
        error: "restaurant_id is required.",
      });
      return;
    }
    const group = await createGroupOrder(req.user!, {
      restaurantId: parsed.data.restaurant_id,
      title: parsed.data.title,
    });
    res.status(201).json({ ok: true, group });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

bonusRouter.get("/groups/:id", async (req, res, next) => {
  try {
    const group = await getGroupOrder(String(req.params.id));
    res.json({ ok: true, group });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

bonusRouter.get("/groups/:id/menu", async (req, res, next) => {
  try {
    const menu = await getGroupMenu(String(req.params.id));
    res.json({ ok: true, ...menu });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

bonusRouter.post("/groups/:id/checkout", requireAuth, async (req, res, next) => {
  try {
    const group = await checkoutGroupToHostCart(req.user!, String(req.params.id));
    res.json({ ok: true, group });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

const addGroupItemSchema = z.object({
  member_name: z.string().min(1).max(40),
  dish_id: z.string().min(1),
  quantity: z.number().int().min(1).max(20).default(1),
  diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]).optional(),
  allergens: z.array(z.string()).optional(),
});

bonusRouter.post("/groups/:id/items", async (req, res, next) => {
  try {
    const parsed = addGroupItemSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        code: "VALIDATION_ERROR",
        error: "member_name and dish_id are required.",
      });
      return;
    }
    const group = await addGroupOrderItem({
      groupId: String(req.params.id),
      memberName: parsed.data.member_name,
      dishId: parsed.data.dish_id,
      quantity: parsed.data.quantity,
      diet: parsed.data.diet,
      allergens: parsed.data.allergens,
    });
    res.json({ ok: true, group });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

bonusRouter.delete("/groups/:id/items/:itemId", async (req, res, next) => {
  try {
    const group = await removeGroupOrderItem(
      String(req.params.id),
      String(req.params.itemId)
    );
    res.json({ ok: true, group });
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});

bonusRouter.get("/groups/:id/stream", async (req, res, next) => {
  try {
    const groupId = String(req.params.id);
    const initial = await getGroupOrder(groupId);

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    send({ type: "snapshot", group: initial });

    const listener = (group: unknown) => send({ type: "update", group });
    const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
    const cleanup = () => {
      clearInterval(heartbeat);
      groupEvents.off(`group:${groupId}`, listener);
    };
    groupEvents.on(`group:${groupId}`, listener);
    req.on("close", cleanup);
  } catch (err) {
    if (err instanceof DomainError) {
      res.status(err.httpStatus).json(err.toJSON());
      return;
    }
    next(err);
  }
});
