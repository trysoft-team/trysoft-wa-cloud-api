import { AsyncLocalStorage } from 'async_hooks';
import { Request } from 'express';

/**
 * Collects Graph API request bodies for outbound sends that happen while
 * handling a single inbound HTTP webhook request (non-Meta clients).
 */
export interface OutboundSendCollector {
  /** Full Meta `/messages` payloads, in the order each send was triggered. */
  sentBodies: unknown[];
  /**
   * Promises that must settle before the webhook responds: async bot.on
   * handlers and in-flight Graph sends (including fire-and-forget botreply).
   */
  pendingHandlers: Promise<unknown>[];
  /** Wall-clock of last record/track — used by quiescence wait. */
  lastActivityAt: number;
  /** Last chat-history Graph send (text/interactive/media/…) activity. */
  lastChatHistoryActivityAt: number;
  /** Last non-chat Graph send (mark-read / typing) activity. */
  lastOtherActivityAt: number;
  /** In-flight chat-history sends. */
  pendingChatHistoryHandlers: Promise<unknown>[];
  /** In-flight mark-read / typing sends. */
  pendingOtherHandlers: Promise<unknown>[];
  /** True once any chat-history payload was recorded or tracked. */
  sawChatHistory: boolean;
  /** True once any non-chat payload was recorded or tracked. */
  sawOther: boolean;
}

export interface OutboundQuiescenceOptions {
  /**
   * Quiet window after chat-history activity (text, interactive, media, …).
   * Env: TRYSOFT_OUTBOUND_QUIET_MS (default 300).
   */
  quietMs?: number;
  /**
   * Optional hard cap for the chat-history lane (tests / explicit override).
   * Production default is no cap — wait until quiet or the caller disconnects.
   * Env: TRYSOFT_OUTBOUND_MAX_WAIT_MS (unset = unlimited).
   */
  maxWaitMs?: number;
  /**
   * Quiet window after non-chat-history activity (mark-read / typing).
   * Env: TRYSOFT_OUTBOUND_OTHER_QUIET_MS (default 30000 = 30 seconds).
   */
  otherQuietMs?: number;
  /**
   * Hard cap for the non-chat-history lane.
   * Env: TRYSOFT_OUTBOUND_OTHER_MAX_WAIT_MS (default 30000 = 30 seconds).
   */
  otherMaxWaitMs?: number;
  /**
   * When true (default), keep waiting for late chat-history sends even before
   * any have been recorded — until quiet after a send, or the caller aborts
   * (Whatomate HTTP client timeout). Unit tests can set false with short caps.
   */
  holdForChatHistory?: boolean;
  /**
   * Inbound Express request from the caller (Whatomate). When the client
   * disconnects / aborts, chat-history wait ends so we can flush whatever
   * was captured. This is the production "timeout signal".
   */
  req?: Request;
}

export type OutboundRouteHint = {
  to?: unknown;
  type?: unknown;
  status?: unknown;
  typing_indicator?: unknown;
  messaging_product?: unknown;
};

export const outboundSendALS = new AsyncLocalStorage<OutboundSendCollector>();

/**
 * Fallback when a Graph send runs outside the ALS async chain (some callback
 * HTTP clients break async_hooks context) but still belongs to an in-flight
 * non-Meta webhook for that WhatsApp contact (`to` = inbound `from`).
 */
const activeCapturesByWaId = new Map<string, OutboundSendCollector>();

/** Defaults for chat-history capture (Whatomate sent_messages). */
export const DEFAULT_CHAT_HISTORY_QUIET_MS = 300;
/** No built-in chat-history max wait — follow the caller's disconnect instead. */
export const DEFAULT_CHAT_HISTORY_MAX_WAIT_MS: number | null = null;
/** Defaults for mark-read / typing and other non-chat Graph posts. */
export const DEFAULT_OTHER_QUIET_MS = 30_000;
export const DEFAULT_OTHER_MAX_WAIT_MS = 30_000;

export function createOutboundSendCollector(): OutboundSendCollector {
  const now = Date.now();
  return {
    sentBodies: [],
    pendingHandlers: [],
    lastActivityAt: now,
    lastChatHistoryActivityAt: 0,
    lastOtherActivityAt: 0,
    pendingChatHistoryHandlers: [],
    pendingOtherHandlers: [],
    sawChatHistory: false,
    sawOther: false,
  };
}

function touch(collector: OutboundSendCollector): void {
  // Collector is an owned mutable bag — mutate fields in place.
  // eslint-disable-next-line no-param-reassign
  collector.lastActivityAt = Date.now();
}

function touchLane(collector: OutboundSendCollector, chatHistory: boolean): void {
  const now = Date.now();
  /* eslint-disable no-param-reassign -- owned mutable collector bag */
  collector.lastActivityAt = now;
  if (chatHistory) {
    collector.lastChatHistoryActivityAt = now;
    collector.sawChatHistory = true;
  } else {
    collector.lastOtherActivityAt = now;
    collector.sawOther = true;
  }
  /* eslint-enable no-param-reassign */
}

function waIdKey(value: unknown): string {
  return String(value ?? '').replace(/\D/g, '');
}

/**
 * Chat-history Graph posts are anything Whatomate would import into the
 * conversation (text, interactive, media, template, …). Mark-read receipts
 * and typing indicators are "other" — shorter quiet window.
 */
export function isChatHistoryOutboundPayload(body: unknown): boolean {
  if (!body || typeof body !== 'object') {
    return false;
  }
  const payload = body as Record<string, unknown>;
  const typeStr = String(payload.type ?? '').toLowerCase().trim();

  if (typeStr === '' || typeStr === 'typing' || typeStr === 'typing_indicator') {
    return false;
  }
  if (payload.typing_indicator != null && payload.status != null) {
    return false;
  }
  // Real chat types always win (text, interactive, image, …).
  return typeStr.length > 0;
}

/** Bind a collector to one or more contact wa_ids for the lifetime of a client webhook. */
export function beginActiveOutboundCapture(
  contactWaIds: Array<string | number | undefined | null>,
  collector: OutboundSendCollector,
): () => void {
  const keys = [...new Set(
    contactWaIds.map(waIdKey).filter((k) => k.length > 0),
  )];
  keys.forEach((key) => {
    activeCapturesByWaId.set(key, collector);
  });
  return () => {
    keys.forEach((key) => {
      if (activeCapturesByWaId.get(key) === collector) {
        activeCapturesByWaId.delete(key);
      }
    });
  };
}

/** Prefer ALS; fall back to active capture keyed by Graph `to`. */
export function resolveOutboundCollector(
  routeHint?: OutboundRouteHint,
): OutboundSendCollector | undefined {
  const als = outboundSendALS.getStore();
  if (als) {
    return als;
  }
  const key = waIdKey(routeHint?.to);
  if (!key) {
    return undefined;
  }
  return activeCapturesByWaId.get(key);
}

/** Record one outbound Graph payload when a request-scoped collector is active. */
export function recordOutboundSendBody(body: unknown): void {
  const hint = (body && typeof body === 'object')
    ? (body as OutboundRouteHint)
    : undefined;
  const collector = resolveOutboundCollector(hint);
  if (!collector) {
    return;
  }
  collector.sentBodies.push(body);
  touchLane(collector, isChatHistoryOutboundPayload(body));
}

function trackPromise(
  collector: OutboundSendCollector,
  result: Promise<unknown>,
  chatHistory: boolean,
): void {
  touchLane(collector, chatHistory);
  const tracked = result.catch((err) => {
    // Keep collecting other sends; surface via console like existing send errors.
    // eslint-disable-next-line no-console
    console.error(err);
    return undefined;
  });
  collector.pendingHandlers.push(tracked);
  if (chatHistory) {
    collector.pendingChatHistoryHandlers.push(tracked);
  } else {
    collector.pendingOtherHandlers.push(tracked);
  }
}

/** Track an async bot handler / Graph send so the webhook can await it. */
export function trackOutboundHandler(
  result: unknown,
  routeHint?: OutboundRouteHint,
): void {
  const collector = resolveOutboundCollector(routeHint)
    || outboundSendALS.getStore();
  if (!collector) {
    return;
  }
  if (result != null && typeof (result as Promise<unknown>).then === 'function') {
    // Bot.on handlers have no Graph payload — treat as chat-history lane so
    // late sends they schedule are covered by the long window. Graph posts
    // pass the full body as routeHint and are classified from it.
    const chatHistory = routeHint && ('type' in routeHint || 'status' in routeHint)
      ? isChatHistoryOutboundPayload(routeHint)
      : true;
    trackPromise(collector, result as Promise<unknown>, chatHistory);
  }
}

/**
 * Meta Cloud API webhooks typically send X-Hub-Signature-* and a Facebook UA.
 * Non-Meta callers (Node apps, cloud relays) omit those and/or wrap the payload
 * in `whatsapp_webhook_payload`, or opt in via X-Trysoft-Client /
 * X-Trysoft-Return-Sent-Bodies.
 */
export function isMetaWebhookRequest(req: Request): boolean {
  const { headers } = req;

  // Explicit client markers always win.
  if (headers['x-trysoft-return-sent-bodies'] === '1'
    || headers['x-trysoft-return-sent-bodies'] === 'true'
    || typeof headers['x-trysoft-client'] === 'string') {
    return false;
  }

  // Existing "Cloud Server Messages" wrapper = non-Meta relay.
  if (req.body && typeof req.body === 'object' && 'whatsapp_webhook_payload' in req.body) {
    return false;
  }

  if (headers['x-hub-signature-256'] || headers['x-hub-signature']) {
    return true;
  }

  const ua = String(headers['user-agent'] || '').toLowerCase();
  if (ua.includes('facebook')) {
    return true;
  }

  // No Meta fingerprints → treat as an application client.
  return false;
}

/**
 * Await every pending handler/send, then any new ones started while waiting
 * (e.g. Kumushamari botreply: sendText().then(...) without await).
 */
export async function flushOutboundHandlers(
  collector: OutboundSendCollector,
): Promise<void> {
  // Drain in batches: a handler may fire-and-forget a send that only lands
  // in pendingHandlers after the handler promise itself has resolved.
  // Lane arrays mirror the same promises for per-lane quiet checks — dedupe.
  while (
    collector.pendingHandlers.length > 0
    || collector.pendingChatHistoryHandlers.length > 0
    || collector.pendingOtherHandlers.length > 0
  ) {
    const unique = [...new Set([
      ...collector.pendingHandlers.splice(0, collector.pendingHandlers.length),
      ...collector.pendingChatHistoryHandlers.splice(
        0,
        collector.pendingChatHistoryHandlers.length,
      ),
      ...collector.pendingOtherHandlers.splice(0, collector.pendingOtherHandlers.length),
    ])];
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(unique);
  }
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw === '') {
    return fallback;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function laneQuiet(
  pending: Promise<unknown>[],
  lastActivityAt: number,
  quietMs: number,
  elapsed: number,
  maxWaitMs: number | null,
  saw: boolean,
  vacuousOk: boolean,
): boolean {
  if (!saw) {
    return vacuousOk;
  }
  if (maxWaitMs != null && elapsed >= maxWaitMs) {
    return true;
  }
  const idleFor = Date.now() - lastActivityAt;
  return pending.length === 0 && idleFor >= quietMs;
}

/** True when the calling HTTP client (e.g. Whatomate) has given up. */
export function isCallerTimedOut(req?: Request): boolean {
  if (!req) {
    return false;
  }
  if (req.aborted) {
    return true;
  }
  const { socket } = req;
  if (socket && (socket.destroyed || !socket.writable)) {
    return true;
  }
  return false;
}

/**
 * Optional chat-history max wait: explicit option, else env if set, else none
 * (unlimited — follow caller disconnect).
 */
function resolveChatMaxWaitMs(options?: OutboundQuiescenceOptions): number | null {
  if (options?.maxWaitMs != null) {
    return options.maxWaitMs;
  }
  const raw = process.env.TRYSOFT_OUTBOUND_MAX_WAIT_MS;
  if (raw == null || raw === '') {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * After the bot handler returns, keep the client webhook open until outbound
 * activity goes quiet. Chat-history Graph posts have no built-in max wait —
 * Trysoft follows the caller's timeout (HTTP disconnect from Whatomate).
 * Mark-read / typing use a 30s quiet + max window.
 *
 * Env:
 *   TRYSOFT_OUTBOUND_QUIET_MS (default 300)
 *   TRYSOFT_OUTBOUND_MAX_WAIT_MS (optional; unset = unlimited for chat-history)
 *   TRYSOFT_OUTBOUND_OTHER_QUIET_MS (default 30000)
 *   TRYSOFT_OUTBOUND_OTHER_MAX_WAIT_MS (default 30000)
 */
export async function waitForOutboundQuiescence(
  collector: OutboundSendCollector,
  options?: OutboundQuiescenceOptions,
): Promise<void> {
  const chatQuietMs = options?.quietMs
    ?? envInt('TRYSOFT_OUTBOUND_QUIET_MS', DEFAULT_CHAT_HISTORY_QUIET_MS);
  const chatMaxWaitMs = resolveChatMaxWaitMs(options);
  const otherQuietMs = options?.otherQuietMs
    ?? envInt('TRYSOFT_OUTBOUND_OTHER_QUIET_MS', DEFAULT_OTHER_QUIET_MS);
  const otherMaxWaitMs = options?.otherMaxWaitMs
    ?? envInt('TRYSOFT_OUTBOUND_OTHER_MAX_WAIT_MS', DEFAULT_OTHER_MAX_WAIT_MS);
  const holdForChatHistory = options?.holdForChatHistory !== false;
  const req = options?.req;

  const started = Date.now();
  touch(collector);

  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (isCallerTimedOut(req)) {
      break;
    }

    // eslint-disable-next-line no-await-in-loop
    await flushOutboundHandlers(collector);
    const elapsed = Date.now() - started;

    const chatOk = laneQuiet(
      collector.pendingChatHistoryHandlers,
      collector.lastChatHistoryActivityAt,
      chatQuietMs,
      elapsed,
      chatMaxWaitMs,
      collector.sawChatHistory,
      // Vacuous only when not holding for late chat-history capture.
      !holdForChatHistory,
    );
    const otherOk = laneQuiet(
      collector.pendingOtherHandlers,
      collector.lastOtherActivityAt,
      otherQuietMs,
      elapsed,
      otherMaxWaitMs,
      collector.sawOther,
      true,
    );

    if (chatOk && otherOk) {
      return;
    }

    // Safety: only stop on caps after those caps have actually elapsed
    // (do not treat "no activity yet" as expired — that would drop late sends).
    const otherExpired = elapsed >= otherMaxWaitMs;
    const chatExpired = chatMaxWaitMs != null && elapsed >= chatMaxWaitMs;
    if (chatMaxWaitMs != null && chatExpired && otherExpired) {
      break;
    }

    // eslint-disable-next-line no-await-in-loop
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  await flushOutboundHandlers(collector);
}

/** Test helper — clear active capture map between cases. */
export function resetActiveOutboundCapturesForTests(): void {
  activeCapturesByWaId.clear();
}
