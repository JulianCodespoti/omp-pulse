// Only strings selected for this message. Never retain a Position, BatteryManager
// or user agent, or look up an address with a third-party geocoding service.
export type LocationPrecision = "approximate" | "precise";
export interface DeviceSnapshot {
  time?: string;
  zone?: string;
  location?: { precision: LocationPrecision; coordinates: string };
  device?: string;
  battery?: string;
}

export function deviceClock(now = new Date()): Pick<DeviceSnapshot, "time" | "zone"> {
  const offset = -now.getTimezoneOffset();
  const local = new Date(now.getTime() + offset * 60_000).toISOString().slice(0, 19);
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
  const minutes = String(Math.abs(offset) % 60).padStart(2, "0");
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    time: `${local}${offset < 0 ? "-" : "+"}${hours}:${minutes}`,
    zone,
  };
}

export function devicePlatform(): string {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return "Android";
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "iOS/iPadOS";
  if (/Windows/.test(ua)) return "Windows";
  if (/Macintosh/.test(ua)) return "macOS";
  if (/CrOS/.test(ua)) return "ChromeOS";
  if (/Linux/.test(ua)) return "Linux";
  return "Web browser";
}

export async function deviceBattery(): Promise<string> {
  const nav = navigator as Navigator & { getBattery?: () => Promise<{ level: number; charging: boolean }> };
  const status = await nav.getBattery?.();
  if (!status || !Number.isFinite(status.level)) throw new Error("Battery unavailable");
  return `${Math.round(status.level * 100)}%, ${status.charging ? "charging" : "not charging"}`;
}

export async function deviceLocation(precision: LocationPrecision): Promise<NonNullable<DeviceSnapshot["location"]>> {
  if (!window.isSecureContext || !navigator.geolocation) {
    throw new Error("Location requires a secure connection and a supported browser or app.");
  }
  const precise = precision === "precise";
  const { promise, resolve, reject } = Promise.withResolvers<GeolocationPosition>();
  navigator.geolocation.getCurrentPosition(resolve, error => reject(new Error(error.code === 1
      ? "Location permission denied. Check your device settings or leave location off."
      : "Couldn’t get a location. Try again or leave location off.")),
    { enableHighAccuracy: precise, maximumAge: 0, timeout: 12_000 });
  const { coords } = await promise;
  // Low accuracy is a hint, not a privacy boundary. Round before keeping the result.
  const digits = precise ? 5 : 1;
  const accuracy = precise ? ` (±${Math.ceil(coords.accuracy)} m)` : "";
  return { precision, coordinates: `${coords.latitude.toFixed(digits)}, ${coords.longitude.toFixed(digits)}${accuracy}` };
}

export function formatDeviceContext(snapshot: DeviceSnapshot): string {
  const { time, zone, location, device, battery } = snapshot;
  const lines = [
    time && `Local time: ${time}`,
    zone && `Time zone: ${zone}`,
    location && `Location (${location.precision}): ${location.coordinates}`,
    device && `Platform: ${device}`,
    battery && `Battery: ${battery}`,
  ].filter(Boolean);
  return lines.length ? `<device_context>\n${lines.join("\n")}\n</device_context>` : "";
}

// Materialise only the new user turn before it enters the durable outbox. No
// clock, permission or history reads here or during replay, retry or reconnect.
export function withDeviceContext(text: string, snapshot: DeviceSnapshot | null): string {
  if (!snapshot) return text;
  const block = formatDeviceContext(snapshot);
  return block ? [text.trim(), block].filter(Boolean).join("\n\n") : text;
}
