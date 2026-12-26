import crypto from "node:crypto";
import { prisma } from "../db.js";
import { CONFIG } from "../config.js";
import type { AuthenticatedUser } from "./auth.js";
import { computeCartSnapshotHash, computePricing, viewCart } from "./cart.js";
import { DomainError } from "./errors.js";
import { calculateEta } from "./eta.js";
import { checkDishSafety, parseAllergensJson } from "./guardrails.js";

export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CANCELLABLE_STATUSES: ReadonlySet<string> = new Set([
  "PLACED",
  "ACCEPTED",
]);

function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

export async function previewOrder(user: AuthenticatedUser) {
  const cart = await prisma.cart.findUnique({
    where: { userId: user.id },
    include: {
      restaurant: true,
      items: { include: { dish: true }, orderBy: { dishId: "asc" } },
    },
  });

  if (!cart || cart.items.length === 0) {
    throw new DomainError(
      "EMPTY_CART",
      "Your cart is empty. Add at least one dish before previewing an order.",
      400
    );
  }

  // Re-validate every item against all deterministic guardrails
  for (const item of cart.items) {
    const safety = checkDishSafety(
      {
        id: item.dish.id,
        name: item.dish.name,
        vegType: item.dish.vegType,
        jainFriendly: item.dish.jainFriendly,
        allergens: parseAllergensJson(item.dish.allergens),
      },
      {
        id: cart.restaurant.id,
        name: cart.restaurant.name,
        isOpen: cart.restaurant.isOpen,
      },
      { diet: user.diet, allergens: user.allergens }
    );
    if (!safety.safe) {
      throw new DomainError(safety.code, safety.reason, 422, {
        dish_id: item.dishId,
        dish_name: item.dish.name,
      });
    }
  }

  const cartSummary = await viewCart(user);
  const snapshotHash = computeCartSnapshotHash({
    userId: user.id,
    restaurantId: cart.restaurantId,
    items: cart.items.map((i) => ({
      dishId: i.dishId,
      quantity: i.quantity,
      unitPrice: i.dish.price,
    })),
    deliveryAddress: user.address,
    totalAmount: cartSummary.total_amount,
  });

  // Invalidate older pending confirmations for this user so only the latest preview is valid
  await prisma.confirmation.updateMany({
    where: { userId: user.id, status: "PENDING" },
    data: { status: "INVALIDATED" },
  });

  const confirmationId = generateId("conf");
  const expiresAt = new Date(
    Date.now() + CONFIG.confirmationTtlSeconds * 1000
  );
  const requiresSecondConfirm =
    cartSummary.total_amount > CONFIG.highValueThresholdInr;

  const quoteSnapshot = {
    confirmation_id: confirmationId,
    restaurant: cartSummary.restaurant,
    items: cartSummary.items,
    subtotal: cartSummary.subtotal,
    delivery_fee: cartSummary.delivery_fee,
    tax: cartSummary.tax,
    total_amount: cartSummary.total_amount,
    eta_minutes: cartSummary.eta_minutes,
    distance_km: cartSummary.distance_km,
    delivery_address: user.address,
    exceeds_user_budget: cartSummary.exceeds_user_budget,
    user_budget: user.budget,
    requires_second_confirmation: requiresSecondConfirm,
    expires_at: expiresAt.toISOString(),
  };

  await prisma.confirmation.create({
    data: {
      id: confirmationId,
      userId: user.id,
      cartSnapshotHash: snapshotHash,
      quoteSnapshot: JSON.stringify(quoteSnapshot),
      totalAmount: cartSummary.total_amount,
      requiresSecondConfirm,
      status: "PENDING",
      expiresAt,
    },
  });

  return {
    ...quoteSnapshot,
    next_step: requiresSecondConfirm
      ? `This order is ₹${cartSummary.total_amount}, which exceeds the ₹${CONFIG.highValueThresholdInr} high-value threshold. Ask the user to explicitly confirm TWICE, then call place_order with confirmation_id and high_value_confirmed: true.`
      : "Show this summary to the user and wait for explicit approval before calling place_order with this confirmation_id.",
  };
}

export async function placeOrder(
  user: AuthenticatedUser,
  params: { confirmationId: string; highValueConfirmed?: boolean }
) {
  const confirmationId = params.confirmationId?.trim();
  if (!confirmationId) {
    throw new DomainError(
      "VALIDATION_ERROR",
      "A valid confirmation_id from preview_order is required to place an order.",
      400
    );
  }

  return prisma.$transaction(async (tx) => {
    // 1. Lookup strictly scoped to authenticated user (prevents cross-user use)
    const confirmation = await tx.confirmation.findUnique({
      where: { id: confirmationId },
    });

    if (!confirmation || confirmation.userId !== user.id) {
      throw new DomainError(
        "CONFIRMATION_NOT_FOUND",
        "Confirmation ID is invalid or does not belong to you. Call preview_order first.",
        404
      );
    }

    if (confirmation.status === "USED") {
      throw new DomainError(
        "CONFIRMATION_ALREADY_USED",
        "This confirmation ID has already been used to place an order.",
        409
      );
    }

    if (confirmation.status === "INVALIDATED") {
      throw new DomainError(
        "CONFIRMATION_INVALIDATED",
        "This confirmation ID was invalidated because your cart changed or a newer preview was created. Call preview_order again.",
        409
      );
    }

    if (
      confirmation.status === "EXPIRED" ||
      confirmation.expiresAt.getTime() <= Date.now()
    ) {
      await tx.confirmation.update({
        where: { id: confirmation.id },
        data: { status: "EXPIRED" },
      });
      throw new DomainError(
        "CONFIRMATION_EXPIRED",
        "This confirmation ID has expired. Call preview_order again for a fresh quote.",
        409
      );
    }

    // 2. Load current cart and verify it still matches the exact preview fingerprint
    const cart = await tx.cart.findUnique({
      where: { userId: user.id },
      include: {
        restaurant: true,
        items: { include: { dish: true }, orderBy: { dishId: "asc" } },
      },
    });

    if (!cart || cart.items.length === 0) {
      await tx.confirmation.update({
        where: { id: confirmation.id },
        data: { status: "INVALIDATED" },
      });
      throw new DomainError(
        "EMPTY_CART",
        "Your cart is empty. Add items and call preview_order again.",
        400
      );
    }

    // Re-check all guardrails atomically at order placement time
    for (const item of cart.items) {
      const safety = checkDishSafety(
        {
          id: item.dish.id,
          name: item.dish.name,
          vegType: item.dish.vegType,
          jainFriendly: item.dish.jainFriendly,
          allergens: parseAllergensJson(item.dish.allergens),
        },
        {
          id: cart.restaurant.id,
          name: cart.restaurant.name,
          isOpen: cart.restaurant.isOpen,
        },
        { diet: user.diet, allergens: user.allergens }
      );
      if (!safety.safe) {
        await tx.confirmation.update({
          where: { id: confirmation.id },
          data: { status: "INVALIDATED" },
        });
        throw new DomainError(safety.code, safety.reason, 422, {
          dish_id: item.dishId,
          dish_name: item.dish.name,
        });
      }
    }

    const subtotal = cart.items.reduce(
      (sum, i) => sum + i.dish.price * i.quantity,
      0
    );
    const pricing = computePricing(subtotal);
    const currentHash = computeCartSnapshotHash({
      userId: user.id,
      restaurantId: cart.restaurantId,
      items: cart.items.map((i) => ({
        dishId: i.dishId,
        quantity: i.quantity,
        unitPrice: i.dish.price,
      })),
      deliveryAddress: user.address,
      totalAmount: pricing.totalAmount,
    });

    if (currentHash !== confirmation.cartSnapshotHash) {
      await tx.confirmation.update({
        where: { id: confirmation.id },
        data: { status: "INVALIDATED" },
      });
      throw new DomainError(
        "CART_MODIFIED",
        "Your cart or delivery details changed after preview_order. Call preview_order again to review the updated total.",
        409
      );
    }

    // 3. Enforce > ₹2,000 high-value double-confirmation gate WITHOUT consuming the token
    if (
      confirmation.requiresSecondConfirm &&
      params.highValueConfirmed !== true
    ) {
      throw new DomainError(
        "HIGH_VALUE_CONFIRMATION_REQUIRED",
        `This order totals ₹${pricing.totalAmount}, which is above ₹${CONFIG.highValueThresholdInr}. Please confirm again explicitly by passing high_value_confirmed: true.`,
        409,
        {
          confirmation_id: confirmation.id,
          total_amount: pricing.totalAmount,
          threshold_inr: CONFIG.highValueThresholdInr,
        }
      );
    }

    // 4. Atomic single-use claim on the confirmation row
    const claimed = await tx.confirmation.updateMany({
      where: {
        id: confirmation.id,
        userId: user.id,
        status: "PENDING",
      },
      data: {
        status: "USED",
        usedAt: new Date(),
      },
    });

    if (claimed.count !== 1) {
      throw new DomainError(
        "CONFIRMATION_ALREADY_USED",
        "This confirmation ID has already been consumed.",
        409
      );
    }

    const maxPrep = Math.max(...cart.items.map((i) => i.dish.prepMinutes), 10);
    const eta = calculateEta(
      { lat: cart.restaurant.lat, lng: cart.restaurant.lng },
      { lat: user.lat, lng: user.lng },
      maxPrep
    );

    const nowIso = new Date().toISOString();
    const orderId = generateId("ord");

    // 5. Create immutable order snapshot (delivery address strictly from DB profile!)
    const order = await tx.order.create({
      data: {
        id: orderId,
        userId: user.id,
        restaurantId: cart.restaurantId,
        confirmationId: confirmation.id,
        status: "PLACED",
        deliveryAddress: user.address,
        deliveryLat: user.lat,
        deliveryLng: user.lng,
        subtotal: pricing.subtotal,
        deliveryFee: pricing.deliveryFee,
        tax: pricing.tax,
        totalAmount: pricing.totalAmount,
        etaMinutes: eta.etaMinutes,
        statusHistory: JSON.stringify([{ status: "PLACED", at: nowIso }]),
        items: {
          create: cart.items.map((i) => ({
            dishId: i.dishId,
            dishName: i.dish.name,
            unitPrice: i.dish.price,
            quantity: i.quantity,
          })),
        },
      },
      include: {
        items: true,
        restaurant: true,
      },
    });

    // 6. Clear cart after successful order creation
    await tx.cart.delete({ where: { id: cart.id } });

    return formatOrder(order);
  });
}

function formatOrder(order: {
  id: string;
  userId: string;
  restaurantId: string;
  confirmationId: string;
  status: string;
  deliveryAddress: string;
  subtotal: number;
  deliveryFee: number;
  tax: number;
  totalAmount: number;
  etaMinutes: number;
  statusHistory: string;
  createdAt: Date;
  updatedAt: Date;
  restaurant: { id: string; name: string; cuisine: string; city: string };
  items: Array<{
    dishId: string;
    dishName: string;
    unitPrice: number;
    quantity: number;
  }>;
}) {
  let history: Array<{ status: string; at: string }> = [];
  try {
    history = JSON.parse(order.statusHistory);
  } catch {
    history = [];
  }

  return {
    order_id: order.id,
    confirmation_id: order.confirmationId,
    status: order.status,
    cancellable: CANCELLABLE_STATUSES.has(order.status),
    restaurant: {
      id: order.restaurant.id,
      name: order.restaurant.name,
      cuisine: order.restaurant.cuisine,
      city: order.restaurant.city,
    },
    items: order.items.map((i) => ({
      dish_id: i.dishId,
      name: i.dishName,
      unit_price: i.unitPrice,
      quantity: i.quantity,
      line_total: i.unitPrice * i.quantity,
    })),
    subtotal: order.subtotal,
    delivery_fee: order.deliveryFee,
    tax: order.tax,
    total_amount: order.totalAmount,
    eta_minutes: order.etaMinutes,
    delivery_address: order.deliveryAddress,
    status_history: history,
    created_at: order.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
  };
}

export async function trackOrder(user: AuthenticatedUser, orderId: string) {
  const order = await prisma.order.findFirst({
    where: { id: orderId.trim(), userId: user.id },
    include: { items: true, restaurant: true },
  });

  if (!order) {
    throw new DomainError(
      "ORDER_NOT_FOUND",
      `Order '${orderId}' not found for your account.`,
      404
    );
  }

  return formatOrder(order);
}

export async function cancelOrder(user: AuthenticatedUser, orderId: string) {
  const order = await prisma.order.findFirst({
    where: { id: orderId.trim(), userId: user.id },
    include: { items: true, restaurant: true },
  });

  if (!order) {
    throw new DomainError(
      "ORDER_NOT_FOUND",
      `Order '${orderId}' not found for your account.`,
      404
    );
  }

  if (!CANCELLABLE_STATUSES.has(order.status)) {
    throw new DomainError(
      "ORDER_NOT_CANCELLABLE",
      `Order '${orderId}' cannot be cancelled because its current status is ${order.status}. Cancellation is only allowed in PLACED or ACCEPTED states.`,
      409,
      { current_status: order.status }
    );
  }

  let history: Array<{ status: string; at: string }> = [];
  try {
    history = JSON.parse(order.statusHistory);
  } catch {
    history = [];
  }
  history.push({ status: "CANCELLED", at: new Date().toISOString() });

  const updated = await prisma.order.update({
    where: { id: order.id },
    data: {
      status: "CANCELLED",
      statusHistory: JSON.stringify(history),
    },
    include: { items: true, restaurant: true },
  });

  return formatOrder(updated);
}

export async function listUserOrders(user: AuthenticatedUser, limit = 20) {
  const orders = await prisma.order.findMany({
    where: { userId: user.id },
    include: { items: true, restaurant: true },
    orderBy: { createdAt: "desc" },
    take: limit,
  });

  return orders.map(formatOrder);
}
