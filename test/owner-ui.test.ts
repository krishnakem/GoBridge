import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aliasesNeedingRelink, deleteAccount, markNeedsRelink, saveAccount } from "../src/accounts";
import { unseal } from "../src/crypto";
import { LINK_SCOPES, TOOL_SCOPES } from "../src/google";
import { clearAccessTokenCache } from "../src/google-api";
import { OwnerPages } from "../src/owner-pages";
import { runReadTool } from "../src/tools";
import { APP_CSS, ICON_LINKS_HTML, iconHref, MENU_JS } from "../src/static-assets";

const BASE = "https://gobridge.test";
const OWNER_CLAIMS = { sub: "owner-sub-1", email: "owner@example.com", email_verified: true };
const OWNER_PICTURE = "https://lh3.googleusercontent.com/a/owner-picture=s96-c";
const OWNER_PAGES = ["/link", "/clients", "/activity", "/settings"];
const pictureImg = (size: number) =>
	`<img class="avatar-img" src="${OWNER_PICTURE}" alt="" width="${size}" height="${size}" referrerpolicy="no-referrer">`;
const PICTURE_IMG = pictureImg(32);

/** Fake Google for owner sign-in. `refreshStatus` makes refresh-token exchanges fail. */
function mockGoogle(refreshStatus?: number, claims: Record<string, unknown> = OWNER_CLAIMS) {
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input as RequestInfo, init);
		if (request.url === "https://oauth2.googleapis.com/token") {
			const form = await request.formData();
			if (form.get("grant_type") === "refresh_token" && refreshStatus) {
				return new Response('{"error":"invalid_grant"}', { status: refreshStatus });
			}
			return Response.json({ access_token: "ya29.fake-login-access-token", expires_in: 3600 });
		}
		if (request.url === "https://openidconnect.googleapis.com/v1/userinfo") {
			return Response.json(claims);
		}
		throw new Error(`Unexpected outbound fetch in test: ${new URL(request.url).origin}`);
	});
}

const cookiesFrom = (res: Response) =>
	res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.filter((c) => !c.endsWith("="))
		.join("; ");

async function signIn(page = "/link") {
	const start = await SELF.fetch(`${BASE}${page}`, { redirect: "manual" });
	const google = new URL(start.headers.get("Location")!);
	const callback = await SELF.fetch(
		`${BASE}/callback?code=fake-login-code&state=${google.searchParams.get("state")}`,
		{ redirect: "manual", headers: { Cookie: cookiesFrom(start) } },
	);
	expect(callback.headers.get("Location")).toBe(page);
	const cookie = cookiesFrom(callback);
	const html = await (await SELF.fetch(`${BASE}${page}`, { headers: { Cookie: cookie } })).text();
	return { cookie, csrf: html.match(/name="csrf_token" value="([^"]+)"/)![1] };
}

const get = (path: string, cookie?: string) =>
	SELF.fetch(`${BASE}${path}`, { redirect: "manual", headers: cookie ? { Cookie: cookie } : {} });

/** Renders an owner page with a modified environment (same KV, same session). */
const getWithEnv = (path: string, cookie: string, overrides: Partial<Env>) =>
	OwnerPages.fetch(new Request(`${BASE}${path}`, { headers: { Cookie: cookie } }), {
		...env,
		...overrides,
	} as any);

afterEach(() => {
	vi.restoreAllMocks();
	clearAccessTokenCache();
});

describe("owner page layout and account menu", () => {
	it("renders the account menu with a CSRF-protected POST sign-out form on every owner page", async () => {
		mockGoogle();
		const owner = await signIn();
		for (const page of OWNER_PAGES) {
			const res = await get(page, owner.cookie);
			expect(res.status, page).toBe(200);
			const html = await res.text();

			// One menu for the desktop sidebar and one for the phone top bar.
			expect(html.match(/<details class="account-menu" data-account-menu>/g)).toHaveLength(2);
			expect(html.match(/role="menu" aria-label="Account"/g)).toHaveLength(2);
			const forms = html.match(/<form method="POST" action="\/logout">[\s\S]*?<\/form>/g)!;
			expect(forms).toHaveLength(2);
			for (const form of forms) {
				expect(form).toContain(`<input type="hidden" name="csrf_token" value="${owner.csrf}">`);
				expect(form).toMatch(/<button class="menu-item" role="menuitem" type="submit">Sign Out<\/button>/);
			}
			// The menu holds the email header and Sign Out only; pages live in the nav.
			expect(html).not.toContain('class="menu-item" role="menuitem" href=');
			expect(html.match(/role="menuitem"/g)).toHaveLength(2);
			expect(html).toContain('<div class="menu-header">owner@example.com</div>');
			expect(html).toContain('role="separator"');
			// Without a name, the sidebar trigger shows the email.
			expect(html).toContain('<span class="account-label">owner@example.com</span>');
			for (const item of OWNER_PAGES) {
				// Navigation links (sidebar + tab bar) start with their icon.
				expect(html.match(new RegExp(`<a href="${item}"(?: aria-current="page")?><svg`, "g")), item).toHaveLength(2);
				expect(html).not.toContain('<a href="/audit"');
			}
			expect(html).toContain('aria-haspopup="menu" aria-label="Account"');
			// Initial of the owner email, no profile photo. The only images are
			// the two brand logos (sidebar + top bar), from this origin.
			expect(html).toContain('<span class="avatar avatar-22" aria-hidden="true">O</span>');
			expect(html).not.toContain('<img class="avatar-img"');
			expect(html.match(/<img /g)).toHaveLength(2);
			expect(html.match(/<img class="brand-logo" src="\/favicon\.png\?v=[0-9a-f]{8}" alt="" width="22" height="22">/g)).toHaveLength(2);
			expect(html).not.toContain("googleusercontent");

			// Sidebar + bottom tabs, with the current page marked.
			expect(html.match(/aria-current="page"/g), page).toHaveLength(2);
			expect(html).toContain(`<a href="${page}" aria-current="page">`);
		}
	});

	it("keeps a strict CSP: nothing inline, styles and script from this origin only", async () => {
		mockGoogle();
		const owner = await signIn();
		for (const page of [...OWNER_PAGES, "/signed-out"]) {
			const res = await get(page, page === "/signed-out" ? undefined : owner.cookie);
			const csp = res.headers.get("Content-Security-Policy")!;
			expect(csp, page).not.toContain("unsafe-inline");
			expect(csp).not.toContain("unsafe-eval");
			expect(csp).toContain("default-src 'none'");
			expect(csp).toContain("script-src 'self'");
			expect(csp).toContain("style-src 'self'");
			expect(csp).toContain("frame-ancestors 'none'");
			expect(csp).toContain("base-uri 'none'");
			expect(csp).toContain("form-action 'self' https://accounts.google.com");
			// Images: the logo from this origin on every page; owner pages may also
			// load profile pictures from Google's picture host, nothing else.
			if (page === "/signed-out") expect(csp).toContain("img-src 'self';");
			else expect(csp).toContain("img-src 'self' https://lh3.googleusercontent.com;");
			expect(csp.match(/img-src/g)).toHaveLength(1);
			expect(csp).not.toMatch(/img-src[^;]*\*/);
			expect(res.headers.get("X-Frame-Options")).toBe("DENY");
			expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");

			const html = await res.text();
			expect(html).toMatch(/<link rel="stylesheet" href="\/static\/app\.css\?v=[0-9a-f]{8}">/);
			// The favicon links, same on every page, all pointing at this origin.
			expect(html).toContain(ICON_LINKS_HTML);
			expect(html).toContain(`<link rel="icon" href="${iconHref("/favicon.png")}" sizes="64x64" type="image/png">`);
			expect(html).toContain(`<img class="brand-logo" src="${iconHref("/favicon.png")}" alt="" width="22" height="22">GoBridge`);
			expect(html).toMatch(/<script src="\/static\/menu\.js\?v=[0-9a-f]{8}" defer><\/script>/);
			// No inline scripts, inline styles, or inline event handlers.
			expect(html.match(/<script/g)).toHaveLength(1);
			expect(html).not.toMatch(/<style/i);
			expect(html).not.toMatch(/\sstyle=/i);
			expect(html).not.toMatch(/\son[a-z]+=/i);
			expect(html).not.toMatch(/https?:\/\/(?!gobridge\.test)/);
		}
	});
});

describe("owner profile picture", () => {
	it("asks Google for openid, email and profile for the owner pages only", async () => {
		for (const page of OWNER_PAGES) {
			const res = await get(page);
			const google = new URL(res.headers.get("Location")!);
			expect(google.searchParams.get("scope"), page).toBe("openid email profile");
			expect(google.searchParams.get("access_type")).toBeNull();
		}
	});

	it("shows the picture in both account menus, with the initial as the fallback and the dot on top", async () => {
		mockGoogle(undefined, { ...OWNER_CLAIMS, name: "Owner Name", picture: OWNER_PICTURE });
		const owner = await signIn();
		for (const page of OWNER_PAGES) {
			const html = await (await get(page, owner.cookie)).text();
			// Two profile pictures (sidebar + top bar); the other two images are the brand logo.
			expect(html.match(/<img class="avatar-img"/g), page).toHaveLength(2);
			expect(html.match(/<img /g), page).toHaveLength(4);
			expect(html).toContain(
				`<span class="avatar avatar-22" aria-hidden="true">${pictureImg(22)}O</span>`,
			);
			expect(html).toContain(
				`<span class="avatar avatar-32" aria-hidden="true">${PICTURE_IMG}O</span>`,
			);
			// Only the picture is external, nothing else from the profile is rendered.
			expect(html.match(/https?:\/\/(?!gobridge\.test)[^"'\s<]+/g)).toEqual([OWNER_PICTURE, OWNER_PICTURE]);
			// The name appears on the sidebar trigger only; the menu header keeps the email.
			expect(html.match(/Owner Name/g)).toHaveLength(1);
			expect(html).toContain('<span class="account-label">Owner Name</span>');
			expect(html).toContain('<div class="menu-header">owner@example.com</div>');
			expect(html).not.toMatch(/\son[a-z]+=/i);
			expect(html).not.toMatch(/\sstyle=/i);
		}
		// The attention dot still renders, after the image, inside the same wrapper.
		const html = await (await getWithEnv("/settings", owner.cookie, { WRITES_ENABLED: "false" })).text();
		for (const size of [22, 32]) {
			expect(html, `avatar-${size}`).toContain(`${pictureImg(size)}O</span><span class="dot"></span>`);
		}

		// The server-side record holds the picture; the cookie does not.
		const sealed = owner.cookie.split("__Host-GOBRIDGE_SESSION=")[1].split(";")[0];
		const session = (await unseal<Record<string, unknown>>(sealed, env.COOKIE_ENCRYPTION_KEY, "owner-session"))!;
		expect(session.picture).toBeUndefined();
		expect(session.name).toBeUndefined();
		const record = await env.OAUTH_KV.get(`owner:session:${session.sid}`);
		expect(JSON.parse(record!)).toEqual({ name: "Owner Name", picture: OWNER_PICTURE });

		// Sessions from before pictures existed still work and show the initial.
		await env.OAUTH_KV.put(`owner:session:${session.sid}`, "1");
		const old = await (await get("/link", owner.cookie)).text();
		expect(old).toContain('<span class="avatar avatar-22" aria-hidden="true">O</span>');
		expect(old).not.toContain('<img class="avatar-img"');
		expect(old).not.toContain("Owner Name");
		expect(old).toContain('<span class="account-label">owner@example.com</span>');
	});

	it("keeps the name to plain, bounded text and never logs it", async () => {
		const spies = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level));
		mockGoogle(undefined, {
			...OWNER_CLAIMS,
			name: `  <b>Owner</b>\n  Name ${"x".repeat(200)}`,
			given_name: "GivenOnly",
			locale: "en",
		});
		const owner = await signIn();
		const html = await (await get("/link", owner.cookie)).text();
		expect(html).toContain('<span class="account-label">&lt;b&gt;Owner&lt;/b&gt; Name ');
		expect(html).not.toContain("<b>Owner</b>");
		expect(html).not.toContain("GivenOnly");
		expect(html.match(/account-label">[^<]*/)![0].length).toBeLessThan(140);
		const logs = spies.flatMap((s) => s.mock.calls).flat().join("\n");
		expect(logs).not.toContain("Owner");
		expect(logs).not.toContain("googleusercontent");
	});

	it("ignores a picture that is not an https URL on Google's picture host", async () => {
		for (const picture of [
			"https://evil.example/owner.png",
			"http://lh3.googleusercontent.com/a/plain",
			"https://lh3.googleusercontent.com.evil.example/a/x",
			"https://lh3.googleusercontent.com/a/x?q=1",
			"javascript:alert(1)",
			"x".repeat(600),
			42,
		]) {
			vi.restoreAllMocks();
			mockGoogle(undefined, { ...OWNER_CLAIMS, picture });
			const owner = await signIn();
			const html = await (await get("/link", owner.cookie)).text();
			expect(html, String(picture)).not.toContain('<img class="avatar-img"');
			expect(html.match(/<img /g), String(picture)).toHaveLength(2); // the brand logos only
			expect(html).not.toContain("evil.example");
			expect(html).toContain('<span class="avatar avatar-22" aria-hidden="true">O</span>');
		}
	});

	it("hides a broken picture from the script, never from an inline handler", () => {
		expect(MENU_JS).toContain('img.avatar-img');
		expect(MENU_JS).toContain('addEventListener("error"');
		expect(APP_CSS).toContain(".avatar-img.failed{display:none}");
	});
});

describe("static assets", () => {
	it("serves only the expected files, with the right content types", async () => {
		const css = await get("/static/app.css");
		expect(css.status).toBe(200);
		expect(css.headers.get("Content-Type")).toBe("text/css; charset=utf-8");
		expect(css.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(css.headers.getSetCookie()).toHaveLength(0);
		expect(await css.text()).toBe(APP_CSS);

		const js = await get("/static/menu.js");
		expect(js.status).toBe(200);
		expect(js.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
		expect(js.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(js.headers.getSetCookie()).toHaveLength(0);
		expect(await js.text()).toBe(MENU_JS);

		for (const path of [
			"/static",
			"/static/",
			"/static/app.css/",
			"/static/app.css.map",
			"/static/menu.js.map",
			"/static/index.html",
			"/static/package.json",
			"/static/wrangler.jsonc",
			"/static/..%2fwrangler.jsonc",
			"/static/src/index.ts",
			// Logo files that exist in assets/logo/ but are not served (see icons.test.ts for the ones that are).
			"/static/logo-32.png",
			"/static/logo-64.png",
			"/static/logo-1024.png",
			"/static/favicon.ico",
			"/static/apple-touch-icon.png",
			"/static/logo.png",
			"/static/logo-256.PNG",
			"/static/logo.svg/",
			"/logo.svg",
			"/static/favicon.svg",
			"/static/favicon-64.png",
			"/favicon-64.png",
			"/icon-192.png",
			"/static/icon-192.PNG",
			"/manifest.json",
			"/static/site.webmanifest",
		]) {
			const res = await get(path);
			expect(res.status, path).toBe(404);
			await res.body?.cancel();
		}
		// Dot segments are resolved before routing, so this is just /link: owner sign-in, no file.
		const traversal = await get("/static/%2e%2e/link");
		expect(traversal.status).toBe(302);
		expect(new URL(traversal.headers.get("Location")!).hostname).toBe("accounts.google.com");
		const post = await SELF.fetch(`${BASE}/static/app.css`, { method: "POST" });
		expect(post.status).toBe(404);
	});

	it("contains no secrets, owner data, or external URLs", () => {
		for (const text of [APP_CSS, MENU_JS]) {
			for (const secret of [
				env.ALLOWED_EMAIL,
				env.GOOGLE_CLIENT_ID,
				env.GOOGLE_CLIENT_SECRET,
				env.COOKIE_ENCRYPTION_KEY,
				env.TOKEN_ENCRYPTION_KEY,
				"ya29.",
				"1//",
				"Bearer ",
				"csrf",
			]) {
				expect(text).not.toContain(secret);
			}
			expect(text).not.toMatch(/https?:\/\//);
			expect(text).not.toMatch(/@import|url\(/);
		}
		// The script touches only the menu: no network, storage, or cookies.
		expect(MENU_JS).not.toMatch(/fetch|XMLHttpRequest|cookie|localStorage|sessionStorage|eval|innerHTML/);
		// Reduced motion is respected.
		expect(APP_CSS).toContain("prefers-reduced-motion:reduce");
	});
});

describe("theme", () => {
	const choose = (cookie: string | undefined, fields: Record<string, string>) =>
		SELF.fetch(`${BASE}/theme`, {
			body: new URLSearchParams(fields),
			headers: { Origin: BASE, ...(cookie ? { Cookie: cookie } : {}) },
			method: "POST",
			redirect: "manual",
		});

	it("remembers the choice in its own cookie and draws every owner page in it", async () => {
		mockGoogle();
		const owner = await signIn();
		for (const theme of ["dark", "light"]) {
			const res = await choose(owner.cookie, { csrf_token: owner.csrf, page: "/clients", theme });
			expect(res.status).toBe(303);
			expect(res.headers.get("Location")).toBe("/clients");
			const [set] = res.headers.getSetCookie();
			expect(set).toMatch(new RegExp(`^__Host-GOBRIDGE_THEME=${theme}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=\\d+$`));
			const cookie = `${owner.cookie}; ${set.split(";")[0]}`;
			for (const page of OWNER_PAGES) {
				expect(await (await get(page, cookie)).text(), page).toContain(`<html lang="en" data-theme="${theme}">`);
			}
		}
		// No choice yet: no data-theme, so the stylesheet follows the device.
		const fresh = await (await get("/settings", owner.cookie)).text();
		expect(fresh).toContain('<html lang="en">');
		expect(fresh).toContain('action="/theme"');
		expect(fresh).not.toContain("Appearance");
	});

	it("answers the script with an empty 204, and never redirects off the owner pages", async () => {
		mockGoogle();
		const owner = await signIn();
		const stay = await choose(owner.cookie, { csrf_token: owner.csrf, stay: "yes", theme: "dark" });
		expect(stay.status).toBe(204);
		expect(stay.headers.getSetCookie()[0]).toContain("__Host-GOBRIDGE_THEME=dark;");
		for (const page of ["https://evil.example", "//evil.example", "/authorize"]) {
			const res = await choose(owner.cookie, { csrf_token: owner.csrf, page, theme: "dark" });
			expect(res.headers.get("Location")).toBe("/link");
		}
	});

	it("needs the owner session, a CSRF token and a known theme", async () => {
		mockGoogle();
		const owner = await signIn();
		for (const res of [
			await choose(undefined, { csrf_token: owner.csrf, theme: "dark" }),
			await choose(owner.cookie, { theme: "dark" }),
			await choose(owner.cookie, { csrf_token: owner.csrf, theme: "sepia" }),
		]) {
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(res.headers.getSetCookie().join()).not.toContain("THEME");
		}
		expect((await get("/theme", owner.cookie)).status).toBe(404);
	});

	it("never writes an edited cookie into the page, and public pages ignore it", async () => {
		mockGoogle();
		const owner = await signIn();
		const html = await (await get("/settings", `${owner.cookie}; __Host-GOBRIDGE_THEME="><script>x`)).text();
		expect(html).not.toContain("<script>x");
		for (const page of ["/", "/signed-out"]) {
			expect(await (await get(page, "__Host-GOBRIDGE_THEME=dark")).text()).toContain('<html lang="en">');
		}
	});

	it("gives both themes the same set of colours", () => {
		const names = (block: string) => [...block.matchAll(/(--[a-z0-9-]+):/g)].map((m) => m[1]).sort();
		const light = names(APP_CSS.match(/^:root\{([^}]*)\}/)![1]);
		const dark = names(APP_CSS.match(/:root\[data-theme=dark\]\{([^}]*)\}/)![1]);
		expect(dark).toEqual(light);
		for (const [, used] of APP_CSS.matchAll(/var\((--[a-z0-9-]+)\)/g)) expect(light, used).toContain(used);
	});
});

describe("/settings", () => {
	it("requires an owner session", async () => {
		const res = await get("/settings");
		expect(res.status).toBe(302);
		expect(new URL(res.headers.get("Location")!).hostname).toBe("accounts.google.com");
		expect(await res.text()).toBe("");
		const forged = await get("/settings", "__Host-GOBRIDGE_SESSION=forged.value");
		expect(forged.status).toBe(302);
		// Read-only: there is nothing to POST to.
		const post = await SELF.fetch(`${BASE}/settings`, { method: "POST", redirect: "manual" });
		expect(post.status).toBe(404);
	});

	it("shows read-only status; only the allowed AI clients list and the four limits are editable", async () => {
		mockGoogle();
		await saveAccount(env, {
			alias: "settings-acct",
			email: "settings@example.com",
			refreshToken: "1//fake-google-refresh-token",
			scopes: [...LINK_SCOPES],
			sub: "settings-sub",
		});
		const counter = env.USAGE_COUNTER.get(env.USAGE_COUNTER.idFromName("settings-acct"));
		for (let i = 0; i < 3; i++) await counter.take("send", 25);
		const owner = await signIn("/settings");
		const html = await (await get("/settings", owner.cookie)).text();

		expect(html).toContain("<h1>Settings</h1>");
		expect(html).toContain("25 emails per account per day");
		expect(html).toContain("60 write actions per account per hour");
		expect(html).toContain("2 hours, then you sign in again");
		expect(html).toContain('<span class="badge badge-ok">On</span>');
		expect(html).toContain("settings-acct");
		// Usage is one card per account, each count a meter filled in tenths.
		expect(html).toContain('<span>Emails sent today (UTC)</span><span>3 of 25</span></span><span class="meter-track"><span class="meter-fill meter-1"></span>');
		// Usage is cards, not a table; the activity log is on its own page.
		expect(html).not.toContain("<table");
		expect(html).not.toContain('id="activity"');
		expect(html).toContain("https://gobridge.test");
		// Sign-out (twice: sidebar and top bar), the one "allow a redirect URL" form,
		// and one form per limit (owner-approved 2026-11-28; no Reset form while
		// every limit is at its default).
		// Plus the sun / moon button, which is on every owner page.
		expect(html.match(/<form /g)).toHaveLength(8);
		expect(html.match(/<form [^>]*method="post"/gi)).toHaveLength(8);
		expect(html.match(/<form [^>]*action="\/settings\/limits"/g)).toHaveLength(4);
		expect(html.match(/<input(?![^>]*type="hidden")[^>]*>/g)).toEqual([
			'<input id="redirect_uri" type="url" name="redirect_uri" required maxlength="512" autocomplete="off">',
			'<input type="number" name="value" value="25" min="0" max="100" step="1" required inputmode="numeric" aria-label="Daily send cap, 0 to 100">',
			'<input type="number" name="value" value="10" min="0" max="50" step="1" required inputmode="numeric" aria-label="Daily share cap, 0 to 50">',
			'<input type="number" name="value" value="60" min="0" max="300" step="1" required inputmode="numeric" aria-label="Write rate limit, 0 to 300">',
			'<input type="number" name="value" value="300" min="0" max="1500" step="1" required inputmode="numeric" aria-label="Read rate limit, 0 to 1500">',
		]);
		expect(html).toContain("<h2>Allowed AI clients</h2>");
		expect(html).toContain("The list is empty, so no AI client can connect.");
		for (const secret of [env.GOOGLE_CLIENT_SECRET, env.COOKIE_ENCRYPTION_KEY, env.TOKEN_ENCRYPTION_KEY, "1//"]) {
			expect(html).not.toContain(secret);
		}
		await deleteAccount(env, "settings-acct");
	});
});

describe("/activity read filter (was /audit)", () => {
	it("hides reads by default and shows them, without content, when asked", async () => {
		mockGoogle();
		await runReadTool(env, "list_accounts", {}, { clientId: "client-filter-1", clientName: "Filter Client" });
		const owner = await signIn("/activity");

		// /audit is an owner-only redirect to the Activity page; it serves no content itself.
		const anonymous = await get("/audit");
		expect(new URL(anonymous.headers.get("Location")!).hostname).toBe("accounts.google.com");
		const moved = await get("/audit", owner.cookie);
		expect(moved.status).toBe(302);
		expect(moved.headers.get("Location")).toBe("/activity");
		expect(await moved.text()).toBe("");
		expect((await get("/audit?reads=show", owner.cookie)).headers.get("Location")).toBe(
			"/activity?reads=show",
		);

		const hidden = await (await get("/activity", owner.cookie)).text();
		expect(hidden).toContain('<main class="content content-fill">\n<h1>Activity</h1>');
		// The filter is a GET form: the only POST forms are the two sign-outs.
		expect(hidden).toContain('<form class="filters" method="get" action="/activity">');
		expect(hidden.match(/<form [^>]*method="post"/gi)).toHaveLength(3);
		expect(hidden).toContain('<input type="checkbox" name="reads" value="show"> Show reads too');
		expect(hidden).not.toContain("Filter Client");

		const shown = await (await get("/activity?reads=show", owner.cookie)).text();
		expect(shown).toContain('<input type="checkbox" name="reads" value="show" checked> Show reads too');
		expect(shown).toContain("Filter Client");
		expect(shown).toContain('<strong>list_accounts</strong> <span class="badge">read</span>');
		expect(shown).toMatch(/Items returned: \d+/);
	});
});

describe("attention dot", () => {
	it("is hidden when everything is fine and shown when writes are off", async () => {
		mockGoogle();
		const owner = await signIn();
		const fine = await (await get("/clients", owner.cookie)).text();
		expect(fine).not.toContain('class="dot"');
		expect(fine).not.toContain("needs attention");
		expect(fine).not.toContain("nav-flag");

		for (const value of ["false", "", "TRUE"]) {
			const res = await getWithEnv("/settings", owner.cookie, { WRITES_ENABLED: value });
			expect(res.status).toBe(200);
			const html = await res.text();
			expect(html.match(/<span class="dot"><\/span>/g), `"${value}"`).toHaveLength(2);
			expect(html.match(/aria-label="Account \(needs attention\)"/g)).toHaveLength(2);
			expect(html).not.toContain('aria-haspopup="menu" aria-label="Account"');
			// The flag sits on the sidebar's Settings link only (the tab bar has no room).
			expect(html.match(/<span>Settings<\/span><span class="nav-flag">Writes off<\/span>/g)).toHaveLength(1);
			expect(html).not.toContain("menu-flag");
			expect(html).toContain('<span class="badge badge-alert">Off</span>');
		}
	});

	it("is shown when a linked account needs re-linking, and clears after re-link", async () => {
		mockGoogle(400);
		const account = {
			alias: "stale-acct",
			email: "stale@example.com",
			refreshToken: "1//fake-google-refresh-token",
			scopes: [...LINK_SCOPES],
			sub: "stale-sub",
		};
		await saveAccount(env, account);
		const owner = await signIn();
		expect(await (await get("/link", owner.cookie)).text()).not.toContain('class="dot"');

		// Google rejects the refresh token during a tool call: the account is flagged.
		const res = await runReadTool(env, "list_labels", { account: "stale-acct" }, { clientId: "client-stale-1" });
		expect(res.content[0].text).toContain("re-link this account at /link");
		expect(await aliasesNeedingRelink(env)).toContain("stale-acct");

		const html = await (await get("/link", owner.cookie)).text();
		expect(html.match(/<span class="dot"><\/span>/g)).toHaveLength(2);
		expect(html).toContain('aria-label="Account (needs attention)"');
		expect(html).toContain('<span class="nav-flag">Re-link needed</span>');
		expect(html).toContain('<span class="status status-alert"><span class="status-dot"></span>Needs re-login</span>');
		// "Writes off" wins when both apply.
		const both = await (await getWithEnv("/settings", owner.cookie, { WRITES_ENABLED: "false" })).text();
		expect(both).toContain('<span class="nav-flag">Writes off</span>');
		expect(both).toContain("Needs re-login: stale-acct");

		// A flag for an alias that is not linked is ignored; linking again clears the flag.
		await markNeedsRelink(env, "ghost-acct");
		await saveAccount(env, account);
		expect(await (await get("/link", owner.cookie)).text()).not.toContain('class="dot"');
		await deleteAccount(env, "stale-acct");
		await deleteAccount(env, "ghost-acct");
	});
});

describe("stale scopes", () => {
	it("does not flag an account linked before the profile scope existed", async () => {
		mockGoogle();
		await saveAccount(env, {
			alias: "no-profile",
			email: "noprofile@example.com",
			refreshToken: "1//fake-google-refresh-token",
			scopes: [...TOOL_SCOPES, "openid", "email"],
			sub: "no-profile-sub",
		});
		const owner = await signIn();
		const html = await (await get("/link", owner.cookie)).text();
		expect(html).toContain("no-profile");
		expect(html).not.toContain('class="dot"');
		expect(html).not.toContain("Re-link needed");
		expect(html).not.toContain("Needs re-login");
		expect(html).not.toContain("nav-flag");
		// The initial-letter avatar stands in for the missing picture.
		expect(html).toContain('<span class="avatar avatar-32" aria-hidden="true">N</span>');
		const settings = await (await get("/settings", owner.cookie)).text();
		expect(settings).not.toContain("needing re-login");
		await deleteAccount(env, "no-profile");
	});

	it("shows a Drive Activity note, not a re-link flag, for an account linked before that scope existed", async () => {
		mockGoogle();
		await saveAccount(env, {
			alias: "no-activity",
			email: "noactivity@example.com",
			refreshToken: "1//fake-google-refresh-token",
			scopes: [...TOOL_SCOPES, "openid", "email", "profile"],
			sub: "no-activity-sub",
		});
		await saveAccount(env, {
			alias: "has-activity",
			email: "hasactivity@example.com",
			refreshToken: "1//fake-google-refresh-token",
			scopes: [...LINK_SCOPES],
			sub: "has-activity-sub",
		});
		const owner = await signIn();
		const html = await (await get("/link", owner.cookie)).text();
		expect(html).toContain('<span class="status"><span class="status-dot"></span>Connected</span><span class="muted small">Re-link for Drive Activity</span>');
		expect(html.match(/Re-link for Drive Activity/g)).toHaveLength(1);
		expect(html).not.toContain('class="dot"');
		expect(html).not.toContain("Re-link needed");
		expect(html).not.toContain("Needs re-login");
		expect(html).not.toContain("nav-flag");
		await deleteAccount(env, "no-activity");
		await deleteAccount(env, "has-activity");
	});

	it("flags an account missing a scope the tools need, whatever else it has", async () => {
		mockGoogle();
		await saveAccount(env, {
			alias: "no-freebusy",
			email: "nofreebusy@example.com",
			refreshToken: "1//fake-google-refresh-token",
			scopes: [...LINK_SCOPES].filter((s) => !s.endsWith("calendar.freebusy")),
			sub: "no-freebusy-sub",
		});
		const owner = await signIn();
		const html = await (await get("/link", owner.cookie)).text();
		expect(html).toContain("Needs re-login: no-freebusy");
		await deleteAccount(env, "no-freebusy");
	});

	it("flags an account linked with the old scope list as needing re-link", async () => {
		mockGoogle();
		await saveAccount(env, {
			alias: "old-scopes",
			email: "old@example.com",
			refreshToken: "1//fake-google-refresh-token",
			scopes: [...LINK_SCOPES.filter((s) => !s.endsWith("/drive")), "https://www.googleapis.com/auth/drive.readonly"],
			sub: "old-sub",
		});
		const owner = await signIn();
		const html = await (await get("/link", owner.cookie)).text();
		expect(html).toContain('<span class="nav-flag">Re-link needed</span>');
		expect(html).toContain("Needs re-login: old-scopes");
		const settings = await (await get("/settings", owner.cookie)).text();
		expect(settings).toContain("DIRECT_SEND_ENABLED");
		expect(settings).toContain("DRIVE_SHARE_ENABLED");
		await deleteAccount(env, "old-scopes");
	});

	it("shows Feature off when a feature switch is off", async () => {
		mockGoogle();
		const owner = await signIn();
		const html = await (await getWithEnv("/settings", owner.cookie, { FORWARD_ENABLED: "false" } as Partial<Env>)).text();
		expect(html.match(/<span class="dot"><\/span>/g)).toHaveLength(2);
		expect(html).toContain('<span class="nav-flag">Feature off</span>');
		expect(html).toContain("Switched off: FORWARD_ENABLED");
	});
});

describe("sign-out", () => {
	function logout(cookie: string | null, fields: Record<string, string>) {
		return SELF.fetch(`${BASE}/logout`, {
			method: "POST",
			redirect: "manual",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				...(cookie ? { Cookie: cookie } : {}),
			},
			body: new URLSearchParams(fields).toString(),
		});
	}

	it("rejects logout without CSRF, and GET /logout does not sign out", async () => {
		mockGoogle();
		const owner = await signIn();
		expect((await logout(owner.cookie, {})).status).toBe(403);
		expect((await logout(owner.cookie, { csrf_token: "wrong" })).status).toBe(403);
		const viaGet = await get("/logout", owner.cookie);
		expect(viaGet.status).toBe(405);
		expect(viaGet.headers.get("Allow")).toBe("POST");
		for (const page of OWNER_PAGES) expect((await get(page, owner.cookie)).status).toBe(200);
	});

	it("redirects to the Signed out page and rejects the old cookie afterwards", async () => {
		mockGoogle();
		const owner = await signIn();
		const res = await logout(owner.cookie, { csrf_token: owner.csrf });
		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe("/signed-out");
		expect(res.headers.getSetCookie()).toContain(
			"__Host-GOBRIDGE_SESSION=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0",
		);

		const page = await get("/signed-out");
		expect(page.status).toBe(200);
		const html = await page.text();
		expect(html).toContain("<h1>Signed out</h1>");
		expect(html).toContain('<a class="btn btn-primary" href="/link">Sign in</a>');
		// Public page: nothing about the owner, no menu, no forms.
		expect(html).not.toContain("owner@example.com");
		expect(html).not.toContain("account-menu");
		expect(html).not.toContain("<form");
		// It looks the same with a live or dead cookie.
		expect(await (await get("/signed-out", owner.cookie)).text()).toBe(html);

		for (const ownerPage of OWNER_PAGES) {
			const replay = await get(ownerPage, owner.cookie);
			expect(replay.status, ownerPage).toBe(302);
			expect(new URL(replay.headers.get("Location")!).hostname).toBe("accounts.google.com");
		}
		expect((await logout(owner.cookie, { csrf_token: owner.csrf })).status).toBe(403);
	});
});

describe("/settings allowed AI clients", () => {
	const CLAUDE = "https://claude.ai/api/mcp/auth_callback";

	const post = (path: string, cookie: string, fields: Record<string, string>) =>
		SELF.fetch(`${BASE}${path}`, {
			method: "POST",
			redirect: "manual",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
			body: new URLSearchParams(fields).toString(),
		});

	const listed = async () =>
		(await env.AUDIT_DB.prepare("SELECT uri FROM allowed_redirect_uris ORDER BY uri").all<{ uri: string }>()).results.map(
			(r) => r.uri,
		);

	const ownerAudit = async () =>
		(
			await env.AUDIT_DB.prepare(
				"SELECT tool, client_id, meta FROM audit_writes WHERE client_id = 'owner' AND tool LIKE '%client_url' ORDER BY id",
			).all<{ tool: string; client_id: string; meta: string }>()
		).results;

	const reset = async () => {
		await env.AUDIT_DB.prepare("DELETE FROM allowed_redirect_uris").run();
		await env.AUDIT_DB.prepare("DELETE FROM audit_writes WHERE client_id = 'owner'").run();
	};

	it("refuses changes without an owner session or a valid CSRF token", async () => {
		mockGoogle();
		await reset();
		const owner = await signIn("/settings");
		for (const path of ["/settings/allowed-clients", "/settings/allowed-clients/remove"]) {
			const noSession = await post(path, "", { redirect_uri: CLAUDE, csrf_token: owner.csrf });
			expect(noSession.status, path).toBe(403);
			const forged = await post(path, owner.cookie, { redirect_uri: CLAUDE, csrf_token: "forged" });
			expect(forged.status, path).toBe(403);
			const missing = await post(path, owner.cookie, { redirect_uri: CLAUDE });
			expect(missing.status, path).toBe(403);
		}
		// GET on the action URLs does nothing.
		expect((await get("/settings/allowed-clients", owner.cookie)).status).toBe(404);
		expect(await listed()).toEqual([]);
		expect(await ownerAudit()).toEqual([]);
	});

	it("adds a normalized URL, shows it with a Remove button, and audits the change", async () => {
		mockGoogle();
		await reset();
		const owner = await signIn("/settings");
		const res = await post("/settings/allowed-clients", owner.cookie, {
			redirect_uri: " https://Claude.AI/api/mcp/auth_callback ",
			csrf_token: owner.csrf,
		});
		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe("/settings?msg=allowed");
		expect(await listed()).toEqual([CLAUDE]);

		const html = await (await get("/settings?msg=allowed", owner.cookie)).text();
		expect(html).toContain("Redirect URL allowed.");
		// One card per allowed URL: the host, the full URL, and the real logo for a known host.
		expect(html).toContain(`<div class="card-title"><strong>claude.ai</strong></div>\n<div class="card-sub mono">${CLAUDE}</div>`);
		expect(html).toContain('<svg class="logo-claude" viewBox="0 0 24 24" role="img" aria-label="Claude">');
		expect(html).toMatch(/<button class="icon-btn icon-btn-danger" type="submit" aria-label="Remove claude\.ai" title="Remove">/);
		expect(html).toContain('action="/settings/allowed-clients/remove"');
		expect(html).toContain(`<input type="hidden" name="redirect_uri" value="${CLAUDE}">`);
		expect(html).not.toContain("The list is empty");

		// Adding it again changes nothing and is not audited twice.
		const again = await post("/settings/allowed-clients", owner.cookie, { redirect_uri: CLAUDE, csrf_token: owner.csrf });
		expect(again.headers.get("Location")).toBe("/settings?msg=exists");
		expect(await listed()).toEqual([CLAUDE]);

		const audit = await ownerAudit();
		expect(audit).toHaveLength(1);
		expect(audit[0].tool).toBe("allow_client_url");
		expect(JSON.parse(audit[0].meta).redirectUri).toBe(CLAUDE);
		const activity = (await (await get("/activity", owner.cookie)).text()).split('id="activity"')[1];
		expect(activity).toContain(`Redirect URL: ${CLAUDE}`);
		expect(activity).toContain('<td><div class="client-cell"><span class="client-logo" aria-hidden="true">O</span><div>Owner</div></div></td>');
	});

	it("rejects URLs that are not https or loopback http, wildcards, and fragments", async () => {
		mockGoogle();
		await reset();
		const owner = await signIn("/settings");
		for (const bad of [
			"http://evil.example/cb",
			"https://*.claude.ai/cb",
			"https://claude.ai/cb#x",
			"javascript:alert(1)",
			"not a url",
			"",
		]) {
			const res = await post("/settings/allowed-clients", owner.cookie, { redirect_uri: bad, csrf_token: owner.csrf });
			expect(res.status, bad).toBe(400);
			const html = await res.text();
			expect(html).toContain('<a href="/settings">Back to settings</a>');
			expect(html).not.toContain("javascript:alert");
		}
		expect(await listed()).toEqual([]);
		expect(await ownerAudit()).toEqual([]);
	});

	it("removes a URL and audits it; removing an unlisted URL is a 404", async () => {
		mockGoogle();
		await reset();
		const owner = await signIn("/settings");
		await post("/settings/allowed-clients", owner.cookie, { redirect_uri: CLAUDE, csrf_token: owner.csrf });
		await post("/settings/allowed-clients", owner.cookie, {
			redirect_uri: "http://localhost:3118/callback",
			csrf_token: owner.csrf,
		});
		expect(await listed()).toEqual(["http://localhost/callback", CLAUDE]);

		const res = await post("/settings/allowed-clients/remove", owner.cookie, { redirect_uri: CLAUDE, csrf_token: owner.csrf });
		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe("/settings?msg=removed");
		expect(await listed()).toEqual(["http://localhost/callback"]);

		const missing = await post("/settings/allowed-clients/remove", owner.cookie, { redirect_uri: CLAUDE, csrf_token: owner.csrf });
		expect(missing.status).toBe(404);

		expect((await ownerAudit()).map((row) => row.tool)).toEqual([
			"allow_client_url",
			"allow_client_url",
			"remove_client_url",
		]);
	});

	it("shows each registered client's redirect URLs as allowed or not on /clients", async () => {
		mockGoogle();
		await reset();
		const owner = await signIn("/clients");
		await post("/settings/allowed-clients", owner.cookie, { redirect_uri: CLAUDE, csrf_token: owner.csrf });
		const register = await SELF.fetch(`${BASE}/register`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_name: "Two URLs",
				redirect_uris: [CLAUDE, "https://unlisted.example/cb"],
				token_endpoint_auth_method: "none",
			}),
		});
		expect(register.status).toBe(201);
		let html = await (await get("/clients", owner.cookie)).text();
		// A card per app. One unlisted URL: no brand logo (letter tile) and "Not allowed" overall.
		expect(html).toContain('<span class="client-logo" aria-hidden="true">T</span>');
		expect(html).not.toContain("logo-claude");
		expect(html).toContain('<div class="card-foot"><span class="badge badge-alert">Not allowed</span>');
		// Revoke is a two-step confirm that posts the group key, never a client id.
		expect(html).toMatch(/<form method="post" action="\/clients\/revoke">\n<input type="hidden" name="csrf_token" value="[^"]+">\n<input type="hidden" name="group" value="[A-Za-z0-9_-]{16}">/);
		expect(html).toMatch(/<button class="btn-danger-solid" type="submit" name="confirm" value="yes">Yes, revoke Two URLs<\/button>/);
		expect(html).not.toContain('name="client_id"');
		// The redirect URLs are in the detail view.
		const key = html.match(/href="\/clients\?open=([A-Za-z0-9_-]{16})"/)![1];
		html = await (await get(`/clients?open=${key}`, owner.cookie)).text();
		expect(html).toContain("<dt>Redirect URLs</dt>");
		expect(html).toContain(`<span class="mono small">${CLAUDE}</span> <span class="badge badge-ok">Allowed</span>`);
		expect(html).toContain(
			'<span class="mono small">https://unlisted.example/cb</span> <span class="badge badge-alert">Not allowed</span>',
		);
	});
});
