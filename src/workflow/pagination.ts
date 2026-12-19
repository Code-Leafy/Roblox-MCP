// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Opaque pagination cursors + page slicing with honest totalCount/truncated.
//
// Pure: no I/O. Cursor format is base64url(JSON) of { "v": 1, "offset": n }.
// All failures are typed PaginationError instances (never raw TypeErrors /
// URIErrors): invalid base64url, non-canonical encoding, non-JSON, wrong
// shape, unsupported version, invalid offset, invalid limit.
//
// Page semantics (given items, total, cursor, limit):
//   - offset comes from the cursor (default 0); limit is clamped to maxLimit.
//   - items returned are items.slice(offset, offset + limit).
//   - totalCount = max(declaredTotal, items.length) (never under-reports data
//     we actually hold; declaredTotal defaults to items.length).
//   - truncated = more items remain beyond this page, either in `items` or
//     per the declared total.
//   - upstreamTruncated = declaredTotal > items.length (the supplied list is
//     itself only a prefix of the known total).
//   - nextCursor = cursor for the next in-list page, or null when the end of
//     `items` is reached (limit 0 also yields null to avoid a same-offset loop).
//
// Erasable TypeScript only.

export const CURSOR_VERSION = 1;
export const DEFAULT_MAX_LIMIT = 200;
const MAX_CURSOR_LENGTH = 512;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export type PaginationErrorCode =
  | "invalid_cursor"
  | "unsupported_cursor_version"
  | "invalid_offset"
  | "invalid_limit"
  | "invalid_input";

export class PaginationError extends Error {
  code: PaginationErrorCode;
  constructor(code: PaginationErrorCode, message: string) {
    super(message);
    this.name = "PaginationError";
    this.code = code;
  }
}

export interface DecodedCursor {
  version: number;
  offset: number;
}

export type CursorDecodeResult =
  | { ok: true; cursor: DecodedCursor }
  | { ok: false; code: PaginationErrorCode; message: string };

function isValidOffset(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** Encode an offset as an opaque cursor. Throws PaginationError. */
export function encodeCursor(offset: number): string {
  if (!isValidOffset(offset)) {
    throw new PaginationError("invalid_offset", "cursor offset must be a non-negative safe integer");
  }
  const payload = JSON.stringify({ v: CURSOR_VERSION, offset });
  return Buffer.from(payload, "utf8").toString("base64url");
}

/** Decode a cursor without throwing: returns a typed result. */
export function tryDecodeCursor(cursor: unknown): CursorDecodeResult {
  const fail = (code: PaginationErrorCode, message: string): CursorDecodeResult => ({
    ok: false,
    code,
    message,
  });

  if (typeof cursor !== "string" || cursor.length === 0) {
    return fail("invalid_cursor", "cursor must be a non-empty string");
  }
  if (cursor.length > MAX_CURSOR_LENGTH) {
    return fail("invalid_cursor", "cursor is too long");
  }
  if (!BASE64URL_RE.test(cursor)) {
    return fail("invalid_cursor", "cursor is not valid base64url");
  }

  let bytes: Buffer;
  try {
    bytes = Buffer.from(cursor, "base64url");
  } catch {
    return fail("invalid_cursor", "cursor could not be decoded");
  }
  // Reject non-canonical encodings (e.g. trailing bits, padding variants).
  if (bytes.length === 0 || bytes.toString("base64url") !== cursor) {
    return fail("invalid_cursor", "cursor is not canonical base64url");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return fail("invalid_cursor", "cursor payload is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return fail("invalid_cursor", "cursor payload must be a JSON object");
  }
  const rec = parsed as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length !== 2 || !("v" in rec) || !("offset" in rec)) {
    return fail("invalid_cursor", "cursor payload has unexpected fields");
  }
  if (rec.v !== CURSOR_VERSION) {
    return fail("unsupported_cursor_version", `unsupported cursor version: ${String(rec.v)}`);
  }
  if (!isValidOffset(rec.offset)) {
    return fail("invalid_cursor", "cursor offset must be a non-negative safe integer");
  }
  return { ok: true, cursor: { version: CURSOR_VERSION, offset: rec.offset } };
}

/** Decode a cursor. Throws PaginationError with a stable `code`. */
export function decodeCursor(cursor: unknown): DecodedCursor {
  const res = tryDecodeCursor(cursor);
  if (!res.ok) throw new PaginationError(res.code, res.message);
  return res.cursor;
}

export interface PaginateInput<T> {
  items: readonly T[];
  /** Overall total known to the data source (defaults to items.length). */
  total?: number;
  /** Opaque cursor from a previous page (or null/undefined for the first page). */
  cursor?: string | null;
  limit: number;
  /** Upper bound applied to `limit` (default 200). */
  maxLimit?: number;
}

export interface Page<T> {
  items: T[];
  totalCount: number;
  truncated: boolean;
  nextCursor: string | null;
  /** Additive: true when the supplied items list is shorter than `totalCount`. */
  upstreamTruncated: boolean;
  offset: number;
  limit: number;
  returnedCount: number;
}

/**
 * Slice a page from `items` with cursor/limit validation and honest totals.
 * Throws PaginationError for invalid input/cursor/limit.
 */
export function paginate<T>(input: PaginateInput<T>): Page<T> {
  if (typeof input !== "object" || input === null) {
    throw new PaginationError("invalid_input", "paginate input must be an object");
  }
  if (!Array.isArray(input.items)) {
    throw new PaginationError("invalid_input", "items must be an array");
  }
  const maxLimitRaw = input.maxLimit === undefined ? DEFAULT_MAX_LIMIT : input.maxLimit;
  if (!isValidOffset(maxLimitRaw)) {
    throw new PaginationError("invalid_limit", "maxLimit must be a non-negative safe integer");
  }
  const maxLimit = maxLimitRaw;
  if (!isValidOffset(input.limit)) {
    throw new PaginationError("invalid_limit", "limit must be a non-negative safe integer");
  }
  const effectiveLimit = Math.min(input.limit, maxLimit);

  let declaredTotal: number;
  if (input.total === undefined) {
    declaredTotal = input.items.length;
  } else if (isValidOffset(input.total)) {
    declaredTotal = input.total;
  } else {
    throw new PaginationError("invalid_input", "total must be a non-negative safe integer");
  }

  let offset = 0;
  if (input.cursor !== undefined && input.cursor !== null) {
    offset = decodeCursor(input.cursor).offset;
  }

  const items = input.items;
  const pageItems = effectiveLimit === 0 ? [] : Array.from(items.slice(offset, offset + effectiveLimit));
  const consumed = offset + pageItems.length;
  const totalCount = Math.max(declaredTotal, items.length);
  const hasMoreItems = consumed < items.length;
  const hasMoreTotal = consumed < totalCount;
  const truncated = hasMoreItems || hasMoreTotal;
  const upstreamTruncated = declaredTotal > items.length;
  const nextCursor = hasMoreItems && effectiveLimit > 0 ? encodeCursor(consumed) : null;

  return {
    items: pageItems,
    totalCount,
    truncated,
    nextCursor,
    upstreamTruncated,
    offset,
    limit: effectiveLimit,
    returnedCount: pageItems.length,
  };
}
