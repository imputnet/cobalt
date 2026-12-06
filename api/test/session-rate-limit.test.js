import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import express from "express";

let apiBase;
let jwt;

async function getFreePort() {
    const probe = createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const { port } = probe.address();
    probe.close();
    await once(probe, "close");
    return port;
}

before(async () => {
    const port = await getFreePort();
    apiBase = `http://127.0.0.1:${port}`;

    process.env.API_URL = `${apiBase}/`;
    process.env.API_PORT = String(port);
    process.env.API_LISTEN_ADDRESS = "127.0.0.1";
    process.env.TURNSTILE_SITEKEY = "test-sitekey";
    process.env.TURNSTILE_SECRET = "test-secret";
    process.env.JWT_SECRET = "0123456789abcdef0123456789abcdef";
    process.env.RATELIMIT_WINDOW = "60";
    process.env.RATELIMIT_MAX = "2";
    delete process.env.API_REDIS_URL;

    ({ default: jwt } = await import("../src/security/jwt.js"));
    const { env } = await import("../src/config.js");
    const { runAPI } = await import("../src/core/api.js");

    await runAPI(express, express(), process.cwd(), false);

    for (let i = 0; i < 40; i++) {
        try {
            const res = await fetch(`${apiBase}/`);
            if (res.ok && +env.tunnelPort !== port) break;
        } catch {}
        await sleep(25);
    }
});

test("session POST / enforces rate limits with the default in-memory store", async () => {
    const clientIP = "198.51.100.10";
    const { token } = jwt.generate(clientIP);

    const send = async () => {
        const res = await fetch(`${apiBase}/`, {
            method: "POST",
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
                "X-Forwarded-For": clientIP,
            },
            body: JSON.stringify({ url: "https://example.invalid/x" }),
            signal: AbortSignal.timeout(10000),
        });
        return {
            status: res.status,
            remaining: res.headers.get("ratelimit-remaining"),
            body: await res.json(),
        };
    };

    const r1 = await send();
    assert.equal(r1.status, 400);
    assert.equal(r1.remaining, "1");

    const r2 = await send();
    assert.equal(r2.status, 400);
    assert.equal(r2.remaining, "0");

    const r3 = await send();
    assert.equal(r3.status, 429);
    assert.equal(r3.body?.error?.code, "error.api.rate_exceeded");
});
