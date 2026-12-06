import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { before, test } from "node:test";

const TEST_JWT_SECRET = "0123456789abcdef0123456789abcdef";

let loadEnvs;
let jwt;

before(async () => {
    process.env.API_URL = "http://127.0.0.1:9900/";
    process.env.TURNSTILE_SITEKEY = "test-sitekey";
    process.env.TURNSTILE_SECRET = "test-secret";
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.JWT_EXPIRY = "3600";

    ({ default: jwt } = await import("../src/security/jwt.js"));
    ({ loadEnvs } = await import("../src/core/env.js"));
});

test("loadEnvs parses JWT_EXPIRY as a positive integer and falls back to 120", () => {
    assert.equal(loadEnvs({ JWT_EXPIRY: "3600" }).jwtLifetime, 3600);
    assert.equal(loadEnvs({}).jwtLifetime, 120);
    assert.equal(loadEnvs({ JWT_EXPIRY: "0" }).jwtLifetime, 120);
    assert.equal(loadEnvs({ JWT_EXPIRY: "-30" }).jwtLifetime, 120);
    assert.equal(loadEnvs({ JWT_EXPIRY: "invalid" }).jwtLifetime, 120);
});

test("jwt.generate emits a numeric exp and jwt.verify rejects string exp claims", () => {
    const ip = "198.51.100.1";
    const now = Math.floor(Date.now() / 1000);
    const issued = jwt.generate(ip);

    assert.equal(issued.exp, 3598);

    const [, payloadB64] = issued.token.split(".");
    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString());
    assert.equal(typeof payload.exp, "number");
    assert.ok(payload.exp >= now + 3595 && payload.exp <= now + 3605, `unexpected exp: ${payload.exp}`);
    assert.equal(jwt.verify(issued.token, ip), true);

    // Tokens signed with the previous string-concatenated exp must be rejected
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const sub = createHmac("sha256", TEST_JWT_SECRET).update(ip).digest("base64url").slice(0, 8);
    const legacyPayload = Buffer.from(JSON.stringify({ jti: "legacy01", sub, exp: `${now}3600` })).toString("base64url");
    const signature = createHmac("sha256", TEST_JWT_SECRET).update(`${header}.${legacyPayload}`).digest("base64url");

    assert.equal(jwt.verify(`${header}.${legacyPayload}.${signature}`, ip), false);
});
