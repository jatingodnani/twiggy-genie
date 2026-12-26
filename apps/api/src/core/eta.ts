import { CONFIG } from "../config.js";

const EARTH_RADIUS_KM = 6371;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle distance between two lat/lng coordinates in kilometres.
 */
export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export interface EtaBreakdown {
  distanceKm: number;
  prepMinutes: number;
  travelMinutes: number;
  etaMinutes: number;
}

/**
 * Delivery ETA = prep_minutes + distance-based travel time + pickup buffer.
 */
export function calculateEta(
  from: { lat: number; lng: number },
  to: { lat: number; lng: number },
  prepMinutes: number
): EtaBreakdown {
  const distanceKm = Number(
    haversineKm(from.lat, from.lng, to.lat, to.lng).toFixed(2)
  );
  const rawTravel = (distanceKm / CONFIG.avgDeliverySpeedKmh) * 60;
  const travelMinutes = Math.max(
    5,
    Math.ceil(rawTravel) + CONFIG.pickupBufferMinutes
  );
  return {
    distanceKm,
    prepMinutes,
    travelMinutes,
    etaMinutes: prepMinutes + travelMinutes,
  };
}
