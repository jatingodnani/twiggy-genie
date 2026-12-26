import "dotenv/config";

export const CITY_COORDS: Record<
  string,
  { lat: number; lng: number; defaultAddress: string }
> = {
  Bengaluru: {
    lat: 12.9716,
    lng: 77.5946,
    defaultAddress: "MG Road, Bengaluru 560001",
  },
  Mumbai: {
    lat: 19.076,
    lng: 72.8777,
    defaultAddress: "Bandra West, Mumbai 400050",
  },
  Delhi: {
    lat: 28.6139,
    lng: 77.209,
    defaultAddress: "Connaught Place, New Delhi 110001",
  },
  Hyderabad: {
    lat: 17.385,
    lng: 78.4867,
    defaultAddress: "Banjara Hills, Hyderabad 500034",
  },
  Chennai: {
    lat: 13.0827,
    lng: 80.2707,
    defaultAddress: "T. Nagar, Chennai 600017",
  },
  Pune: {
    lat: 18.5204,
    lng: 73.8567,
    defaultAddress: "Koregaon Park, Pune 411001",
  },
};

export function resolveCityDefaults(city: string) {
  const match = Object.keys(CITY_COORDS).find(
    (c) => c.toLowerCase() === city.trim().toLowerCase()
  );
  const key = match ?? "Bengaluru";
  return { city: key, ...CITY_COORDS[key] };
}

export const CONFIG = {
  port: Number(process.env.PORT ?? 4000),
  corsOrigin: process.env.CORS_ORIGIN ?? "http://localhost:3000",
  tokenTtlHours: Number(process.env.TOKEN_TTL_HOURS ?? 24),
  evalTokenTtlHours: Number(process.env.EVAL_TOKEN_TTL_HOURS ?? 2),
  confirmationTtlSeconds: Number(process.env.CONFIRMATION_TTL_SECONDS ?? 300),
  highValueThresholdInr: Number(process.env.HIGH_VALUE_THRESHOLD_INR ?? 2000),
  deliveryFeeInr: 40,
  freeDeliveryAboveInr: 500,
  taxRate: 0.05,
  avgDeliverySpeedKmh: 22,
  pickupBufferMinutes: 4,
  simulatorIntervalMs: Number(process.env.SIMULATOR_INTERVAL_MS ?? 5000),
  simulatorStepSeconds: Number(process.env.SIMULATOR_STEP_SECONDS ?? 15),
  llm: {
    baseUrl: process.env.LLM_BASE_URL ?? "https://api.studio.nebius.ai/v1",
    apiKey: process.env.LLM_API_KEY ?? "",
    model:
      process.env.LLM_MODEL ?? "meta-llama/Meta-Llama-3.1-70B-Instruct",
  },
} as const;
