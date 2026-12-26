import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "../../../data");

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

const prisma = new PrismaClient();

async function main() {
  const restaurantsPath = path.join(DATA_DIR, "restaurants.json");
  const dishesPath = path.join(DATA_DIR, "dishes.json");

  const restaurants: RawRestaurant[] = JSON.parse(
    fs.readFileSync(restaurantsPath, "utf-8")
  );
  const dishes: RawDish[] = JSON.parse(fs.readFileSync(dishesPath, "utf-8"));

  console.log(
    `Seeding ${restaurants.length} restaurants and ${dishes.length} dishes...`
  );

  for (const r of restaurants) {
    await prisma.restaurant.upsert({
      where: { id: r.id },
      update: {
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        description: r.description,
        lat: r.lat,
        lng: r.lng,
        rating: r.rating,
        openHours: r.open_hours,
        isOpen: r.is_open,
        priceBand: r.price_band,
      },
      create: {
        id: r.id,
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        description: r.description,
        lat: r.lat,
        lng: r.lng,
        rating: r.rating,
        openHours: r.open_hours,
        isOpen: r.is_open,
        priceBand: r.price_band,
      },
    });
  }

  // Batch dish upserts in chunks for speed while remaining 100% idempotent
  const CHUNK_SIZE = 100;
  for (let i = 0; i < dishes.length; i += CHUNK_SIZE) {
    const chunk = dishes.slice(i, i + CHUNK_SIZE);
    await prisma.$transaction(
      chunk.map((d) =>
        prisma.dish.upsert({
          where: { id: d.id },
          update: {
            restaurantId: d.restaurant_id,
            name: d.name,
            vegType: d.veg_type,
            jainFriendly: d.jain_friendly,
            spiceLevel: d.spice_level,
            allergens: JSON.stringify(d.allergens ?? []),
            price: d.price,
            prepMinutes: d.prep_minutes,
            rating: d.rating,
          },
          create: {
            id: d.id,
            restaurantId: d.restaurant_id,
            name: d.name,
            vegType: d.veg_type,
            jainFriendly: d.jain_friendly,
            spiceLevel: d.spice_level,
            allergens: JSON.stringify(d.allergens ?? []),
            price: d.price,
            prepMinutes: d.prep_minutes,
            rating: d.rating,
          },
        })
      )
    );
  }

  const [rCount, dCount, closedCount] = await Promise.all([
    prisma.restaurant.count(),
    prisma.dish.count(),
    prisma.restaurant.count({ where: { isOpen: false } }),
  ]);

  console.log(
    `Seed complete: ${rCount} restaurants (${closedCount} closed), ${dCount} dishes.`
  );
}

main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
