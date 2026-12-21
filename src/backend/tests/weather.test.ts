import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { clearWeatherCache, describeLocation, fetchWeather, normaliseLocation, type Fetcher } from "../utils/weather";

const PAYLOAD = {
    current_condition: [
        { temp_C: "7", temp_F: "45", FeelsLikeC: "4", humidity: "81", windspeedKmph: "14", weatherDesc: [{ value: "Light rain" }], observation_time: "09:10 AM" },
    ],
    nearest_area: [{ areaName: [{ value: "Berlin" }], region: [{ value: "Berlin" }], country: [{ value: "Germany" }] }],
};

function reply(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => clearWeatherCache());

test("weather: parses the current conditions and names the place", async () => {
    const seen: string[] = [];
    const fetcher: Fetcher = async url => {
        seen.push(url);
        return reply(PAYLOAD);
    };
    const data = await fetchWeather("  Berlin  ", fetcher);
    assert.equal(seen[0], "https://wttr.in/Berlin?format=j1");
    assert.equal(data.tempC, 7);
    assert.equal(data.feelsLikeC, 4);
    assert.equal(data.humidityPercent, 81);
    assert.equal(data.description, "Light rain");
    assert.equal(describeLocation(data), "Berlin, Germany");
});

test("weather: the location is encoded and cut to a sane length", async () => {
    const seen: string[] = [];
    const fetcher: Fetcher = async url => {
        seen.push(url);
        return reply(PAYLOAD);
    };
    await fetchWeather("a/b?c=d#e", fetcher);
    assert.ok(seen[0].startsWith("https://wttr.in/a%2Fb%3Fc%3Dd%23e?"));
    assert.equal(normaliseLocation("x".repeat(500)).length, 100);
    assert.equal(normaliseLocation(42), "");
});

test("weather: answers are cached for ten minutes per place", async () => {
    let calls = 0;
    const fetcher: Fetcher = async () => {
        calls++;
        return reply(PAYLOAD);
    };
    const t0 = 1_000_000;
    await fetchWeather("Berlin", fetcher, t0);
    await fetchWeather("berlin", fetcher, t0 + 9 * 60_000);
    assert.equal(calls, 1);
    await fetchWeather("Berlin", fetcher, t0 + 11 * 60_000);
    assert.equal(calls, 2);
    await fetchWeather("Paris", fetcher, t0 + 11 * 60_000);
    assert.equal(calls, 3);
});

test("weather: upstream failures and empty answers are errors, and not cached", async () => {
    let mode: "down" | "empty" | "ok" = "down";
    const fetcher: Fetcher = async () => (mode === "down" ? reply({}, 503) : mode === "empty" ? reply({ current_condition: [] }) : reply(PAYLOAD));
    await assert.rejects(fetchWeather("Berlin", fetcher), /HTTP 503/);
    mode = "empty";
    await assert.rejects(fetchWeather("Berlin", fetcher), /No weather data/);
    mode = "ok";
    assert.equal((await fetchWeather("Berlin", fetcher)).tempC, 7);
});
