const TTL_MS = 10 * 60 * 1000;
const CACHE_LIMIT = 50;
const TIMEOUT_MS = 15_000;

interface WttrCurrent {
    temp_C: string;
    temp_F: string;
    FeelsLikeC: string;
    humidity: string;
    windspeedKmph: string;
    weatherDesc: Array<{ value: string }>;
    observation_time: string;
}

interface WttrArea {
    areaName: Array<{ value: string }>;
    region: Array<{ value: string }>;
    country: Array<{ value: string }>;
}

export interface WeatherData {
    location: { name?: string; region?: string; country?: string } | string;
    tempC: number;
    tempF: number;
    feelsLikeC: number;
    humidityPercent: number;
    windKmph: number;
    description: string;
    observedAt: string;
}

export type Fetcher = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;

const cache = new Map<string, { at: number; data: WeatherData }>();

export function clearWeatherCache(): void {
    cache.clear();
}

export function normaliseLocation(raw: unknown): string {
    return typeof raw === "string" ? raw.trim().replace(/\s+/g, " ").slice(0, 100) : "";
}

export function describeLocation(data: WeatherData): string {
    if (typeof data.location === "string") return data.location;
    return [data.location.name, data.location.country].filter(Boolean).join(", ");
}

export async function fetchWeather(rawLocation: unknown, fetcher: Fetcher = fetch, now: number = Date.now()): Promise<WeatherData> {
    const location = normaliseLocation(rawLocation);
    const key = location.toLowerCase();
    const hit = cache.get(key);
    if (hit && now - hit.at < TTL_MS) return hit.data;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
        const response = await fetcher(`https://wttr.in/${encodeURIComponent(location)}?format=j1`, {
            signal: controller.signal,
            headers: { Accept: "application/json", "User-Agent": "curl/8" },
        });
        if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
        const json = (await response.json()) as { current_condition?: WttrCurrent[]; nearest_area?: WttrArea[] };
        const current = json.current_condition?.[0];
        const area = json.nearest_area?.[0];
        if (!current) throw new Error("No weather data returned");
        const data: WeatherData = {
            location: area
                ? { name: area.areaName?.[0]?.value, region: area.region?.[0]?.value, country: area.country?.[0]?.value }
                : location || "auto",
            tempC: Number(current.temp_C),
            tempF: Number(current.temp_F),
            feelsLikeC: Number(current.FeelsLikeC),
            humidityPercent: Number(current.humidity),
            windKmph: Number(current.windspeedKmph),
            description: current.weatherDesc?.[0]?.value || "",
            observedAt: current.observation_time,
        };
        if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
        cache.set(key, { at: now, data });
        return data;
    } catch (err: any) {
        throw new Error(err.name === "AbortError" ? "Weather request timed out" : err.message);
    } finally {
        clearTimeout(timer);
    }
}
