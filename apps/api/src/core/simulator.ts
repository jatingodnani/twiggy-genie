import { EventEmitter } from "node:events";
import { prisma } from "../db.js";
import { CONFIG } from "../config.js";

const LIFECYCLE_FLOW = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
] as const;

export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(100);

export interface OrderStatusEvent {
  orderId: string;
  userId: string;
  status: string;
  at: string;
}

/**
 * Stateless simulator tick: compares elapsed time since the last status transition
 * against CONFIG.simulatorStepSeconds so restarts never lose track of orders.
 */
export async function advanceActiveOrdersOnce(): Promise<number> {
  const activeOrders = await prisma.order.findMany({
    where: {
      status: { in: ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY"] },
    },
  });

  let advancedCount = 0;
  const now = Date.now();
  const stepMs = CONFIG.simulatorStepSeconds * 1000;

  for (const order of activeOrders) {
    const idx = LIFECYCLE_FLOW.indexOf(
      order.status as (typeof LIFECYCLE_FLOW)[number]
    );
    if (idx === -1 || idx >= LIFECYCLE_FLOW.length - 1) continue;

    let history: Array<{ status: string; at: string }> = [];
    try {
      history = JSON.parse(order.statusHistory);
    } catch {
      history = [{ status: order.status, at: order.createdAt.toISOString() }];
    }

    const lastAt = history.length
      ? new Date(history[history.length - 1].at).getTime()
      : order.createdAt.getTime();

    if (now - lastAt < stepMs) continue;

    const nextStatus = LIFECYCLE_FLOW[idx + 1];
    const atIso = new Date(now).toISOString();
    history.push({ status: nextStatus, at: atIso });

    await prisma.order.update({
      where: { id: order.id },
      data: {
        status: nextStatus,
        statusHistory: JSON.stringify(history),
      },
    });

    const event: OrderStatusEvent = {
      orderId: order.id,
      userId: order.userId,
      status: nextStatus,
      at: atIso,
    };
    orderEvents.emit(`order:${order.id}`, event);
    orderEvents.emit(`user:${order.userId}`, event);
    advancedCount++;
  }

  return advancedCount;
}

let timer: NodeJS.Timeout | null = null;

export function startOrderSimulator() {
  if (timer) return;
  timer = setInterval(() => {
    advanceActiveOrdersOnce().catch((err) => {
      console.error("[simulator] tick failed:", err);
    });
  }, CONFIG.simulatorIntervalMs);
  timer.unref?.();
}

export function stopOrderSimulator() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
