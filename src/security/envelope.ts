// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Untrusted-data envelopes for game-sourced values.
 *
 * Anything that originates inside the Roblox client (executor job results,
 * decompiled source, console output, instance properties, remote payloads)
 * is untrusted data: a malicious game can put prompt-injection text in any of
 * those strings. We wrap such strings in a small typed envelope:
 *
 *   { trusted: false, source: "game", publisher, data }
 *
 * so the model (and downstream consumers) can see provenance before acting
 * on the content. Server-authored strings (errors, hints, warnings, caveats)
 * are NOT envelopes: they come from this process and stay plain strings.
 *
 * The envelope is additive: `data` holds the original value unchanged.
 */

export type UntrustedSource = "game" | "client" | "web" | "host";

export interface UntrustedEnvelope<T = unknown> {
  trusted: false;
  source: UntrustedSource;
  publisher: string;
  data: T;
}

/** Build an untrusted-data envelope around `data`. */
export function wrapUntrusted<T>(data: T, publisher: string, source: UntrustedSource = "game"): UntrustedEnvelope<T> {
  return { trusted: false, source, publisher: typeof publisher === "string" && publisher.length > 0 ? publisher : "unknown", data };
}

/** Alias: make an envelope. */
export const makeEnvelope = wrapUntrusted;

/** Wrap a single string when it is a plain string; leave everything else untouched. */
export function wrapGameString<T>(value: T, publisher: string, source: UntrustedSource = "game"): T | UntrustedEnvelope<T> {
  if (typeof value !== "string") return value;
  return wrapUntrusted(value, publisher, source);
}

/** Type guard for an envelope produced by this module. */
export function isUntrustedEnvelope(value: unknown): value is UntrustedEnvelope {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return r.trusted === false && typeof r.source === "string" && typeof r.publisher === "string" && "data" in r;
}

/** Alias kept short for call sites. */
export const isEnvelope = isUntrustedEnvelope;

/** Unwrap an envelope back to its data (non-envelopes pass through). */
export function unwrapUntrusted<T>(value: T | UntrustedEnvelope<T>): T {
  return isUntrustedEnvelope(value) ? (value.data as T) : (value as T);
}

/**
 * MB-16: deep-wrap every game-derived string leaf. Plain strings become
 * envelopes; arrays and plain objects are rebuilt recursively so string
 * leaves at any depth (table returns, arrays of rows, nested payloads) carry
 * provenance. Existing envelopes, numbers, booleans, null, and undefined pass
 * through unchanged. Pure and cycle-free input is assumed (JSON-like data).
 */
export function wrapGameValue(value: unknown, publisher: string, source: UntrustedSource = "game"): unknown {
  if (typeof value === "string") return wrapUntrusted(value, publisher, source);
  if (Array.isArray(value)) return value.map((item) => wrapGameValue(item, publisher, source));
  if (value !== null && typeof value === "object") {
    if (isUntrustedEnvelope(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = wrapGameValue(v, publisher, source);
    }
    return out;
  }
  return value;
}

/** Inverse of wrapGameValue: strip envelopes recursively (plain values pass through). */
export function unwrapDeep<T>(value: T): T {
  if (isUntrustedEnvelope(value)) return unwrapDeep(value.data as T);
  if (Array.isArray(value)) return value.map((item) => unwrapDeep(item)) as unknown as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = unwrapDeep(v);
    return out as T;
  }
  return value;
}

/**
 * Return a copy of `body` with its `value` (the game-sourced payload) wrapped
 * as untrusted data. A top-level plain string becomes a single envelope (the
 * historical shape); tables/arrays have every string leaf wrapped at any
 * depth (MB-16). Non-string scalars, null/undefined, and already-enveloped
 * values are left untouched, so `{ok,value}` stays stable (no string-vs-table
 * shape flip, null image payloads stay null). Only `value` is touched:
 * server-authored fields such as `ok`, `error`, `hint`, `warnings`, `caveat`,
 * and `logs` keep their contracts.
 */
export function wrapGameResultBody(body: Record<string, unknown>, publisher: string): Record<string, unknown> {
  if (!("value" in body)) return body;
  const v = body.value;
  if (typeof v === "string") {
    if (isUntrustedEnvelope(v)) return body;
    return { ...body, value: wrapUntrusted(v, publisher, "game") };
  }
  if (v === null || v === undefined) return body;
  if (typeof v === "object") {
    if (isUntrustedEnvelope(v)) return body;
    return { ...body, value: wrapGameValue(v, publisher, "game") };
  }
  return body;
}
