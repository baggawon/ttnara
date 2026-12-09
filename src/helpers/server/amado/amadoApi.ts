import "server-only";
import type { AmadoEvent } from "@/helpers/server/amado/types";

// Amado's public website API, served through CloudFront. These are the
// playamado.com site's own unsigned endpoints (no auth). Never point this at a
// raw Lambda / API Gateway URL: Amado blocks requests that skip CloudFront.
// The override exists only for a future versioned/subscription API.
const AMADO_API_BASE = (
  process.env.AMADO_API_BASE ?? "https://api.playamado.com"
).replace(/\/$/, "");
// The server reads language only from the `lang` query param (default "en").
const AMADO_LANG = "ko";

const CACHE_TTL_MS = Number(process.env.AMADO_CACHE_TTL_MS ?? 10 * 60 * 1000);
// Floor for forced (admin 새로고침) refreshes. A force bypasses the normal TTL
// but still serves the cached snapshot when it's younger than this, so manual
// refreshes can't hammer the upstream — enforced here (not just in the UI) so
// it holds across admins, tabs, and reloads.
export const AMADO_FORCE_COOLDOWN_MS = Number(
  process.env.AMADO_FORCE_COOLDOWN_MS ?? 5 * 60 * 1000
);
const REQUEST_TIMEOUT_MS = 10_000;
// `limit` counts events, not markets; 100 is the upstream max.
const MARKETS_PAGE_LIMIT = 100;
// Safety bound on cursor paging — ~3 pages cover the full list today.
const MARKETS_MAX_PAGES = 20;

// --- Raw upstream shapes (what the Amado API returns) ---
interface RawAmadoEvent {
  id: string;
  title?: string;
  titleI18n?: Record<string, string>;
  imageUrl?: string | null;
  visible?: string; // "Y" | "N"
  taxonIds?: string[];
  // PENDING | OPEN | HALTED | CLOSED | RESOLVED | SETTLED | EXPIRED |
  // CANCELLED | DELETED
  displayStatus?: string;
}

interface RawTaxon {
  id: string;
  name: string;
  isDeleted?: boolean;
}

interface RawMarket {
  id: string;
  eventId: string;
  settlementAt?: string | null;
  tradingEndDate?: string | null;
  totalVolume?: number | null;
}

interface MarketsPage {
  items?: RawMarket[];
  nextCursor?: string | null;
  hasMore?: boolean;
}

const amadoFetch = async <T>(
  path: string,
  params: Record<string, string> = {}
): Promise<T> => {
  const qs = new URLSearchParams({ lang: AMADO_LANG, ...params });
  const url = `${AMADO_API_BASE}/${path.replace(/^\//, "")}?${qs.toString()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      cache: "no-store",
    });
    if (!res.ok) {
      throw new Error(`Amado ${path} → HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
};

// Markets paginate by an opaque cursor (passed back unchanged; URLSearchParams
// encodes it). One event's markets can span two pages, so group across all
// pages by parent event. This map is also the "live on playamado.com" set: the
// site draws event cards only from /markets items.
const fetchMarketsByEvent = async (): Promise<Map<string, RawMarket[]>> => {
  const byEvent = new Map<string, RawMarket[]>();
  let cursor: string | null = null;
  for (let page = 0; page < MARKETS_MAX_PAGES; page++) {
    const params: Record<string, string> = {
      limit: String(MARKETS_PAGE_LIMIT),
    };
    if (cursor) params.cursor = cursor;
    const data = await amadoFetch<MarketsPage>("markets", params);
    for (const m of data.items ?? []) {
      if (!m.eventId) continue;
      const arr = byEvent.get(m.eventId) ?? [];
      arr.push(m);
      byEvent.set(m.eventId, arr);
    }
    if (!data.hasMore || !data.nextCursor) return byEvent;
    cursor = data.nextCursor;
  }
  // Ran out of pages before hasMore=false: the live set would be partial and
  // real events would silently disappear. Fail loudly instead.
  throw new Error(`Amado markets: more than ${MARKETS_MAX_PAGES} pages`);
};

const mapStatus = (raw: string | undefined): AmadoEvent["status"] => {
  switch ((raw ?? "").toUpperCase()) {
    case "CLOSED":
    case "EXPIRED":
    case "CANCELLED":
    case "DELETED":
      return "closed";
    case "RESOLVED":
    case "SETTLED":
      return "resolved";
    // OPEN, HALTED, PENDING (and anything new) read as open.
    default:
      return "open";
  }
};

// The event's "moment of truth" is the latest settlementAt across its markets,
// falling back to the latest tradingEndDate when no market has a settlement
// date. Volume is the sum across markets, in AMDC. ISO-8601 UTC strings compare
// correctly lexically.
const aggregateMarkets = (
  markets: RawMarket[] | undefined
): Pick<AmadoEvent, "moment_of_truth" | "volume_amdc"> => {
  if (!markets || markets.length === 0) {
    return { moment_of_truth: null, volume_amdc: null };
  }
  let latestSettlement: string | null = null;
  let latestTradingEnd: string | null = null;
  let volume = 0;
  let hasVolume = false;
  for (const m of markets) {
    if (
      m.settlementAt &&
      (!latestSettlement || m.settlementAt > latestSettlement)
    ) {
      latestSettlement = m.settlementAt;
    }
    if (
      m.tradingEndDate &&
      (!latestTradingEnd || m.tradingEndDate > latestTradingEnd)
    ) {
      latestTradingEnd = m.tradingEndDate;
    }
    if (typeof m.totalVolume === "number") {
      volume += m.totalVolume;
      hasVolume = true;
    }
  }
  return {
    moment_of_truth: latestSettlement ?? latestTradingEnd,
    volume_amdc: hasVolume ? volume : null,
  };
};

const buildEvents = async (): Promise<AmadoEvent[]> => {
  const [rawEvents, rawTaxons, marketsByEvent] = await Promise.all([
    amadoFetch<RawAmadoEvent[]>("markets/events"),
    // visibleOnly drops categories that are turned off or auto-hidden.
    amadoFetch<RawTaxon[]>("markets/taxons", { visibleOnly: "true" }),
    fetchMarketsByEvent(),
  ]);

  const taxonName = new Map<string, string>();
  for (const t of rawTaxons ?? []) {
    if (t.isDeleted) continue;
    taxonName.set(t.id, t.name);
  }

  return (
    (rawEvents ?? [])
      // Same rule as the playamado.com home page: an event is live only if it
      // has markets. /markets/events also returns market-less PENDING events
      // the site never shows.
      .filter((e) => marketsByEvent.has(e.id))
      .filter((e) => (e.visible ?? "Y") !== "N")
      .map((e) => {
        const category =
          (e.taxonIds ?? [])
            .map((id) => taxonName.get(id))
            .find((n): n is string => !!n) ?? "기타";
        return {
          id: e.id,
          title: e.titleI18n?.ko ?? e.title ?? "",
          category,
          thumbnail_url: e.imageUrl ?? null,
          detail_url: `https://playamado.com/events/${e.id}`,
          status: mapStatus(e.displayStatus),
          ...aggregateMarkets(marketsByEvent.get(e.id)),
        } satisfies AmadoEvent;
      })
  );
};

interface CacheEntry {
  data: AmadoEvent[];
  fetchedAt: number;
}
let cache: CacheEntry | null = null;
let inflight: Promise<AmadoEvent[]> | null = null;

// Live event list, cached in-process. Normal reads refetch after CACHE_TTL_MS;
// `force` (admin 새로고침) refetches immediately, bounded only by the shorter
// AMADO_FORCE_COOLDOWN_MS. Concurrent callers share one refresh; a transient
// upstream failure serves the last-good snapshot rather than throwing; on a
// cold miss it throws and the caller shows an empty list.
export const getAmadoEvents = async (force = false): Promise<AmadoEvent[]> => {
  const ttl = force ? AMADO_FORCE_COOLDOWN_MS : CACHE_TTL_MS;
  if (cache && Date.now() - cache.fetchedAt < ttl) {
    return cache.data;
  }
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const data = await buildEvents();
      cache = { data, fetchedAt: Date.now() };
      return data;
    } catch (err) {
      if (cache) return cache.data;
      throw err;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
};

// Epoch ms of the last successful upstream pull, or null if the cache is cold.
// This is the real freshness signal — it only moves when the upstream is
// actually re-fetched, so it also anchors the manual-refresh cooldown
// (next force allowed at fetchedAt + AMADO_FORCE_COOLDOWN_MS).
export const getAmadoEventsFetchedAt = (): number | null =>
  cache?.fetchedAt ?? null;
