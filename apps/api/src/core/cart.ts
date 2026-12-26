import crypto from "node:crypto";
import { prisma } from "../db.js";
import { CONFIG } from "../config.js";
import type { AuthenticatedUser } from "./auth.js";
import { DomainError } from "./errors.js";
import { calculateEta } from "./eta.js";
import { checkDishSafety, parseAllergensJson } from "./guardrails.js";

export interface PricedCartItem {
  dish_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  unit_price: number;
  quantity: number;
  line_total: number;
  prep_minutes: number;
}

export interface CartSummary {
  empty: boolean;
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    is_open: boolean;
  } | null;
  items: PricedCartItem[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  tax: number;
  total_amount: number;
  eta_minutes: number;
  distance_km: number;
  delivery_address: string;
  exceeds_user_budget: boolean;
  requires_second_confirmation: boolean;
  user_budget: number;
}

export function computePricing(subtotal: number) {
  const deliveryFee =
    subtotal === 0
      ? 0
      : subtotal >= CONFIG.freeDeliveryAboveInr
        ? 0
        : CONFIG.deliveryFeeInr;
  const tax = Math.round(subtotal * CONFIG.taxRate);
  const totalAmount = subtotal + deliveryFee + tax;
  return { subtotal, deliveryFee, tax, totalAmount };
}

/**
 * Deterministic SHA-256 fingerprint of the exact quote shown to the user at preview time.
 * Any mutation to items, quantities, prices, address, or total invalidates prior confirmations.
 */
export function computeCartSnapshotHash(params: {
  userId: string;
  restaurantId: string;
  items: Array<{ dishId: string; quantity: number; unitPrice: number }>;
  deliveryAddress: string;
  totalAmount: number;
}): string {
  const normalizedItems = [...params.items]
    .sort((a, b) => a.dishId.localeCompare(b.dishId))
    .map((i) => `${i.dishId}:${i.quantity}:${i.unitPrice}`)
    .join("|");

  const payload = [
    params.userId,
    params.restaurantId,
    normalizedItems,
    params.deliveryAddress,
    String(params.totalAmount),
  ].join("::");

  return crypto.createHash("sha256").update(payload).digest("hex");
}

async function invalidatePendingConfirmations(userId: string) {
  await prisma.confirmation.updateMany({
    where: { userId, status: "PENDING" },
    data: { status: "INVALIDATED" },
  });
}

async function findSafeAlternatives(
  restaurantId: string,
  excludeDishId: string,
  user: AuthenticatedUser,
  isOpen: boolean
) {
  if (!isOpen) return [];
  const dishes = await prisma.dish.findMany({
    where: { restaurantId, id: { not: excludeDishId } },
    orderBy: { rating: "desc" },
  });
  return dishes
    .map((d) => ({ ...d, allergensArr: parseAllergensJson(d.allergens) }))
    .filter(
      (d) =>
        checkDishSafety(
          {
            id: d.id,
            name: d.name,
            vegType: d.vegType,
            jainFriendly: d.jainFriendly,
            allergens: d.allergensArr,
          },
          { id: restaurantId, name: "", isOpen: true },
          { diet: user.diet, allergens: user.allergens }
        ).safe
    )
    .slice(0, 3)
    .map((d) => ({
      id: d.id,
      name: d.name,
      price: d.price,
      spice_level: d.spiceLevel,
      veg_type: d.vegType,
    }));
}

export async function addToCart(
  user: AuthenticatedUser,
  params: { dishId: string; quantity: number }
): Promise<CartSummary> {
  const dishId = params.dishId.trim().toUpperCase();
  const quantity = params.quantity;

  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 50) {
    throw new DomainError(
      "VALIDATION_ERROR",
      "Quantity must be an integer between 0 and 50 (0 removes the item).",
      400
    );
  }

  const dish = await prisma.dish.findUnique({
    where: { id: dishId },
    include: { restaurant: true },
  });

  if (!dish) {
    throw new DomainError("NOT_FOUND", `Dish '${dishId}' not found.`, 404);
  }

  // Handle removal cleanly when quantity === 0
  if (quantity === 0) {
    const cart = await prisma.cart.findUnique({
      where: { userId: user.id },
      include: { items: true },
    });
    if (cart) {
      await prisma.cartItem.deleteMany({
        where: { cartId: cart.id, dishId },
      });
      const remaining = await prisma.cartItem.count({
        where: { cartId: cart.id },
      });
      if (remaining === 0) {
        await prisma.cart.delete({ where: { id: cart.id } });
      }
      await invalidatePendingConfirmations(user.id);
    }
    return viewCart(user);
  }

  // 0. Cross-city delivery guard (cannot deliver from Delhi to Bengaluru!)
  if (
    dish.restaurant.city.trim().toLowerCase() !== user.city.trim().toLowerCase()
  ) {
    throw new DomainError(
      "WRONG_CITY",
      `${dish.restaurant.name} (${dish.restaurant.id}) is in ${dish.restaurant.city}, but your delivery address is in ${user.city} (${user.address}). Update your delivery city/address or pick a restaurant in ${user.city}.`,
      422,
      {
        restaurant_city: dish.restaurant.city,
        user_city: user.city,
      }
    );
  }

  // Deterministic guardrail check BEFORE touching cart state
  const allergensArr = parseAllergensJson(dish.allergens);
  const safety = checkDishSafety(
    {
      id: dish.id,
      name: dish.name,
      vegType: dish.vegType,
      jainFriendly: dish.jainFriendly,
      allergens: allergensArr,
    },
    {
      id: dish.restaurant.id,
      name: dish.restaurant.name,
      isOpen: dish.restaurant.isOpen,
    },
    { diet: user.diet, allergens: user.allergens }
  );

  if (!safety.safe) {
    const alternatives = await findSafeAlternatives(
      dish.restaurantId,
      dish.id,
      user,
      dish.restaurant.isOpen
    );
    throw new DomainError(safety.code, safety.reason, 422, {
      dish_id: dish.id,
      dish_name: dish.name,
      restaurant_id: dish.restaurantId,
      ...(safety.matchedAllergens
        ? { matched_allergens: safety.matchedAllergens }
        : {}),
      safe_alternatives: alternatives,
    });
  }

  const existingCart = await prisma.cart.findUnique({
    where: { userId: user.id },
    include: { items: true, restaurant: true },
  });

  if (existingCart && existingCart.restaurantId !== dish.restaurantId) {
    throw new DomainError(
      "DIFFERENT_RESTAURANT_CONFLICT",
      `Your cart already contains items from ${existingCart.restaurant.name} (${existingCart.restaurantId}). Clear your cart before adding dishes from ${dish.restaurant.name} (${dish.restaurantId}).`,
      409,
      {
        current_restaurant_id: existingCart.restaurantId,
        current_restaurant_name: existingCart.restaurant.name,
        requested_restaurant_id: dish.restaurantId,
      }
    );
  }

  const cart = existingCart
    ? existingCart
    : await prisma.cart.create({
        data: {
          userId: user.id,
          restaurantId: dish.restaurantId,
        },
      });

  await prisma.cartItem.upsert({
    where: {
      cartId_dishId: { cartId: cart.id, dishId: dish.id },
    },
    update: { quantity },
    create: {
      cartId: cart.id,
      dishId: dish.id,
      quantity,
    },
  });

  // Cart changed => any pending preview confirmation is immediately invalidated
  await invalidatePendingConfirmations(user.id);

  return viewCart(user);
}

export async function clearCart(user: AuthenticatedUser): Promise<CartSummary> {
  const existing = await prisma.cart.findUnique({ where: { userId: user.id } });
  if (existing) {
    await prisma.cart.delete({ where: { id: existing.id } });
    await invalidatePendingConfirmations(user.id);
  }
  return viewCart(user);
}

export async function viewCart(user: AuthenticatedUser): Promise<CartSummary> {
  const cart = await prisma.cart.findUnique({
    where: { userId: user.id },
    include: {
      restaurant: true,
      items: {
        include: { dish: true },
        orderBy: { dishId: "asc" },
      },
    },
  });

  if (!cart || cart.items.length === 0) {
    return {
      empty: true,
      restaurant: null,
      items: [],
      item_count: 0,
      subtotal: 0,
      delivery_fee: 0,
      tax: 0,
      total_amount: 0,
      eta_minutes: 0,
      distance_km: 0,
      delivery_address: user.address,
      exceeds_user_budget: false,
      requires_second_confirmation: false,
      user_budget: user.budget,
    };
  }

  const items: PricedCartItem[] = cart.items.map((item) => ({
    dish_id: item.dishId,
    name: item.dish.name,
    veg_type: item.dish.vegType,
    jain_friendly: item.dish.jainFriendly,
    spice_level: item.dish.spiceLevel,
    allergens: parseAllergensJson(item.dish.allergens),
    unit_price: item.dish.price,
    quantity: item.quantity,
    line_total: item.dish.price * item.quantity,
    prep_minutes: item.dish.prepMinutes,
  }));

  const subtotal = items.reduce((sum, i) => sum + i.line_total, 0);
  const pricing = computePricing(subtotal);
  const maxPrep = Math.max(...items.map((i) => i.prep_minutes), 10);
  const eta = calculateEta(
    { lat: cart.restaurant.lat, lng: cart.restaurant.lng },
    { lat: user.lat, lng: user.lng },
    maxPrep
  );

  return {
    empty: false,
    restaurant: {
      id: cart.restaurant.id,
      name: cart.restaurant.name,
      city: cart.restaurant.city,
      cuisine: cart.restaurant.cuisine,
      is_open: cart.restaurant.isOpen,
    },
    items,
    item_count: items.reduce((sum, i) => sum + i.quantity, 0),
    subtotal: pricing.subtotal,
    delivery_fee: pricing.deliveryFee,
    tax: pricing.tax,
    total_amount: pricing.totalAmount,
    eta_minutes: eta.etaMinutes,
    distance_km: eta.distanceKm,
    delivery_address: user.address,
    exceeds_user_budget: pricing.totalAmount > user.budget,
    requires_second_confirmation:
      pricing.totalAmount > CONFIG.highValueThresholdInr,
    user_budget: user.budget,
  };
}
