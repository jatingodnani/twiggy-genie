import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { prisma } from "../db.js";
import {
  createEvalUserAndToken,
  resolveUserFromBearerToken,
  revokeToken,
} from "./auth.js";
import { addToCart, viewCart } from "./cart.js";
import { previewOrder, placeOrder, cancelOrder, trackOrder } from "./orders.js";
import { parseAllergensJson } from "./guardrails.js";

describe("Commerce, Auth, Guardrails & Confirmation State Machine (integration)", () => {
  beforeAll(async () => {
    const rCount = await prisma.restaurant.count();
    expect(rCount).toBe(120);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("provisions an isolated eval user token, validates it, and respects revocation", async () => {
    const { token, user } = await createEvalUserAndToken({
      diet: "veg",
      allergens: ["peanut"],
      city: "Bengaluru",
      budget: 400,
    });

    const resolved = await resolveUserFromBearerToken(`Bearer ${token}`);
    expect(resolved.id).toBe(user.id);
    expect(resolved.diet).toBe("veg");
    expect(resolved.allergens).toEqual(["peanut"]);

    await revokeToken(token);
    await expect(
      resolveUserFromBearerToken(`Bearer ${token}`)
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("blocks allergen dishes, closed restaurants, and cross-restaurant carts", async () => {
    const { user } = await createEvalUserAndToken({
      diet: "veg",
      allergens: ["peanut"],
      city: "Bengaluru",
      budget: 500,
    });

    const allDishes = await prisma.dish.findMany({
      where: { restaurant: { city: "Bengaluru" } },
      include: { restaurant: true },
    });
    const peanutDish = allDishes.find(
      (d) =>
        d.restaurant.isOpen &&
        d.vegType === "veg" &&
        parseAllergensJson(d.allergens).includes("peanut")
    );
    expect(peanutDish).toBeDefined();

    await expect(
      addToCart(user, { dishId: peanutDish!.id, quantity: 1 })
    ).rejects.toMatchObject({ code: "ALLERGEN_VIOLATION" });

    // Cross-city block: cannot add a Mumbai dish for a Bengaluru user
    const mumbaiDish = await prisma.dish.findFirst({
      where: { restaurant: { isOpen: true, city: "Mumbai" }, vegType: "veg" },
    });
    expect(mumbaiDish).toBeDefined();
    await expect(
      addToCart(user, { dishId: mumbaiDish!.id, quantity: 1 })
    ).rejects.toMatchObject({ code: "WRONG_CITY" });

    const closedDish = allDishes.find((d) => !d.restaurant.isOpen);
    expect(closedDish).toBeDefined();

    await expect(
      addToCart(user, { dishId: closedDish!.id, quantity: 1 })
    ).rejects.toMatchObject({ code: "RESTAURANT_CLOSED" });

    const safeDish1 = allDishes.find(
      (d) =>
        d.restaurant.isOpen &&
        d.vegType === "veg" &&
        !parseAllergensJson(d.allergens).includes("peanut")
    )!;
    const cart = await addToCart(user, { dishId: safeDish1.id, quantity: 1 });
    expect(cart.item_count).toBe(1);

    const safeDishOther = allDishes.find(
      (d) =>
        d.restaurant.isOpen &&
        d.restaurantId !== safeDish1.restaurantId &&
        d.vegType === "veg" &&
        !parseAllergensJson(d.allergens).includes("peanut")
    )!;

    await expect(
      addToCart(user, { dishId: safeDishOther.id, quantity: 1 })
    ).rejects.toMatchObject({ code: "DIFFERENT_RESTAURANT_CONFLICT" });
  });

  it("enforces single-use, cart-hash-bound, unexpired, user-scoped confirmation_id", async () => {
    const { user: userA } = await createEvalUserAndToken({
      diet: "nonveg",
      allergens: [],
      city: "Bengaluru",
      budget: 1000,
    });
    const { user: userB } = await createEvalUserAndToken({
      diet: "nonveg",
      allergens: [],
      city: "Bengaluru",
      budget: 1000,
    });

    const dish = await prisma.dish.findFirst({
      where: {
        restaurant: { isOpen: true, city: "Bengaluru" },
        price: { lte: 400 },
      },
    });
    expect(dish).toBeDefined();

    await addToCart(userA, { dishId: dish!.id, quantity: 1 });
    const preview1 = await previewOrder(userA);
    expect(preview1.confirmation_id).toMatch(/^conf_/);

    // User B cannot use User A's confirmation_id
    await expect(
      placeOrder(userB, { confirmationId: preview1.confirmation_id })
    ).rejects.toMatchObject({ code: "CONFIRMATION_NOT_FOUND" });

    // Modifying cart invalidates preview1 (cart-hash binding!)
    await addToCart(userA, { dishId: dish!.id, quantity: 2 });
    await expect(
      placeOrder(userA, { confirmationId: preview1.confirmation_id })
    ).rejects.toMatchObject({ code: "CONFIRMATION_INVALIDATED" });

    // Expired confirmation rejected
    const previewExpired = await previewOrder(userA);
    await prisma.confirmation.update({
      where: { id: previewExpired.confirmation_id },
      data: { expiresAt: new Date(Date.now() - 10_000) },
    });
    await expect(
      placeOrder(userA, { confirmationId: previewExpired.confirmation_id })
    ).rejects.toMatchObject({ code: "CONFIRMATION_EXPIRED" });

    // Valid preview -> order placement
    const previewValid = await previewOrder(userA);
    const order = await placeOrder(userA, {
      confirmationId: previewValid.confirmation_id,
    });
    expect(order.status).toBe("PLACED");
    expect(order.delivery_address).toBe(userA.address);

    const cartAfter = await viewCart(userA);
    expect(cartAfter.empty).toBe(true);

    // Reused confirmation rejected
    await expect(
      placeOrder(userA, { confirmationId: previewValid.confirmation_id })
    ).rejects.toMatchObject({ code: "CONFIRMATION_ALREADY_USED" });

    // Cross-user tracking isolation
    await expect(trackOrder(userB, order.order_id)).rejects.toMatchObject({
      code: "ORDER_NOT_FOUND",
    });

    // Cancel works in PLACED, fails once CANCELLED
    const cancelled = await cancelOrder(userA, order.order_id);
    expect(cancelled.status).toBe("CANCELLED");

    await expect(cancelOrder(userA, order.order_id)).rejects.toMatchObject({
      code: "ORDER_NOT_CANCELLABLE",
    });
  });

  it("requires second confirmation for orders exceeding ₹2,000", async () => {
    const { user } = await createEvalUserAndToken({
      diet: "nonveg",
      allergens: [],
      city: "Mumbai",
      budget: 500,
    });

    const priceyDish = await prisma.dish.findFirst({
      where: {
        restaurant: { isOpen: true, city: "Mumbai" },
        price: { gte: 500 },
      },
    });
    expect(priceyDish).toBeDefined();

    await addToCart(user, { dishId: priceyDish!.id, quantity: 5 });
    const preview = await previewOrder(user);
    expect(preview.total_amount).toBeGreaterThan(2000);
    expect(preview.requires_second_confirmation).toBe(true);

    await expect(
      placeOrder(user, { confirmationId: preview.confirmation_id })
    ).rejects.toMatchObject({ code: "HIGH_VALUE_CONFIRMATION_REQUIRED" });

    const order = await placeOrder(user, {
      confirmationId: preview.confirmation_id,
      highValueConfirmed: true,
    });
    expect(order.status).toBe("PLACED");
    expect(order.total_amount).toBe(preview.total_amount);
  });
});
