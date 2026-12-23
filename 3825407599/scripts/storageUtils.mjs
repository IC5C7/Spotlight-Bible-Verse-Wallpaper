const DEFAULT_STORAGE_LIMITS = Object.freeze({
  bookmark: 50,
  note: 50,
  history: 50,
});

const MIN_STORAGE_LIMIT = 5;
const MAX_STORAGE_LIMIT = 500;
export const STORAGE_LIMITS_SCHEMA_VERSION = 2;

/**
 * Normalize persisted storage limits so corrupted or legacy preferences never
 * disable the retention rules or produce an unbounded collection.
 */
export function normalizeStorageLimits(value) {
  const source =
    value && typeof value === "object" && !Array.isArray(value) ? value : {};

  const normalizeLimit = (candidate, fallback) => {
    if (candidate === null || candidate === undefined || candidate === "") {
      return fallback;
    }
    const numeric = Number(candidate);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.min(
      MAX_STORAGE_LIMIT,
      Math.max(MIN_STORAGE_LIMIT, Math.trunc(numeric)),
    );
  };

  return {
    bookmark: normalizeLimit(source.bookmark, DEFAULT_STORAGE_LIMITS.bookmark),
    note: normalizeLimit(source.note, DEFAULT_STORAGE_LIMITS.note),
    history: normalizeLimit(source.history, DEFAULT_STORAGE_LIMITS.history),
  };
}

/**
 * Upgrade the previous app default (30 history entries) to 50 exactly once.
 * Explicit limits written by this schema version are always preserved.
 */
export function migrateStorageLimits(value, schemaVersion = 0) {
  const source =
    value && typeof value === "object" && !Array.isArray(value)
      ? { ...value }
      : {};
  const currentVersion = Number(schemaVersion);

  if (
    (!Number.isFinite(currentVersion) || currentVersion < STORAGE_LIMITS_SCHEMA_VERSION) &&
    Number(source.history) === 30
  ) {
    source.history = 50;
  }

  return normalizeStorageLimits(source);
}

export function isVerseStorageKey(value) {
  return (
    typeof value === "string" &&
    /^(?:[A-Z0-9]{3}|[가-힣]+)\d{1,3}:\d{1,3}(?:-\d{1,3})?$/.test(value)
  );
}

/** Keep first occurrence and preserve input order. */
export function normalizeVerseKeyList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const normalized = [];
  for (const key of value) {
    if (!isVerseStorageKey(key) || seen.has(key)) continue;
    seen.add(key);
    normalized.push(key);
  }
  return normalized;
}

/** History is stored newest-first, so overflow is removed from the tail. */
export function normalizeRecentHistory(value, maxItems = 50) {
  const limit = normalizeStorageLimits({ history: maxItems }).history;
  return normalizeVerseKeyList(value).slice(0, limit);
}

/** Bookmarks are stored oldest-first, so overflow is removed from the head. */
export function normalizeRecentBookmarks(value, maxItems = 50) {
  const limit = normalizeStorageLimits({ bookmark: maxItems }).bookmark;
  const keys = normalizeVerseKeyList(value);
  return keys.slice(Math.max(0, keys.length - limit));
}

/** Notes are insertion-ordered oldest-first; updating a note should move it last. */
export function normalizeStoredNotes(value, maxItems = 50) {
  const limit = normalizeStorageLimits({ note: maxItems }).note;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};

  const entries = Object.entries(value).filter(
    ([key, note]) =>
      isVerseStorageKey(key) && typeof note === "string" && note.trim() !== "",
  );
  return Object.fromEntries(entries.slice(Math.max(0, entries.length - limit)));
}

/** Add a key to the front of a newest-first history without duplicating it. */
export function promoteHistoryKey(value, key, maxItems = 50) {
  if (!isVerseStorageKey(key)) return normalizeRecentHistory(value, maxItems);
  return normalizeRecentHistory(
    [key, ...normalizeVerseKeyList(value).filter((item) => item !== key)],
    maxItems,
  );
}
