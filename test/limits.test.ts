/**
 * Editable limits (owner-approved 2026-11-28): the four usage limits can be
 * set on /settings from 0 to a hard ceiling. These tests pin the rules that
 * keep that from weakening a guardrail.
 */
import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteAccount, saveAccount } from "../src/accounts";
import { LINK_SCOPES } from "../src/google";
import { clearAccessTokenCache } from "../src/google-api";
import {
	clearLimitCache,
	effectiveLimits,
	enforceReadRateLimit,
	enforceWriteRateLimit,
	LIMIT_CACHE_MS,
	LIMIT_CEILINGS,
	LIMIT_DEFAULTS,
	LIMIT_KINDS,
	limitDefault,
	parseLimitValue,
	reserveDailySend,
	reserveDailyShare,
	writeLimitOverride,
} from "../src/guardrails";
import { runReadTool } from "../src/tools";
import type { CounterKind } from "../src/usage-counter";

const BASE = "https://gobridge.test";
const CLIENT = { clientId: "client-limits-1", clientName: "Claude" };
const DEFAULTS = { read: 300, send: 25, share: 10, write: 60 };

let serial = 0;
const freshAlias = () => `limits-${++serial}`;

/** Each enforce / reserve function, by the limit it checks. */
const ENFORCE: Record<CounterKind, (e: Env, alias: string) => Promise<void>> = {
	read: enforceReadRateLimit,
	send: reserveDailySend,
	share: reserveDailyShare,
	write: enforceWriteRateLimit,
};

/** Writes an override straight into D1, as another isolate would have. */
async function store(kind: string, value: unknown) {
	await env.AUDIT_DB.prepare("INSERT OR REPLACE INTO limit_overrides (name, value, updated_at) VALUES (?, ?, ?)")
		.bind(kind, value, new Date().toISOString())
		.run();
	clearLimitCache();
}

const stored = async () =>
	(await env.AUDIT_DB.prepare("SELECT name, value FROM limit_overrides ORDER BY name").all<{ name: string; value: number }>())
		.results;

const limitAudit = async () =>
	(
		await env.AUDIT_DB.prepare(
			"SELECT tool, alias, client_id, outcome, meta FROM audit_writes WHERE tool IN ('set_limit', 'reset_limit') ORDER BY id",
		).all<{ tool: string; alias: string; client_id: string; outcome: string; meta: string }>()
	).results.map((row) => ({ ...row, meta: JSON.parse(row.meta) }));

/** The same environment with a database that cannot be read. */
const brokenDb = (overrides: Partial<Env> = {}) =>
	({
		...env,
		...overrides,
		AUDIT_DB: {
			batch: () => {
				throw new Error("d1 down");
			},
			prepare: () => {
				throw new Error("d1 down");
			},
		},
	}) as unknown as Env;

/** How many calls go through before the limit refuses, and the refusal's message. */
async function allowedCalls(kind: CounterKind, e: Env, max = 5): Promise<{ allowed: number; message: string }> {
	const alias = freshAlias();
	for (let i = 0; i < max; i++) {
		try {
			await ENFORCE[kind](e, alias);
		} catch (error) {
			return { allowed: i, message: (error as Error).message };
		}
	}
	return { allowed: max, message: "" };
}

beforeEach(async () => {
	await env.AUDIT_DB.prepare("DELETE FROM limit_overrides").run();
	await env.AUDIT_DB.prepare("DELETE FROM audit_writes WHERE tool IN ('set_limit', 'reset_limit')").run();
	clearLimitCache();
});

afterEach(async () => {
	vi.restoreAllMocks();
	clearAccessTokenCache();
	await env.AUDIT_DB.prepare("DELETE FROM limit_overrides").run();
	clearLimitCache();
});

describe("limit defaults, ceilings and parsing", () => {
	it("keeps the ceilings and built-in defaults fixed in code", () => {
		expect(LIMIT_CEILINGS).toEqual({ read: 1500, send: 100, share: 50, write: 300 });
		expect(LIMIT_DEFAULTS).toEqual(DEFAULTS);
		expect([...LIMIT_KINDS].sort()).toEqual(["read", "send", "share", "write"]);
	});

	it("reads each default from its var: an integer >= 0, anything else falls back", () => {
		const vars: Record<CounterKind, string> = {
			read: "READ_RATE_LIMIT_PER_HOUR",
			send: "DAILY_SEND_CAP",
			share: "DAILY_SHARE_CAP",
			write: "WRITE_RATE_LIMIT_PER_HOUR",
		};
		for (const kind of LIMIT_KINDS) {
			const withVar = (value: unknown) => limitDefault({ ...env, [vars[kind]]: value } as Env, kind);
			expect(limitDefault(env, kind), kind).toBe(DEFAULTS[kind]);
			expect(withVar("7"), kind).toBe(7);
			expect(withVar("0"), kind).toBe(0);
			for (const bad of ["", "abc", "-1", undefined, null]) expect(withVar(bad), `${kind} ${bad}`).toBe(DEFAULTS[kind]);
			// A var can never lift a limit past its ceiling either.
			expect(withVar("999999"), kind).toBe(LIMIT_CEILINGS[kind]);
		}
	});

	it("accepts only whole numbers from 0 to the ceiling", () => {
		for (const kind of LIMIT_KINDS) {
			const ceiling = LIMIT_CEILINGS[kind];
			expect(parseLimitValue(kind, "0")).toBe(0);
			expect(parseLimitValue(kind, String(ceiling))).toBe(ceiling);
			expect(parseLimitValue(kind, " 7 ")).toBe(7);
			for (const bad of [String(ceiling + 1), "-1", "1.5", "1e2", "0x10", "", " ", "abc", "7 7", "+7", "٣", "9999999999", null, 7, undefined]) {
				expect(parseLimitValue(kind, bad), `${kind} ${String(bad)}`).toBeNull();
			}
		}
	});
});

describe("effective limits", () => {
	it("uses the default when there is no override", async () => {
		expect(await effectiveLimits(env)).toEqual({ defaults: DEFAULTS, fresh: true, limits: DEFAULTS, overrides: {} });
	});

	it("uses the override in each of the four enforce / reserve functions, and names it in the refusal", async () => {
		const words: Record<CounterKind, string> = {
			read: "at most 2 read actions per account per hour",
			send: "at most 2 emails per account per day",
			share: "at most 2 share actions (share_file, copy_sheet_to) per account per day",
			write: "at most 2 write actions per account per hour",
		};
		for (const kind of LIMIT_KINDS) {
			await store(kind, 2);
			const result = await allowedCalls(kind, env);
			expect(result.allowed, kind).toBe(2);
			expect(result.message, kind).toContain(words[kind]);
		}
		expect((await effectiveLimits(env)).limits).toEqual({ read: 2, send: 2, share: 2, write: 2 });
	});

	it("blocks the action entirely at 0", async () => {
		for (const kind of LIMIT_KINDS) {
			await store(kind, 0);
			expect((await allowedCalls(kind, env)).allowed, kind).toBe(0);
		}
	});

	it("returns to the default when the override is reset", async () => {
		for (const kind of LIMIT_KINDS) {
			await store(kind, 1);
			expect((await allowedCalls(kind, env)).allowed, kind).toBe(1);
			await writeLimitOverride(env, { limit: kind, newValue: DEFAULTS[kind], oldValue: 1 }, null);
			expect((await effectiveLimits(env)).limits[kind], kind).toBe(DEFAULTS[kind]);
			expect((await allowedCalls(kind, env)).allowed, kind).toBe(5);
		}
		expect(await stored()).toEqual([]);
	});

	it("clamps a stored value to the ceiling at read time and ignores rows that are not whole numbers", async () => {
		for (const kind of LIMIT_KINDS) {
			await store(kind, 999_999);
			expect((await effectiveLimits(env)).limits[kind], kind).toBe(LIMIT_CEILINGS[kind]);
		}
		await store("send", 2.5);
		await store("share", "lots");
		await store("bogus", 1);
		const now = await effectiveLimits(env);
		expect(now.limits.send).toBe(25);
		expect(now.limits.share).toBe(10);
		expect(now.overrides).toEqual({ read: 1500, write: 300 });
		// The table itself refuses a negative value.
		await expect(store("send", -1)).rejects.toThrow();
	});

	it("refuses to store a value outside 0..ceiling, whatever the caller passes", async () => {
		for (const bad of [-1, 101, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			await expect(writeLimitOverride(env, { limit: "send", newValue: bad, oldValue: 25 }, bad)).rejects.toThrow();
		}
		expect(await stored()).toEqual([]);
		expect(await limitAudit()).toEqual([]);
	});

	it("caches the overrides for at most 30 seconds per isolate", async () => {
		expect(LIMIT_CACHE_MS).toBeLessThanOrEqual(30_000);
		await store("send", 3);
		expect((await effectiveLimits(env)).limits.send).toBe(3);
		// Another isolate lowers it: this one still holds its copy...
		await env.AUDIT_DB.prepare("UPDATE limit_overrides SET value = 1 WHERE name = 'send'").run();
		expect((await effectiveLimits(env)).limits.send).toBe(3);
		// ...until the copy is 30 seconds old.
		const later = Date.now() + LIMIT_CACHE_MS + 1;
		vi.spyOn(Date, "now").mockReturnValue(later);
		expect((await effectiveLimits(env)).limits.send).toBe(1);
	});
});

describe("fail safe: the overrides cannot be read", () => {
	const expire = () => vi.spyOn(Date, "now").mockReturnValue(Date.now() + LIMIT_CACHE_MS + 1);

	it("uses the defaults when nothing was ever cached", async () => {
		await store("send", 80);
		const result = await effectiveLimits(brokenDb());
		expect(result).toEqual({ defaults: DEFAULTS, fresh: false, limits: DEFAULTS, overrides: {} });
	});

	it("keeps a cached value that is LOWER than the default", async () => {
		await store("send", 1);
		await store("read", 0);
		await effectiveLimits(env);
		expire();
		const result = await effectiveLimits(brokenDb());
		expect(result.fresh).toBe(false);
		expect(result.limits).toEqual({ ...DEFAULTS, read: 0, send: 1 });
		const sends = await allowedCalls("send", brokenDb());
		expect(sends.allowed).toBe(1);
		expect(sends.message).toContain("at most 1 emails");
		expect((await allowedCalls("read", brokenDb())).allowed).toBe(0);
	});

	it("never fails open to a cached value that is HIGHER than the default", async () => {
		for (const kind of LIMIT_KINDS) await store(kind, LIMIT_CEILINGS[kind]);
		expect((await effectiveLimits(env)).limits).toEqual(LIMIT_CEILINGS);
		expire();
		expect((await effectiveLimits(brokenDb())).limits).toEqual(DEFAULTS);
		// Enforced, not just reported: with a default of 2 the third call is refused.
		const tight = brokenDb({ DAILY_SEND_CAP: "2", DAILY_SHARE_CAP: "2", READ_RATE_LIMIT_PER_HOUR: "2", WRITE_RATE_LIMIT_PER_HOUR: "2" } as Partial<Env>);
		for (const kind of LIMIT_KINDS) expect((await allowedCalls(kind, tight)).allowed, kind).toBe(2);
	});

	it("still fails closed when the counter itself cannot be reached", async () => {
		await store("send", 80);
		const noCounter = {
			...env,
			USAGE_COUNTER: {
				get: () => ({
					take: () => {
						throw new Error("do down");
					},
				}),
				idFromName: () => "x",
			},
		} as unknown as Env;
		vi.spyOn(console, "error").mockImplementation(() => {});
		for (const kind of LIMIT_KINDS) {
			await expect(ENFORCE[kind](noCounter, freshAlias()), kind).rejects.toThrow("could not check its usage limits");
		}
	});
});

describe("/settings limits editor", () => {
	const OWNER_CLAIMS = { sub: "owner-sub-1", email: "owner@example.com", email_verified: true };

	function mockGoogle() {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input as RequestInfo, init);
			if (request.url === "https://oauth2.googleapis.com/token") {
				return Response.json({ access_token: "ya29.fake-login-access-token", expires_in: 3600 });
			}
			if (request.url === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json(OWNER_CLAIMS);
			throw new Error(`Unexpected outbound fetch in test: ${new URL(request.url).origin}`);
		});
	}

	const cookiesFrom = (res: Response) =>
		res.headers
			.getSetCookie()
			.map((c) => c.split(";")[0])
			.filter((c) => !c.endsWith("="))
			.join("; ");

	async function signIn() {
		const start = await SELF.fetch(`${BASE}/settings`, { redirect: "manual" });
		const google = new URL(start.headers.get("Location")!);
		const callback = await SELF.fetch(`${BASE}/callback?code=fake-login-code&state=${google.searchParams.get("state")}`, {
			redirect: "manual",
			headers: { Cookie: cookiesFrom(start) },
		});
		const cookie = cookiesFrom(callback);
		const html = await (await SELF.fetch(`${BASE}/settings`, { headers: { Cookie: cookie } })).text();
		return { cookie, csrf: html.match(/name="csrf_token" value="([^"]+)"/)![1] };
	}

	const get = (path: string, cookie: string) =>
		SELF.fetch(`${BASE}${path}`, { redirect: "manual", headers: { Cookie: cookie } });

	const post = (path: string, cookie: string, fields: Record<string, string>) =>
		SELF.fetch(`${BASE}${path}`, {
			method: "POST",
			redirect: "manual",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
			body: new URLSearchParams(fields).toString(),
		});

	it("refuses changes without an owner session or a valid CSRF token, and writes nothing", async () => {
		mockGoogle();
		await store("share", 4);
		const owner = await signIn();
		for (const path of ["/settings/limits", "/settings/limits/reset"]) {
			const fields = { limit: "share", value: "0", confirm: "yes", from: "4" };
			expect((await post(path, "", { ...fields, csrf_token: owner.csrf })).status, path).toBe(403);
			expect((await post(path, owner.cookie, { ...fields, csrf_token: "forged" })).status, path).toBe(403);
			expect((await post(path, owner.cookie, fields)).status, path).toBe(403);
			// GET on the action URLs does nothing.
			expect((await get(path, owner.cookie)).status, path).toBe(404);
			expect((await get(`${path}?limit=share&value=0&csrf_token=${owner.csrf}`, owner.cookie)).status, path).toBe(404);
		}
		expect(await stored()).toEqual([{ name: "share", value: 4 }]);
		expect(await limitAudit()).toEqual([]);
	});

	it("rejects values outside 0..ceiling, non-integers and unknown limits server-side", async () => {
		mockGoogle();
		const owner = await signIn();
		for (const kind of LIMIT_KINDS) {
			for (const value of [String(LIMIT_CEILINGS[kind] + 1), "-1", "1.5", "1e1", "abc", "", "99999999"]) {
				// Even a "confirmed" request cannot go past the ceiling.
				const res = await post("/settings/limits", owner.cookie, { confirm: "yes", csrf_token: owner.csrf, from: String(DEFAULTS[kind]), limit: kind, value });
				expect(res.status, `${kind}=${value}`).toBe(400);
				expect(await res.text()).toContain(`whole number from 0 to ${LIMIT_CEILINGS[kind]}`);
			}
		}
		expect((await post("/settings/limits", owner.cookie, { csrf_token: owner.csrf, limit: "send" })).status).toBe(400);
		for (const limit of ["bogus", "", "SEND", "send "]) {
			expect((await post("/settings/limits", owner.cookie, { csrf_token: owner.csrf, limit, value: "5" })).status, limit).toBe(400);
			expect((await post("/settings/limits/reset", owner.cookie, { csrf_token: owner.csrf, limit })).status, limit).toBe(400);
		}
		expect(await stored()).toEqual([]);
		expect(await limitAudit()).toEqual([]);
	});

	it("lowers a limit at once and audits it with only limit, oldValue and newValue", async () => {
		mockGoogle();
		const owner = await signIn();
		const res = await post("/settings/limits", owner.cookie, { csrf_token: owner.csrf, limit: "send", value: "10" });
		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe("/settings?msg=limit-set#limits");
		expect(await stored()).toEqual([{ name: "send", value: 10 }]);
		expect(await limitAudit()).toEqual([
			{ alias: "", client_id: "owner", meta: { limit: "send", newValue: 10, oldValue: 25 }, outcome: "ok", tool: "set_limit" },
		]);
		// Raising it again, but not above the default, also needs no confirm.
		expect((await post("/settings/limits", owner.cookie, { csrf_token: owner.csrf, limit: "send", value: "25" })).status).toBe(303);
		// 0 is allowed and blocks the action.
		expect((await post("/settings/limits", owner.cookie, { csrf_token: owner.csrf, limit: "send", value: "0" })).status).toBe(303);
		expect((await allowedCalls("send", env)).allowed).toBe(0);
		expect((await limitAudit()).map((row) => row.meta)).toEqual([
			{ limit: "send", newValue: 10, oldValue: 25 },
			{ limit: "send", newValue: 25, oldValue: 10 },
			{ limit: "send", newValue: 0, oldValue: 25 },
		]);
		// The same value again changes nothing and writes no row.
		const same = await post("/settings/limits", owner.cookie, { csrf_token: owner.csrf, limit: "send", value: "0" });
		expect(same.headers.get("Location")).toBe("/settings?msg=limit-same#limits");
		expect(await limitAudit()).toHaveLength(3);
	});

	it("asks for a confirm step that names the old and new value before raising a limit above its default", async () => {
		mockGoogle();
		const owner = await signIn();
		const ask = await post("/settings/limits", owner.cookie, { csrf_token: owner.csrf, limit: "send", value: "40" });
		expect(ask.status).toBe(200);
		const page = await ask.text();
		expect(page).toContain("<h2>Raise the daily send cap?</h2>");
		expect(page).toContain("from <strong>25</strong> to <strong>40</strong> emails per account per day");
		expect(page).toContain('<button class="btn-primary" type="submit" name="confirm" value="yes">Yes, raise from 25 to 40</button>');
		expect(page).toContain('<input type="hidden" name="from" value="25">');
		expect(await stored()).toEqual([]);
		expect(await limitAudit()).toEqual([]);

		// A confirmation that was shown a different old value is asked again.
		const stale = await post("/settings/limits", owner.cookie, { confirm: "yes", csrf_token: owner.csrf, from: "10", limit: "send", value: "40" });
		expect(stale.status).toBe(200);
		expect(await stale.text()).toContain("Yes, raise from 25 to 40");
		expect(await stored()).toEqual([]);

		const done = await post("/settings/limits", owner.cookie, { confirm: "yes", csrf_token: owner.csrf, from: "25", limit: "send", value: "40" });
		expect(done.status).toBe(303);
		expect(await stored()).toEqual([{ name: "send", value: 40 }]);
		expect(await limitAudit()).toEqual([
			{ alias: "", client_id: "owner", meta: { limit: "send", newValue: 40, oldValue: 25 }, outcome: "ok", tool: "set_limit" },
		]);
		// Raising further still asks; lowering towards the default does not.
		expect((await post("/settings/limits", owner.cookie, { csrf_token: owner.csrf, limit: "send", value: "100" })).status).toBe(200);
		expect((await post("/settings/limits", owner.cookie, { csrf_token: owner.csrf, limit: "send", value: "30" })).status).toBe(303);
		expect(await stored()).toEqual([{ name: "send", value: 30 }]);
	});

	it("resets a limit to its default, deleting the override and auditing it", async () => {
		mockGoogle();
		await store("write", 200);
		const owner = await signIn();
		const res = await post("/settings/limits/reset", owner.cookie, { csrf_token: owner.csrf, limit: "write" });
		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe("/settings?msg=limit-reset#limits");
		expect(await stored()).toEqual([]);
		expect((await effectiveLimits(env)).limits.write).toBe(60);
		expect(await limitAudit()).toEqual([
			{ alias: "", client_id: "owner", meta: { limit: "write", newValue: 60, oldValue: 200 }, outcome: "ok", tool: "reset_limit" },
		]);
		// Nothing to reset: no change, no row.
		const again = await post("/settings/limits/reset", owner.cookie, { csrf_token: owner.csrf, limit: "write" });
		expect(again.headers.get("Location")).toBe("/settings?msg=limit-same#limits");
		expect(await limitAudit()).toHaveLength(1);
	});

	it("shows each limit's value in force, default, ceiling and usage, and uses it everywhere", async () => {
		mockGoogle();
		await saveAccount(env, {
			alias: "limits-acct",
			email: "limits@example.com",
			refreshToken: "1//fake-google-refresh-token",
			scopes: [...LINK_SCOPES],
			sub: "limits-sub",
		});
		const counter = env.USAGE_COUNTER.get(env.USAGE_COUNTER.idFromName("limits-acct"));
		for (let i = 0; i < 3; i++) await counter.take("send", 25);
		await store("send", 12);
		const owner = await signIn();
		const html = await (await get("/settings?msg=limit-set", owner.cookie)).text();

		expect(html).toContain("Limit saved.");
		expect(html).toContain('<section class="panel" id="limits">\n<h2>Limits</h2>');
		const card = (kind: string) => html.split(`id="limit-${kind}"`)[1].split('id="limit-')[0];
		expect(card("send")).toContain("<strong>Daily send cap</strong>");
		expect(card("send")).toContain("12 emails per account per day (send_message, reply and forward)");
		expect(card("send")).toContain('<span class="badge badge-ok">Set here</span>');
		expect(card("send")).toContain('Default 25 <span class="mono small">DAILY_SEND_CAP</span> · Ceiling 100');
		expect(card("send")).toContain("<span>Most sent by one account today (UTC)</span><span>3 of 12</span>");
		expect(card("send")).toContain('<input type="number" name="value" value="12" min="0" max="100" step="1" required inputmode="numeric" aria-label="Daily send cap, 0 to 100">');
		expect(card("send")).toContain('action="/settings/limits/reset"');
		expect(card("share")).toContain("10 share actions per account per day (share_file, copy_sheet_to)");
		expect(card("share")).toContain('Default 10 <span class="mono small">DAILY_SHARE_CAP</span> · Ceiling 50');
		expect(card("share")).toContain('<span class="badge">Default</span>');
		expect(card("share")).not.toContain("/settings/limits/reset");
		expect(card("write")).toContain("60 write actions per account per hour");
		expect(card("write")).toContain('Default 60 <span class="mono small">WRITE_RATE_LIMIT_PER_HOUR</span> · Ceiling 300');
		expect(card("read")).toContain("300 read actions per account per hour");
		expect(card("read")).toContain('Default 300 <span class="mono small">READ_RATE_LIMIT_PER_HOUR</span> · Ceiling 1500');
		// Every form on the editor carries the session's CSRF token.
		const forms = html.match(/<form [^>]*action="\/settings\/limits[^"]*">[\s\S]*?<\/form>/g)!;
		expect(forms).toHaveLength(5);
		for (const form of forms) expect(form).toContain(`<input type="hidden" name="csrf_token" value="${owner.csrf}">`);
		// The account's own usage card, the CSV export and the cards' status tool use the same number.
		expect(html).toContain("<span>Emails sent today (UTC)</span><span>3 of 12</span>");
		const csv = await (await get("/export.csv?table=usage", owner.cookie)).text();
		expect(csv).toContain("limits-acct,limits@example.com,connected,3,12,");
		const status = await runReadTool(env, "get_card_status", { account: "limits-acct" }, CLIENT);
		expect(status.content[0].text).toMatch(/"sendsPerDay":\s*12/);
		expect(status.content[0].text).toMatch(/"sharesPerDay":\s*10/);
		expect(status.content[0].text).toMatch(/"writesPerHour":\s*60/);
		expect(status.content[0].text).toMatch(/"readsPerHour":\s*300/);
		// The change shows up on the Activity page with the limit and both values, nothing else.
		await post("/settings/limits", owner.cookie, { csrf_token: owner.csrf, limit: "send", value: "0" });
		const after = await (await get("/settings", owner.cookie)).text();
		expect(await (await get("/activity", owner.cookie)).text()).toContain("Limit: daily send cap, 12 to 0");
		expect(after.split('id="limit-send"')[1]).toContain('<span class="badge badge-alert">Blocked</span>');
		await deleteAccount(env, "limits-acct");
	});

	it("changes nothing when the limits cannot be read", async () => {
		mockGoogle();
		const owner = await signIn();
		const { OwnerPages } = await import("../src/owner-pages");
		vi.spyOn(console, "error").mockImplementation(() => {});
		const broken = { ...env, AUDIT_DB: { prepare: () => { throw new Error("d1 down"); } } } as unknown as Env;
		for (const path of ["/settings/limits", "/settings/limits/reset"]) {
			const res = await OwnerPages.fetch(
				new Request(`${BASE}${path}`, {
					body: new URLSearchParams({ csrf_token: owner.csrf, limit: "send", value: "5" }).toString(),
					headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: owner.cookie },
					method: "POST",
				}),
				broken as any,
			);
			expect(res.status, path).toBe(503);
			expect(await res.text()).toContain("Nothing was changed");
		}
		expect(await stored()).toEqual([]);
	});
});
