import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const TEST_KEY = "11111111-2222-4333-8444-555555555555";

let dir;
let APIKeys;

function makeReq(ip) {
    return {
        ip,
        get(name) {
            if (name.toLowerCase() === "authorization") {
                return `Api-Key ${TEST_KEY}`;
            }
            return undefined;
        },
    };
}

before(async () => {
    dir = await mkdtemp(join(tmpdir(), "cobalt-apikey-ip-"));
    const keysPath = join(dir, "keys.json");
    await writeFile(keysPath, JSON.stringify({
        [TEST_KEY]: {
            name: "test",
            ips: ["127.0.0.1", "172.30.0.0/24", "2001:db8::/32"],
        },
    }));

    process.env.API_URL = "http://127.0.0.1:9900/";
    APIKeys = await import("../src/security/api-keys.js");
    APIKeys.setup(new URL(`file://${keysPath}`));

    for (let i = 0; i < 40; i++) {
        if (APIKeys.validateAuthorization(makeReq("127.0.0.1")).success) break;
        await sleep(25);
    }
});

after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
});

test("validateAuthorization matches IPv4-mapped IPv6 addresses against IPv4 allowlists", () => {
    assert.equal(APIKeys.validateAuthorization(makeReq("127.0.0.1")).success, true);
    assert.equal(APIKeys.validateAuthorization(makeReq("::ffff:127.0.0.1")).success, true);
    assert.equal(APIKeys.validateAuthorization(makeReq("172.30.0.1")).success, true);
    assert.equal(APIKeys.validateAuthorization(makeReq("::ffff:172.30.0.1")).success, true);
    assert.equal(APIKeys.validateAuthorization(makeReq("2001:db8::1")).success, true);

    assert.deepEqual(APIKeys.validateAuthorization(makeReq("198.51.100.1")), {
        success: false,
        error: "ip_not_allowed",
    });
    assert.deepEqual(APIKeys.validateAuthorization(makeReq("::ffff:198.51.100.1")), {
        success: false,
        error: "ip_not_allowed",
    });
    assert.deepEqual(APIKeys.validateAuthorization(makeReq("2001:db9::1")), {
        success: false,
        error: "ip_not_allowed",
    });
});
