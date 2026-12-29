import { createHash } from "node:crypto";
import type { Principal } from "./auth";
import { DatabaseUnavailable } from "./database";
import { GitHubError } from "./github";
import type { Logger } from "./log";
import type { Permissions, ScheduleRow, TokenRow } from "./store";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
    readonly headers?: Record<string, string>,
  ) {
    super(String(body.error ?? status));
  }
}

export const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(data, { status, headers });
export const encoder = new TextEncoder();

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** Names in the change log that Pipeline itself wrote to a repository, for the other copies. */
export const WRITTEN = "written";
export const SCHEDULER: Principal = { kind: "operator", via: "scheduler" };
export const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

// Strong validators identify the bytes on the wire, so gzip and identity have different tags.
export function representation(bytes: Uint8Array<ArrayBuffer>) {
  return { bytes, etag: `"${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}"` };
}

export function conditional(req: Request, bytes: Uint8Array<ArrayBuffer>, headers: Headers) {
  const etag = headers.get("ETag");
  const condition = req.headers.get("if-none-match");
  if (condition === "*" || condition?.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(bytes, { headers });
}

/** The request's JSON object; anything else that parses (a list, a number) reads as an empty one. */
export async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text) return {};
  try {
    const body: unknown = JSON.parse(text);
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, { error: "Request body is not valid JSON" });
  }
}

export function id(raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(404, { error: "Not found" });
  return n;
}

export type Action = keyof Permissions;

/** Who acted, for the log. */
export const who = (principal: Principal) => (principal.kind === "token" ? `token ${principal.token.name}` : principal.via === "scheduler" ? "automatic patch" : "operator");

/** Routes for the operator alone say so themselves; `TOKEN_ROUTES` leaving them out is the second lock, not the only one. */
export function operatorOnly(principal: Principal): void {
  if (principal.kind !== "operator") throw new HttpError(403, { error: "API tokens cannot use this route" });
}

/** The `limit` query parameter, or another number, between 1 and `max`. */
export const limitParam = (url: URL, fallback: number, max: number, name = "limit") => Math.min(Math.max(Number(url.searchParams.get(name)) || fallback, 1), max);

export const inRepositories = (token: TokenRow, repository: string) => token.repositories === null || token.repositories.some((r) => r.toLowerCase() === repository.toLowerCase());
const covers = (scope: Permissions[Action], token: TokenRow, schedule: ScheduleRow) => scope === true || scope === "all" || (scope === "own" && schedule.createdByTokenId === token.id);
export const canRead = (token: TokenRow, schedule: ScheduleRow) => inRepositories(token, schedule.repository) && covers(token.permissions.read, token, schedule);

/**
 * The one authorization check. The operator may do anything. An API token needs one of the actions'
 * permissions; on a schedule it can't read, it gets the 404 a missing one would, so existence doesn't leak.
 */
export function authorize(principal: Principal, actions: Action | Action[], schedule?: ScheduleRow, missing = "Schedule not found"): void {
  if (principal.kind === "operator") return;
  const { token } = principal;
  const wanted = [actions].flat();
  const scopes = wanted.map((a) => token.permissions[a]);
  const denied = new HttpError(403, { error: `This token needs the ${wanted.join(" or ")} permission` });
  if (scopes.every((s) => s === "none" || s === false)) throw denied;
  if (!schedule) return;
  if (!canRead(token, schedule)) throw new HttpError(404, { error: missing });
  if (!scopes.some((s) => covers(s, token, schedule))) throw denied;
}

/** A GitHub read for a route: a failure is a 502 naming why, except GitHub's 404 when the route names what is `missing`. */
export function createFromGitHub(log: Logger) {
  return async function fromGitHub<T>(what: string, read: () => Promise<T>, missing?: string): Promise<T> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof DatabaseUnavailable) throw err;
      if (missing && err instanceof GitHubError && err.status === 404) throw new HttpError(404, { error: missing });
      log.warn(`Loading ${what} failed`, { error: err });
      const refused = err instanceof GitHubError && err.retryAt === undefined && [401, 403, 404].includes(err.status ?? 0);
      throw new HttpError(502, { error: `Could not load ${what} from GitHub: ${(err as Error).message}`, ...(refused && { retryable: false }) });
    }
  };
}
