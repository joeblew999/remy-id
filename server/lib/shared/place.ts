// Where a session started, so /account can answer "was that me?" (plans/remy-sport-on-remy-id.md,
// gap 2; ported from Remy Sport's devices page).
//
// An IP address cannot answer that question: `103.214.20.169` means nothing to a person, while
// "Bangkok, Thailand · AIS Fibre" is either obviously them or obviously not. Cloudflare's edge has
// already resolved the city, region, country and network (`request.cf`) for every request, so this
// costs no lookup, no geo-IP database and no third party.
//
// Captured once, when the session is created: the question is where it was *started*, and looking
// the IP up later would answer a different one. Only these four parts are kept: no latitude or
// longitude, no postal code, nothing finer than a city. The IP itself stays as Better Auth already
// stores it (session.ipAddress).
//
// A place is only taken from a request that crossed Cloudflare's edge. Local dev runs in workerd,
// whose `request.cf` is a stand-in (miniflare's cached copy of the dev machine's place, or its
// built-in Austin, Texas fallback), and the client there is a loopback address. A row with no place
// beats a row with an invented one.
//
// No zod here: /account shows placeLabel() in the browser, and a schema library would ride along
// into its bundle for four `request.cf` keys (tests/layers.test.ts holds pages to that).

/** The place columns on the session table (Better Auth additionalFields in src/auth.ts). */
export const PLACE_FIELDS = ["city", "region", "country", "network"] as const;
export type PlaceField = (typeof PLACE_FIELDS)[number];

/**
 * Where a session started, as Cloudflare named it. `country` is an ISO 3166-1 alpha-2 code ("TH");
 * Cloudflare also sends "XX" (no country known) and "T1" (Tor). `network` is the network's name
 * (`asOrganization`, "AIS Fibre"), which a person recognises where an AS number means nothing.
 */
export type SessionPlace = Partial<Record<PlaceField, string>>;

/** The same parts as a session row returns them: a column with no value comes back null. */
export type StoredPlace = Partial<Record<PlaceField, string | null | undefined>>;

/** Longest value kept per part; Cloudflare's names are far shorter, this only bounds a surprise. */
const MAX_PART_LENGTH = 100;

/** Same test Void uses for the client IP: a loopback address never crossed the edge. */
const LOOPBACK_IP = /^(127\.|::1$|::ffff:127\.)/;

function textPart(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  let cleaned = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += ch;
    }
  }
  const trimmed = cleaned.trim().slice(0, MAX_PART_LENGTH).trim();
  return trimmed || undefined;
}

/**
 * The place parts of a `request.cf` object, read by checking: a part that is missing, empty or not
 * text is left out, and anything else on `cf` (latitude, longitude, postal code, ...) is ignored.
 */
export function placeFromCf(cf: unknown): SessionPlace {
  if (typeof cf !== "object" || cf === null || Array.isArray(cf)) {
    return {};
  }
  // The four `request.cf` keys read, each checked as text; `network` is Cloudflare's asOrganization.
  const parts: Record<PlaceField, string | undefined> = {
    city: textPart("city" in cf ? cf.city : undefined),
    region: textPart("region" in cf ? cf.region : undefined),
    country: textPart("country" in cf ? cf.country : undefined),
    network: textPart("asOrganization" in cf ? cf.asOrganization : undefined),
  };
  const place: SessionPlace = {};
  for (const field of PLACE_FIELDS) {
    const value = parts[field];
    if (value) {
      place[field] = value;
    }
  }
  return place;
}

/**
 * Where this request came from, if Cloudflare's edge said so: `request.cf` present and a client
 * address (`cf-connecting-ip`) that is not loopback. Anything else, including local dev and a
 * request built without `cf` (the CLI, db:generate, most tests), is no place at all.
 */
export function requestPlace(request: Request | null | undefined): SessionPlace {
  if (!request || !("cf" in request)) {
    return {};
  }
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  if (!ip || LOOPBACK_IP.test(ip)) {
    return {};
  }
  return placeFromCf(request.cf);
}

/**
 * The `databaseHooks.session.create.before` hook: adds the place to the new session row. With no
 * place it leaves the row as Better Auth built it, so those columns stay NULL.
 */
export function sessionPlaceHook(place: SessionPlace) {
  return async <S extends Record<string, unknown>>(session: S): Promise<{ data: S } | void> => {
    if (Object.keys(place).length === 0) {
      return;
    }
    return { data: { ...session, ...place } };
  };
}

/** Cloudflare's "T1": the request came through Tor, which has no country. */
const TOR = "T1";
/** Cloudflare's "XX": no country known. Said by leaving the country out. */
const NO_COUNTRY = "XX";

/**
 * A country's name in the reader's language ("TH" → "Thailand"). A code Intl does not know comes
 * back as the code itself: shown as Cloudflare gave it rather than guessed at.
 */
export function countryName(
  code: string | null | undefined,
  locale?: string,
  /** "Tor network" in the page's language (Intl has no name for Cloudflare's T1). */
  torName = "Tor network",
): string | null {
  const c = code?.trim().toUpperCase();
  if (!c || c === NO_COUNTRY) {
    return null;
  }
  if (c === TOR) {
    return torName;
  }
  try {
    return new Intl.DisplayNames(locale ? [locale] : undefined, { type: "region" }).of(c) ?? c;
  } catch {
    return c;
  }
}

/**
 * Where a session started, as a person would say it: "Bangkok, Thailand · AIS Fibre". The region
 * shows when it adds something ("Si Racha, Chon Buri, Thailand"; not "Bangkok, Bangkok"). Every
 * part is optional and any part is worth showing: a country alone still rules things in or out.
 * Null when nothing is known, so the caller can say so instead of rendering an empty line.
 */
export function placeLabel(
  place: StoredPlace | null | undefined,
  locale?: string,
  torName?: string,
): string | null {
  if (!place) {
    return null;
  }
  const city = textPart(place.city);
  const region = textPart(place.region);
  const where = [
    city,
    region && region.toLowerCase() !== city?.toLowerCase() ? region : undefined,
    countryName(place.country, locale, torName),
  ].filter(Boolean);
  const network = textPart(place.network);
  const parts = [where.join(", "), network].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}
