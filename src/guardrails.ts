/**
 * Guardrails for the MCP tools.
 *
 * Writes (SPEC.md, non-negotiable):
 *   - WRITES_ENABLED kill switch
 *   - rate limit on write-tool calls per account per hour (default 60)
 *   - daily cap on sends per account (default 25) and on shares (default 10)
 *   - audit log of every write, kept 90 days, never bodies
 *
 * Reads:
 *   - rate limit on read-tool calls per account per hour (default 300)
 *   - a minimal audit entry per read: who, which tool, outcome, result count.
 *     Never queries, ids, subjects, or content
 *
 * The four limits always exist. Their VALUES can be edited by the owner on
 * /settings (owner-approved 2026-11-28), from 0 up to a hard ceiling set here
 * in code; see "Editable limits" below.
 *
 * Counters live in the UsageCounter Durable Object (atomic). Every limit FAILS
 * CLOSED: if the counter cannot be reached, the call is refused.
 * The audit log lives in the D1 database AUDIT_DB; a daily cron trigger deletes
 * rows older than 90 days.
 */
import { ToolError } from "./google-api";
import type { CounterKind, CounterRow } from "./usage-counter";


/**
 * Feature kill switches (non-secret vars). Each must be exactly "true" to be on.
 * WRITES_ENABLED gates every mutating tool; the others gate one feature each.
 */
export const KILL_SWITCHES = [
	"WRITES_ENABLED",
	"DIRECT_SEND_ENABLED",
	"FORWARD_ENABLED",
	"DRIVE_WRITE_ENABLED",
	"DRIVE_SHARE_ENABLED",
] as const;
export type KillSwitch = (typeof KILL_SWITCHES)[number];

export function switchEnabled(env: Env, name: KillSwitch): boolean {
	return (env as unknown as Record<string, unknown>)[name] === "true";
}

/** Names of the switches that are currently off. */
export function switchesOff(env: Env): KillSwitch[] {
	return KILL_SWITCHES.filter((name) => !switchEnabled(env, name));
}
export const AUDIT_RETENTION_DAYS = 90;
/** Counter used by calls that have no account (list_accounts). */
const NO_ACCOUNT = "(all)";

/** Only the exact value "true" enables writes; anything else is off. */
export function writesEnabled(env: Env): boolean {
	return env.WRITES_ENABLED === "true";
}

// ---------- Editable limits (owner-approved 2026-11-28) ----------
//
// Each limit is named after the counter it is checked against. Its value is:
//   the owner's override (D1 table `limit_overrides`, set on /settings), if any,
//   otherwise the default (a non-secret var in wrangler.jsonc),
// and never more than the hard ceiling below, whatever either of those says.

export const LIMIT_KINDS = ["send", "share", "write", "read"] as const satisfies readonly CounterKind[];
export type LimitValues = Record<CounterKind, number>;

/** Hard ceilings. No override and no var can raise a limit past these. */
export const LIMIT_CEILINGS: Readonly<LimitValues> = { read: 1500, send: 100, share: 50, write: 300 };

/** Defaults used when the var is missing or is not an integer >= 0. */
export const LIMIT_DEFAULTS: Readonly<LimitValues> = { read: 300, send: 25, share: 10, write: 60 };

const LIMIT_VARS = {
	read: "READ_RATE_LIMIT_PER_HOUR",
	send: "DAILY_SEND_CAP",
	share: "DAILY_SHARE_CAP",
	write: "WRITE_RATE_LIMIT_PER_HOUR",
} as const satisfies Record<CounterKind, keyof Env>;

export const isLimitKind = (value: unknown): value is CounterKind =>
	LIMIT_KINDS.includes(value as CounterKind);

/** The var that holds a limit's default, for the /settings page. */
export const limitVarName = (kind: CounterKind): string => LIMIT_VARS[kind];

/** A limit's default: its var when that is an integer >= 0, capped at the ceiling. */
export function limitDefault(env: Env, kind: CounterKind): number {
	const parsed = Number.parseInt(String(env[LIMIT_VARS[kind]]), 10);
	const value = Number.isInteger(parsed) && parsed >= 0 ? parsed : LIMIT_DEFAULTS[kind];
	return Math.min(value, LIMIT_CEILINGS[kind]);
}

export function limitDefaults(env: Env): LimitValues {
	return {
		read: limitDefault(env, "read"),
		send: limitDefault(env, "send"),
		share: limitDefault(env, "share"),
		write: limitDefault(env, "write"),
	};
}

/**
 * Parses a value the owner typed. Only a plain whole number from 0 to the
 * limit's ceiling is accepted: no sign, decimal point, exponent or spaces
 * inside. Returns null for anything else.
 */
export function parseLimitValue(kind: CounterKind, input: unknown): number | null {
	if (typeof input !== "string") return null;
	const text = input.trim();
	if (!/^\d{1,6}$/.test(text)) return null;
	const value = Number(text);
	return value <= LIMIT_CEILINGS[kind] ? value : null;
}

export type LimitOverrides = Partial<LimitValues>;

/**
 * The stored overrides, straight from D1. A row that is not a whole number
 * >= 0 or names an unknown limit is ignored; a value above the ceiling is cut
 * down to it. Throws if the table cannot be read.
 */
export async function readLimitOverrides(env: Env): Promise<LimitOverrides> {
	const { results } = await env.AUDIT_DB.prepare("SELECT name, value FROM limit_overrides").all<{
		name: string;
		value: unknown;
	}>();
	const overrides: LimitOverrides = {};
	for (const row of results) {
		if (!isLimitKind(row.name)) continue;
		if (typeof row.value !== "number" || !Number.isInteger(row.value) || row.value < 0) continue;
		overrides[row.name] = Math.min(row.value, LIMIT_CEILINGS[row.name]);
	}
	return overrides;
}

/** How long one isolate trusts its copy of the overrides before asking D1 again. */
export const LIMIT_CACHE_MS = 30_000;
/** The last overrides this isolate read. Kept after it goes stale, as the fallback when D1 fails. */
let limitCache: { at: number; overrides: LimitOverrides } | null = null;

/** Forgets the cached overrides. For tests. */
export function clearLimitCache(): void {
	limitCache = null;
}

export type EffectiveLimits = {
	limits: LimitValues;
	defaults: LimitValues;
	/** Which limits have an owner override. Empty when the overrides could not be read. */
	overrides: LimitOverrides;
	/** False when D1 could not be read and the fail-safe values are in use. */
	fresh: boolean;
};

function resolveLimits(env: Env, overrides: LimitOverrides, fresh: boolean): EffectiveLimits {
	const defaults = limitDefaults(env);
	const limits = { ...defaults };
	for (const kind of LIMIT_KINDS) {
		const override = overrides[kind];
		if (override === undefined) continue;
		const capped = Math.min(override, LIMIT_CEILINGS[kind]);
		// Fail safe: without a fresh read an override may only LOWER a limit.
		limits[kind] = fresh ? capped : Math.min(capped, defaults[kind]);
	}
	return { defaults, fresh, limits, overrides: fresh ? overrides : {} };
}

/**
 * The limits in force right now. Never throws.
 *
 * Overrides are read from D1 at most once per LIMIT_CACHE_MS per isolate. If
 * that read fails, each limit is the LOWER of its default and the last value
 * this isolate saw: a database error can never raise a limit.
 * `maxAgeMs: 0` forces a read (the owner pages, which show and change values).
 */
export async function effectiveLimits(env: Env, maxAgeMs = LIMIT_CACHE_MS): Promise<EffectiveLimits> {
	const now = Date.now();
	if (limitCache && maxAgeMs > 0 && now - limitCache.at < maxAgeMs && now >= limitCache.at) {
		return resolveLimits(env, limitCache.overrides, true);
	}
	try {
		const overrides = await readLimitOverrides(env);
		limitCache = { at: now, overrides };
		return resolveLimits(env, overrides, true);
	} catch (_e) {
		console.error("limits error: overrides_unavailable");
		return resolveLimits(env, limitCache?.overrides ?? {}, false);
	}
}

async function effectiveLimit(env: Env, kind: CounterKind): Promise<number> {
	return (await effectiveLimits(env)).limits[kind];
}

export type LimitChange = { limit: CounterKind; oldValue: number; newValue: number };

/**
 * Stores (value given) or deletes (value null: reset to default) one override,
 * together with its audit row, in ONE D1 transaction: a change that is not
 * audited does not happen. The caller has already validated the value and
 * worked out `change` from a fresh read. Throws if D1 refuses.
 */
export async function writeLimitOverride(env: Env, change: LimitChange, value: number | null): Promise<void> {
	const kind = change.limit;
	if (value !== null && (!Number.isInteger(value) || value < 0 || value > LIMIT_CEILINGS[kind])) {
		throw new Error("limit out of range");
	}
	const statement =
		value === null
			? env.AUDIT_DB.prepare("DELETE FROM limit_overrides WHERE name = ?").bind(kind)
			: env.AUDIT_DB.prepare(
					"INSERT INTO limit_overrides (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
				).bind(kind, value, new Date().toISOString());
	await env.AUDIT_DB.batch([
		statement,
		auditStatement(env, {
			alias: "",
			clientId: "owner",
			clientName: "Owner (/settings)",
			meta: { limit: kind, newValue: change.newValue, oldValue: change.oldValue },
			outcome: "ok",
			tool: value === null ? "reset_limit" : "set_limit",
		}),
	]);
	// This isolate sees the change at once; others within LIMIT_CACHE_MS.
	limitCache = null;
}

function counterFor(env: Env, alias: string) {
	return env.USAGE_COUNTER.get(env.USAGE_COUNTER.idFromName(alias || NO_ACCOUNT));
}

/**
 * Counts one call against a limit. Returns false when the limit is reached.
 * Fails closed: if the counter cannot be reached or updated, the call is refused.
 */
async function take(env: Env, alias: string, kind: CounterKind, limit: number): Promise<boolean> {
	let allowed: unknown;
	try {
		allowed = (await counterFor(env, alias).take(kind, limit)).allowed;
	} catch (_e) {
		allowed = undefined;
	}
	if (typeof allowed !== "boolean") {
		console.error(`usage counter error: unavailable kind=${kind}`);
		throw new ToolError(
			"counter_unavailable",
			"GoBridge could not check its usage limits, so nothing was done. Try again in a moment.",
		);
	}
	return allowed;
}

/** Counts one write-tool call for this account; throws once the hourly limit is reached. */
export async function enforceWriteRateLimit(env: Env, alias: string): Promise<void> {
	const limit = await effectiveLimit(env, "write");
	if (!(await take(env, alias, "write", limit))) {
		throw new ToolError(
			"rate_limited",
			`Rate limit reached: at most ${limit} write actions per account per hour. Try again later.`,
		);
	}
}

/** Counts one read-tool call for this account; throws once the hourly limit is reached. */
export async function enforceReadRateLimit(env: Env, alias: string): Promise<void> {
	const limit = await effectiveLimit(env, "read");
	if (!(await take(env, alias, "read", limit))) {
		throw new ToolError(
			"rate_limited",
			`Rate limit reached: at most ${limit} read actions per account per hour. Try again later.`,
		);
	}
}

/**
 * Reserves one send for this account today (UTC); throws once the daily cap is
 * reached. Reserved before sending, so a failed send still counts.
 */
export async function reserveDailySend(env: Env, alias: string): Promise<void> {
	const cap = await effectiveLimit(env, "send");
	if (!(await take(env, alias, "send", cap))) {
		throw new ToolError(
			"send_cap_reached",
			`Daily send cap reached: at most ${cap} emails per account per day. Nothing was sent.`,
		);
	}
}

/**
 * Reserves one share action (share_file or copy_sheet_to) for this account
 * today (UTC); throws once the daily cap is reached.
 */
export async function reserveDailyShare(env: Env, alias: string): Promise<void> {
	const cap = await effectiveLimit(env, "share");
	if (!(await take(env, alias, "share", cap))) {
		throw new ToolError(
			"share_cap_reached",
			`Daily share cap reached: at most ${cap} share actions (share_file, copy_sheet_to) per account per day. Nothing was shared.`,
		);
	}
}

/**
 * Copies the current hour's and day's counts from one alias to another, so
 * renaming an account cannot reset its rate limits or daily caps. Throws if
 * either counter cannot be read or updated: the caller must then refuse the
 * rename (fail closed).
 */
export async function carryOverUsage(env: Env, fromAlias: string, toAlias: string): Promise<void> {
	let rows: unknown;
	try {
		rows = await counterFor(env, fromAlias).snapshot();
		if (!Array.isArray(rows)) throw new Error("bad snapshot");
		await counterFor(env, toAlias).absorb(rows as CounterRow[]);
	} catch (_e) {
		console.error("usage counter error: carry_over_failed");
		throw new ToolError(
			"counter_unavailable",
			"GoBridge could not carry the account's usage limits over, so nothing was renamed. Try again in a moment.",
		);
	}
}

/** How many renames the owner pages accept per hour, across all accounts. */
export const OWNER_RENAME_LIMIT_PER_HOUR = 20;
/** Counter object for owner-page actions. Parentheses can never appear in an alias. */
const OWNER_ACTIONS = "(owner)";

/**
 * Counts one rename on the owner pages. Returns false once the hourly limit is
 * reached. Fails closed like every other limit: throws if the counter cannot
 * be updated. Renames are the ONLY owner action that is limited: revoking a
 * client and unlinking an account reduce access and must always go through.
 */
export async function takeOwnerRename(env: Env): Promise<boolean> {
	return take(env, OWNER_ACTIONS, "write", OWNER_RENAME_LIMIT_PER_HOUR);
}

/** Read-only view of an account's counters, for the /settings page. Null if unavailable. */
export async function writeUsage(
	env: Env,
	alias: string,
): Promise<{
	sendsToday: number;
	sharesToday: number;
	writesThisHour: number;
	readsThisHour: number;
} | null> {
	try {
		const usage = await counterFor(env, alias).usage();
		return {
			readsThisHour: usage.read,
			sendsToday: usage.send,
			sharesToday: usage.share ?? 0,
			writesThisHour: usage.write,
		};
	} catch (_e) {
		return null;
	}
}

/** Minimal, body-free facts about one write. */
export type AuditMeta = {
	draftId?: string;
	messageId?: string;
	messageCount?: number;
	recipients?: string[];
	subject?: string;
	addLabelIds?: string[];
	removeLabelIds?: string[];
	eventId?: string;
	calendarId?: string;
	summary?: string;
	sendUpdates?: string;
	response?: string;
	threadId?: string;
	labelIds?: string[];
	/** Forwards: the message that was forwarded. */
	originalMessageId?: string;
	/** Drive writes and shares. */
	fileId?: string;
	action?: string;
	parentId?: string;
	role?: string;
	recipient?: string;
	/** Owner renames on /link: the alias the account was moved to. */
	newAlias?: string;
	/** Owner changes on /settings: the redirect URL allowed or removed. */
	redirectUri?: string;
	/** Owner limit changes on /settings: which limit, and its value before and after. */
	limit?: string;
	oldValue?: number;
	newValue?: number;
	/** Docs, Sheets and Slides writes (owner-approved 2026-10-08): request type -> count. */
	requestTypes?: Record<string, number>;
	cellCount?: number;
	rowCount?: number;
	rangeCount?: number;
	commentOps?: number;
	/** Rule B: how many external-reaching formulas the call carried. Never the formula. */
	externalFormulas?: number;
	/** Rules A and B: whether the caller set the override flag. Never the URL or formula. */
	allowExternalUrls?: boolean;
	allowExternalFormulas?: boolean;
	valueInputOption?: string;
	/** copy_sheet_to: the spreadsheet copied into. */
	destinationFileId?: string;
	sheetId?: string;
	dimension?: string;
	/**
	 * Owner revokes on /clients: the card's label (a known brand, or the name the
	 * app registered with), how many registrations and connections were removed,
	 * and how many records could not be removed.
	 */
	targetClient?: string;
	clientCount?: number;
	grantCount?: number;
	remainingCount?: number;
	/** Reads only: how many items came back. Never what they were. */
	resultCount?: number;
};

export type AuditEntry = {
	kind: "read" | "write";
	ts: string;
	alias: string;
	clientId: string;
	clientName: string;
	tool: string;
	/** "ok" or an error category */
	outcome: string;
	meta: AuditMeta;
};

const clip = (value: unknown, max: number) =>
	typeof value === "string" ? value.slice(0, max) : undefined;
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : undefined);
const bool = (value: unknown) => (typeof value === "boolean" ? value : undefined);

/** Request type names and counts only: at most 100 entries, names limited to letters. */
function requestTypeCounts(value: unknown): Record<string, number> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const out: Record<string, number> = {};
	for (const [key, count] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
		if (/^[A-Za-z]{1,40}$/.test(key) && typeof count === "number") out[key] = Math.floor(count);
	}
	return Object.keys(out).length ? out : undefined;
}

/** Copies only the known audit fields, clipped. Bodies can never get in. */
function sanitizeMeta(meta: AuditMeta): AuditMeta {
	const list = (values: unknown, max: number) =>
		Array.isArray(values) ? values.slice(0, max).map((v) => clip(v, 254) ?? "") : undefined;
	return {
		addLabelIds: list(meta.addLabelIds, 20),
		calendarId: clip(meta.calendarId, 256),
		draftId: clip(meta.draftId, 256),
		eventId: clip(meta.eventId, 256),
		messageCount: typeof meta.messageCount === "number" ? meta.messageCount : undefined,
		messageId: clip(meta.messageId, 256),
		recipients: list(meta.recipients, 60),
		removeLabelIds: list(meta.removeLabelIds, 20),
		response: clip(meta.response, 20),
		sendUpdates: clip(meta.sendUpdates, 20),
		subject: clip(meta.subject, 300),
		summary: clip(meta.summary, 300),
		threadId: clip(meta.threadId, 256),
		labelIds: list(meta.labelIds, 20),
		originalMessageId: clip(meta.originalMessageId, 256),
		fileId: clip(meta.fileId, 256),
		action: clip(meta.action, 40),
		parentId: clip(meta.parentId, 256),
		role: clip(meta.role, 20),
		recipient: clip(meta.recipient, 254),
		newAlias: clip(meta.newAlias, 32),
		redirectUri: clip(meta.redirectUri, 512),
		limit: clip(meta.limit, 10),
		oldValue: num(meta.oldValue),
		newValue: num(meta.newValue),
		requestTypes: requestTypeCounts(meta.requestTypes),
		cellCount: num(meta.cellCount),
		rowCount: num(meta.rowCount),
		rangeCount: num(meta.rangeCount),
		commentOps: num(meta.commentOps),
		externalFormulas: num(meta.externalFormulas),
		allowExternalUrls: bool(meta.allowExternalUrls),
		allowExternalFormulas: bool(meta.allowExternalFormulas),
		valueInputOption: clip(meta.valueInputOption, 20),
		destinationFileId: clip(meta.destinationFileId, 256),
		sheetId: clip(meta.sheetId, 20),
		dimension: clip(meta.dimension, 10),
		targetClient: clip(meta.targetClient, 100),
		clientCount: num(meta.clientCount),
		grantCount: num(meta.grantCount),
		remainingCount: num(meta.remainingCount),
	};
}

type AuditInput = {
	alias: string;
	clientId: string;
	clientName: string;
	tool: string;
	outcome: string;
};

/** The INSERT for one audit_writes row, not yet run (so it can join a batch). */
function auditStatement(env: Env, entry: AuditInput & { meta: AuditMeta }): D1PreparedStatement {
	return env.AUDIT_DB.prepare(
		"INSERT INTO audit_writes (ts, alias, client_id, client_name, tool, outcome, meta) VALUES (?, ?, ?, ?, ?, ?, ?)",
	).bind(
		new Date().toISOString(),
		entry.alias,
		entry.clientId.slice(0, 200),
		entry.clientName.slice(0, 100),
		entry.tool,
		entry.outcome.slice(0, 40),
		JSON.stringify(sanitizeMeta(entry.meta)),
	);
}

/** Records one write: recipients + subject, or event id + summary. Never bodies. */
export async function recordAudit(env: Env, entry: AuditInput & { meta: AuditMeta }): Promise<void> {
	await auditStatement(env, entry).run();
}

/**
 * Records one read. The table has no column for queries, ids, subjects or
 * content: only who, which tool, the outcome and how many items came back.
 */
export async function recordReadAudit(
	env: Env,
	entry: AuditInput & { resultCount?: number },
): Promise<void> {
	await env.AUDIT_DB.prepare(
		"INSERT INTO audit_reads (ts, alias, client_id, client_name, tool, outcome, result_count) VALUES (?, ?, ?, ?, ?, ?, ?)",
	)
		.bind(
			new Date().toISOString(),
			entry.alias,
			entry.clientId.slice(0, 200),
			entry.clientName.slice(0, 100),
			entry.tool,
			entry.outcome.slice(0, 40),
			typeof entry.resultCount === "number" ? entry.resultCount : null,
		)
		.run();
}

export type AuditRow = {
	ts: string;
	alias: string;
	client_id: string;
	client_name: string;
	tool: string;
	outcome: string;
	meta?: string | null;
	result_count?: number | null;
};

/** One stored row as an AuditEntry. A read carries only its result count. */
export function auditEntryFrom(row: AuditRow, kind: "write" | "read"): AuditEntry {
	let meta: AuditMeta = {};
	if (kind === "read") {
		if (typeof row.result_count === "number") meta = { resultCount: row.result_count };
	} else {
		try {
			meta = JSON.parse(row.meta ?? "{}") as AuditMeta;
		} catch (_e) {
			meta = {};
		}
	}
	return {
		alias: row.alias,
		clientId: row.client_id,
		clientName: row.client_name,
		kind,
		meta,
		outcome: row.outcome,
		tool: row.tool,
		ts: row.ts,
	};
}

/** The most recent write (default) or read audit entries, newest first. */
export async function listAudit(
	env: Env,
	limit = 100,
	kind: "write" | "read" = "write",
): Promise<AuditEntry[]> {
	const table = kind === "read" ? "audit_reads" : "audit_writes";
	const { results } = await env.AUDIT_DB.prepare(
		`SELECT * FROM ${table} ORDER BY ts DESC, id DESC LIMIT ?`,
	)
		.bind(limit)
		.all<AuditRow>();
	return results.map((row) => auditEntryFrom(row, kind));
}

/** Deletes audit rows older than 90 days. Run daily by the cron trigger. */
export async function purgeOldAudit(env: Env, now = Date.now()): Promise<number> {
	const cutoff = new Date(now - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
	const results = await env.AUDIT_DB.batch([
		env.AUDIT_DB.prepare("DELETE FROM audit_writes WHERE ts < ?").bind(cutoff),
		env.AUDIT_DB.prepare("DELETE FROM audit_reads WHERE ts < ?").bind(cutoff),
	]);
	return results.reduce((total, result) => total + (result.meta.changes ?? 0), 0);
}
