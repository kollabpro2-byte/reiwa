import { Router, Request, Response } from "express";

import type { AdminClient } from "../../lib/admin-client.js";
import { createErrorReporter } from "../../infrastructure/error-reporter/index.js";
import { getRequestLogger } from "../middleware/logger-accessor.js";

/**
 * Client-error ingest — the web/TMA cabinet (browser SPA) posts its runtime
 * errors here so they land in the SAME firehose as bot/api/worker failures:
 * rezeis audit log → Events page → dev DM. Without this, a React render crash
 * or an unhandled rejection in the Mini App is invisible to the operator and
 * every "it broke on my phone" report has to be debugged blind.
 *
 *   POST /api/v1/client-errors
 *   body { message, stack?, componentStack?, kind?, surface?, url?, userAgent? }
 *
 * Public + best-effort by design: no auth (the cabinet may have crashed before
 * a session exists), always answers 204, and never blocks the SPA. Abuse is
 * bounded three ways: the global `/api` rate limiter, the SPA-side
 * throttle/dedup, and the reporter's own per-minute cap (its own `web`-source
 * instance, so a noisy browser can't starve server-side reports).
 *
 * Boot reports (`kind: "boot.*"`) come from `web/public/boot-guard.js`, the
 * classic script that runs before the bundle. They describe a cabinet that did
 * not start, so they are validated field by field (closed vocabularies, bounded
 * lists and lengths), counted against a process-wide per-minute cap on top of
 * the `/api` limiter, and written to the log under the prefix
 * `client-boot-error` — one greppable line each, carrying the user agent and
 * the page PATH but no address, no query and no fragment. They are NOT forwarded
 * to the panel firehose: one slow-network visitor must not page the developer.
 */
export function createClientErrorsRouter(deps: { adminClient: AdminClient | null }) {
  const router = Router();
  const errorReporter = createErrorReporter({ adminClient: deps.adminClient, source: "web" });

  router.post("/client-errors", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const message = typeof body["message"] === "string" ? body["message"].trim() : "";
    if (message.length === 0) {
      res.status(400).json({ message: "missing message" });
      return;
    }

    const str = (key: string): string | undefined =>
      typeof body[key] === "string" && (body[key] as string).length > 0
        ? (body[key] as string)
        : undefined;

    const surface = body["surface"] === "tma" ? "tma" : "web";
    const kind = str("kind") ?? "client.error";

    if (BOOT_KINDS.has(kind)) {
      if (takeBootReportSlot()) {
        getRequestLogger(req).warn(
          bootReportFields(body, kind, surface, message, req.headers["user-agent"]),
          `${BOOT_LOG_PREFIX} ${kind}`,
        );
      }
      res.status(204).end();
      return;
    }
    const stack = str("stack");
    const componentStack = str("componentStack");
    const filename = str("filename");
    const errorName = str("errorName");
    const lineno = positiveInteger(body["lineno"]);
    const colno = positiveInteger(body["colno"]);

    const context: Record<string, unknown> = {
      scope: `web.${kind}`,
      surface,
    };
    const url = addressWithoutValues(str("url"));
    if (url !== undefined) context["url"] = url;
    const userAgent = str("userAgent") ?? (typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined);
    if (userAgent !== undefined) context["userAgent"] = userAgent.slice(0, 512);
    if (componentStack !== undefined) context["componentStack"] = componentStack.slice(0, 4000);
    if (filename !== undefined) context["filename"] = filename.slice(0, 2000);
    if (lineno !== undefined) context["lineno"] = lineno;
    if (colno !== undefined) context["colno"] = colno;
    if (errorName !== undefined) context["errorName"] = errorName.slice(0, 128);

    getRequestLogger(req).warn(
      {
        kind,
        surface,
        url,
        filename,
        lineno,
        colno,
        errorName,
        msg: message.slice(0, 200),
      },
      "Client (cabinet) error reported",
    );

    errorReporter.report({
      message: message.slice(0, 2000),
      ...(stack !== undefined ? { stack } : {}),
      context,
    });

    // Best-effort firehose — the SPA never needs to retry or care.
    res.status(204).end();
  });

  return router;
}

/** Log-line prefix for boot reports: `docker logs reiwa | grep client-boot-error`. */
export const BOOT_LOG_PREFIX = "client-boot-error";

const BOOT_KINDS = new Set([
  "boot.error",
  "boot.resource",
  "boot.rejection",
  "boot.timeout",
  "boot.late",
  // A cabinet that mounted, but more than 4 s after navigation start: carries
  // `timings` (below) so the slow phones say where their seconds went.
  "boot.slow",
]);
/** The closed set of `timings` keys boot-guard.js sends, each ms since navigation start. */
const BOOT_TIMING_KEYS = [
  "guard",
  "theme",
  "dom",
  "load",
  "entry",
  "render",
  "mounted",
  "ttfb",
  "html",
  "domInteractive",
  "sessionStart",
  "sessionEnd",
] as const;
const BOOT_STAGES = new Set(["guard", "dom", "load", "entry", "render", "mounted"]);
const BOOT_READY_STATES = new Set(["loading", "interactive", "complete"]);

// A cap for the whole process, on top of the per-address `/api` limiter: a
// broken release must not turn a thousand white screens into a thousand lines
// a second. Over the cap a report is dropped (the browser still gets its 204).
const BOOT_REPORTS_PER_MINUTE = 120;
let bootWindowStart = 0;
let bootWindowCount = 0;

function takeBootReportSlot(now: number = Date.now()): boolean {
  if (now - bootWindowStart >= 60_000) {
    bootWindowStart = now;
    bootWindowCount = 0;
  }
  bootWindowCount += 1;
  return bootWindowCount <= BOOT_REPORTS_PER_MINUTE;
}

/** Test seam: forget the per-minute count. */
export function resetBootReportBudget(): void {
  bootWindowStart = 0;
  bootWindowCount = 0;
}

/** A printable-ASCII, single-line, length-bounded copy of a string. */
function plain(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/tgWebApp[A-Za-z]*=[^\s"')]*/g, "tgWebApp=<redacted>")
    .replace(/[^\x20-\x7E\u0400-\u04FF]/g, " ")
    .trim()
    .slice(0, max);
  return cleaned.length > 0 ? cleaned : undefined;
}

/** `/assets/…`-style names and `name:size:ms` entries: a closed alphabet. */
function nameList(value: unknown, maxItems: number, maxLength: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= maxItems) break;
    if (typeof item === "string" && item.length <= maxLength && /^[\w.\-/:@+]+$/.test(item)) {
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

function boundedInteger(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? Math.min(value, max)
    : undefined;
}

function bootTimings(value: unknown): Record<string, number> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const key of BOOT_TIMING_KEYS) {
    const ms = boundedInteger(source[key], 3_600_000);
    if (ms !== undefined) out[key] = ms;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function bootReportFields(
  body: Record<string, unknown>,
  kind: string,
  surface: string,
  message: string,
  userAgentHeader: unknown,
): Record<string, unknown> {
  const stage = typeof body["stage"] === "string" && BOOT_STAGES.has(body["stage"]) ? body["stage"] : "unknown";
  const readyState =
    typeof body["readyState"] === "string" && BOOT_READY_STATES.has(body["readyState"])
      ? body["readyState"]
      : undefined;
  const fields: Record<string, unknown> = {
    kind,
    surface,
    stage,
    msg: plain(message, 300) ?? kind,
    ua: plain(typeof userAgentHeader === "string" ? userAgentHeader : undefined, 256),
    path: addressWithoutValues(plain(body["url"], 300))?.split("?")[0],
    file: addressWithoutValues(plain(body["filename"], 300))?.split("?")[0],
    line: positiveInteger(body["lineno"]),
    col: positiveInteger(body["colno"]),
    errorName: plain(body["errorName"], 64),
    stack: plain(body["stack"], 2048),
    elapsedMs: boundedInteger(body["elapsedMs"], 3_600_000),
    readyState,
    online: typeof body["online"] === "boolean" ? body["online"] : undefined,
    swControlled: boundedInteger(body["swControlled"], 1),
    esModules: boundedInteger(body["esModules"], 1),
    scripts: nameList(body["scripts"], 12, 100),
    assets: nameList(body["assets"], 40, 140),
    failed: nameList(body["failed"], 10, 140),
    mountedMs: boundedInteger(body["mountedMs"], 3_600_000),
    timings: bootTimings(body["timings"]),
  };
  for (const key of Object.keys(fields)) {
    if (fields[key] === undefined) delete fields[key];
  }
  return fields;
}

/**
 * The page address a report names: its path and the NAMES of its query
 * parameters, never their values, at most 512 characters.
 *
 * A value can be a live credential — a bot sign-in link keeps `signin=<token>`
 * in the address bar until the home page has exchanged it — and this report is
 * logged here, then stored in the panel's audit log and sent to the developer's
 * Telegram. The cabinet bundle already sends the address this way; this holds
 * for a tab still running an older bundle, which sends `pathname + search`
 * whole.
 */
function addressWithoutValues(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw, "http://cabinet.invalid");
  } catch {
    return undefined;
  }
  const names = [...new Set(parsed.searchParams.keys())];
  const address = names.length > 0 ? `${parsed.pathname}?${names.join("&")}` : parsed.pathname;
  return address.slice(0, 512);
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}
