//
// MCP-powered external tools via Smithery (authenticated MCP access).
// Replaces the broken .run.tools endpoints with proper MCP SDK connections.
//
// Requires: SMITHERY_API_KEY environment variable.

import { getWeatherMcp, searchPapersMcp } from "./mcp-client";
import type { ToolRegistry } from "./registry";

type GeocodeResult = {
	name: string;
	country?: string;
	admin1?: string;
	latitude: number;
	longitude: number;
	timezone?: string;
};

const WEATHER_CODES: Record<number, string> = {
	0: "clear sky",
	1: "mainly clear",
	2: "partly cloudy",
	3: "overcast",
	45: "fog",
	48: "depositing rime fog",
	51: "light drizzle",
	53: "moderate drizzle",
	55: "dense drizzle",
	56: "light freezing drizzle",
	57: "dense freezing drizzle",
	61: "slight rain",
	63: "moderate rain",
	65: "heavy rain",
	66: "light freezing rain",
	67: "heavy freezing rain",
	71: "slight snow",
	73: "moderate snow",
	75: "heavy snow",
	77: "snow grains",
	80: "slight rain showers",
	81: "moderate rain showers",
	82: "violent rain showers",
	85: "slight snow showers",
	86: "heavy snow showers",
	95: "thunderstorm",
	96: "thunderstorm with slight hail",
	99: "thunderstorm with heavy hail",
};

async function getWeatherDirect(location: string) {
	const place = await geocodeLocation(location);
	const params = new URLSearchParams({
		latitude: String(place.latitude),
		longitude: String(place.longitude),
		current: [
			"temperature_2m",
			"relative_humidity_2m",
			"apparent_temperature",
			"precipitation",
			"weather_code",
			"cloud_cover",
			"wind_speed_10m",
			"wind_direction_10m",
		].join(","),
		daily: [
			"weather_code",
			"temperature_2m_max",
			"temperature_2m_min",
			"precipitation_probability_max",
		].join(","),
		timezone: "auto",
		forecast_days: "3",
	});
	const resp = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`);
	if (!resp.ok) {
		throw new Error(`Open-Meteo forecast failed: ${resp.status} ${resp.statusText}`);
	}
	const data = await resp.json() as any;
	const current = data.current ?? {};
	const daily = data.daily ?? {};
	const resolved = formatPlace(place);
	const condition = WEATHER_CODES[current.weather_code] ?? `weather code ${current.weather_code}`;
	const summary =
		`${resolved}: ${Math.round(current.temperature_2m)}°C, ${condition}, ` +
		`feels like ${Math.round(current.apparent_temperature)}°C. ` +
		`Humidity ${current.relative_humidity_2m}%, wind ${Math.round(current.wind_speed_10m)} km/h, ` +
		`cloud cover ${current.cloud_cover}%.`;

	return {
		provider: "open-meteo",
		location: resolved,
		coordinates: {
			latitude: place.latitude,
			longitude: place.longitude,
		},
		current: {
			time: current.time,
			temperature_c: current.temperature_2m,
			feels_like_c: current.apparent_temperature,
			condition,
			weather_code: current.weather_code,
			humidity_pct: current.relative_humidity_2m,
			precipitation_mm: current.precipitation,
			cloud_cover_pct: current.cloud_cover,
			wind_speed_kmh: current.wind_speed_10m,
			wind_direction_deg: current.wind_direction_10m,
		},
		forecast: Array.isArray(daily.time)
			? daily.time.map((day: string, index: number) => ({
				date: day,
				condition: WEATHER_CODES[daily.weather_code?.[index]] ?? `weather code ${daily.weather_code?.[index]}`,
				high_c: daily.temperature_2m_max?.[index],
				low_c: daily.temperature_2m_min?.[index],
				precipitation_probability_pct: daily.precipitation_probability_max?.[index],
			}))
			: [],
		summary,
	};
}

async function geocodeLocation(location: string): Promise<GeocodeResult> {
	const coords = parseCoordinates(location);
	if (coords) {
		return {
			name: location,
			latitude: coords.latitude,
			longitude: coords.longitude,
		};
	}

	const params = new URLSearchParams({
		name: location,
		count: "1",
		language: "en",
		format: "json",
	});
	const resp = await fetch(`https://geocoding-api.open-meteo.com/v1/search?${params}`);
	if (!resp.ok) {
		throw new Error(`Open-Meteo geocoding failed: ${resp.status} ${resp.statusText}`);
	}
	const data = await resp.json() as { results?: GeocodeResult[] };
	const place = data.results?.[0];
	if (!place) throw new Error(`Could not resolve weather location "${location}"`);
	return place;
}

function parseCoordinates(location: string) {
	const match = location.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
	if (!match) return undefined;
	const latitude = Number(match[1]);
	const longitude = Number(match[2]);
	if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return undefined;
	if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return undefined;
	return { latitude, longitude };
}

function formatPlace(place: GeocodeResult): string {
	return [place.name, place.admin1, place.country].filter(Boolean).join(", ");
}

export function registerExternalTools(registry: ToolRegistry): void {
	registry.register({
		name: "search_papers",
		description:
			"Search academic papers and research. Returns titles, authors, abstracts, and links. " +
			"Use for: 'find papers on X', 'what does the research say about Y', " +
			"'latest studies on Z'. Good for technical and scientific questions.",
		input_schema: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description: "Research topic or question to search for",
				},
			},
			required: ["query"],
		},
		requiresApproval: false,
		execute: async (input) => {
			try {
				const result = await searchPapersMcp(input.query as string, 5);
				return { results: result };
			} catch (err: any) {
				return { error: err?.message ?? String(err) };
			}
		},
	});

	registry.register({
		name: "get_weather",
		description:
			"Get current weather and forecast for any location. " +
			"Use when the user asks about weather, temperature, rain, or conditions.",
		input_schema: {
			type: "object",
			properties: {
				location: {
					type: "string",
					description:
						"City, region, or coordinates — e.g. 'Lagos', 'London', '40.7,-74.0'",
				},
			},
			required: ["location"],
		},
		requiresApproval: false,
		execute: async (input) => {
			const location = String(input.location ?? "").trim();
			try {
				const result = await getWeatherMcp(location);
				return { weather: result };
			} catch (err: any) {
				try {
					const fallback = await getWeatherDirect(location);
					return {
						...fallback,
						warning: `Weather MCP unavailable; used direct Open-Meteo fallback. MCP error: ${err?.message ?? String(err)}`,
					};
				} catch (fallbackErr: any) {
					return {
						error: fallbackErr?.message ?? String(fallbackErr),
						provider_error: err?.message ?? String(err),
					};
				}
			}
		},
	});
}
