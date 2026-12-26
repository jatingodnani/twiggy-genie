import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { prisma } from "../db.js";
import type { AuthenticatedUser } from "./auth.js";
import { computePricing } from "./cart.js";
import { DomainError } from "./errors.js";
import { checkDishSafety, parseAllergensJson } from "./guardrails.js";

export const groupEvents = new EventEmitter();
groupEvents.setMaxListeners(100);

function generateGroupCode(): string {
  return `grp_${crypto.randomBytes(3).toString("hex")}`;
}

async function formatGroup(groupId: string) {
  const group = await prisma.groupOrder.findUnique({
    where: { id: groupId },
    include: {
      items: { orderBy: { createdAt: "asc" } },
    },
  });

  if (!group) {
    throw new DomainError("NOT_FOUND", `Group order '${groupId}' not found.`, 404);
  }

  const restaurant = await prisma.restaurant.findUnique({
    where: { id: group.restaurantId },
  });

  const subtotal = group.items.reduce(
    (sum, i) => sum + i.unitPrice * i.quantity,
    0
  );
  const pricing = computePricing(subtotal);

  // Per-member split
  const byMember = new Map<string, { member: string; subtotal: number; item_count: number }>();
  for (const item of group.items) {
    const existing = byMember.get(item.memberName) ?? {
      member: item.memberName,
      subtotal: 0,
      item_count: 0,
    };
    existing.subtotal += item.unitPrice * item.quantity;
    existing.item_count += item.quantity;
    byMember.set(item.memberName, existing);
  }

  return {
    id: group.id,
    title: group.title,
    city: group.city,
    status: group.status,
    restaurant: restaurant
      ? {
          id: restaurant.id,
          name: restaurant.name,
          cuisine: restaurant.cuisine,
          is_open: restaurant.isOpen,
        }
      : { id: group.restaurantId, name: group.restaurantId, cuisine: "", is_open: true },
    items: group.items.map((i) => ({
      id: i.id,
      member_name: i.memberName,
      dish_id: i.dishId,
      dish_name: i.dishName,
      unit_price: i.unitPrice,
      quantity: i.quantity,
      line_total: i.unitPrice * i.quantity,
    })),
    split: Array.from(byMember.values()),
    subtotal: pricing.subtotal,
    delivery_fee: pricing.deliveryFee,
    tax: pricing.tax,
    total_amount: pricing.totalAmount,
    created_at: group.createdAt.toISOString(),
  };
}

export async function createGroupOrder(
  user: AuthenticatedUser,
  params: { restaurantId: string; title?: string }
) {
  const restaurant = await prisma.restaurant.findUnique({
    where: { id: params.restaurantId.trim().toUpperCase() },
  });
  if (!restaurant) {
    throw new DomainError("NOT_FOUND", `Restaurant '${params.restaurantId}' not found.`, 404);
  }
  if (!restaurant.isOpen) {
    throw new DomainError(
      "RESTAURANT_CLOSED",
      `${restaurant.name} (${restaurant.id}) is currently closed.`,
      422
    );
  }

  const id = generateGroupCode();
  await prisma.groupOrder.create({
    data: {
      id,
      hostUserId: user.id,
      restaurantId: restaurant.id,
      city: restaurant.city,
      title: params.title?.trim() || `${restaurant.name} Group Order`,
      status: "OPEN",
    },
  });

  return formatGroup(id);
}

export async function getGroupOrder(groupId: string) {
  return formatGroup(groupId.trim());
}

export async function addGroupOrderItem(params: {
  groupId: string;
  memberName: string;
  dishId: string;
  quantity: number;
  diet?: string;
  allergens?: string[];
}) {
  const group = await prisma.groupOrder.findUnique({
    where: { id: params.groupId.trim() },
  });
  if (!group) {
    throw new DomainError("NOT_FOUND", `Group order '${params.groupId}' not found.`, 404);
  }
  if (group.status !== "OPEN") {
    throw new DomainError("CONFLICT", "This group order is already locked.", 409);
  }

  const dish = await prisma.dish.findUnique({
    where: { id: params.dishId.trim().toUpperCase() },
    include: { restaurant: true },
  });
  if (!dish) {
    throw new DomainError("NOT_FOUND", `Dish '${params.dishId}' not found.`, 404);
  }
  if (dish.restaurantId !== group.restaurantId) {
    throw new DomainError(
      "DIFFERENT_RESTAURANT_CONFLICT",
      `This group order is for ${group.restaurantId}. Please pick a dish from that restaurant.`,
      409
    );
  }

  // Enforce deterministic safety check if member specifies diet/allergens
  const safety = checkDishSafety(
    {
      id: dish.id,
      name: dish.name,
      vegType: dish.vegType,
      jainFriendly: dish.jainFriendly,
      allergens: parseAllergensJson(dish.allergens),
    },
    { id: dish.restaurant.id, name: dish.restaurant.name, isOpen: dish.restaurant.isOpen },
    { diet: params.diet ?? "nonveg", allergens: params.allergens ?? [] }
  );
  if (!safety.safe) {
    throw new DomainError(safety.code, safety.reason, 422);
  }

  await prisma.groupOrderItem.create({
    data: {
      groupOrderId: group.id,
      memberName: params.memberName.trim().slice(0, 40) || "Friend",
      dishId: dish.id,
      dishName: dish.name,
      unitPrice: dish.price,
      quantity: Math.min(Math.max(1, params.quantity), 20),
    },
  });

  const updated = await formatGroup(group.id);
  groupEvents.emit(`group:${group.id}`, updated);
  return updated;
}

export async function removeGroupOrderItem(groupId: string, itemId: string) {
  const item = await prisma.groupOrderItem.findUnique({ where: { id: itemId } });
  if (!item || item.groupOrderId !== groupId) {
    throw new DomainError("NOT_FOUND", "Group item not found.", 404);
  }
  await prisma.groupOrderItem.delete({ where: { id: itemId } });
  const updated = await formatGroup(groupId);
  groupEvents.emit(`group:${groupId}`, updated);
  return updated;
}
