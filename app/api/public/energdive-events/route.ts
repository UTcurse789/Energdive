import { NextResponse } from "next/server";

const STRAPI_BASE = process.env.NEXT_PUBLIC_STRAPI_URL || "https://cms.energdive.com";
const STRAPI_TOKEN = process.env.STRAPI_API_TOKEN;

type LooseRecord = Record<string, unknown>;

function value(record: LooseRecord | undefined, ...keys: string[]) {
  for (const key of keys) {
    const candidate = record?.[key];
    if (candidate !== undefined && candidate !== null && candidate !== "") return candidate;
  }
  return undefined;
}

function unwrap(record: unknown): LooseRecord | undefined {
  if (!record || typeof record !== "object") return undefined;
  const entry = record as LooseRecord;
  return entry.attributes && typeof entry.attributes === "object"
    ? { ...entry.attributes as LooseRecord, id: entry.id, documentId: entry.documentId }
    : entry;
}

function relatedEntries(value: unknown): LooseRecord[] {
  if (Array.isArray(value)) return value.map(unwrap).filter((item): item is LooseRecord => Boolean(item));
  if (value && typeof value === "object" && "data" in value) {
    const data = (value as LooseRecord).data;
    return relatedEntries(data);
  }
  const entry = unwrap(value);
  return entry ? [entry] : [];
}

function text(value: unknown) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .flatMap((block) => {
      const children = block && typeof block === "object" ? (block as LooseRecord).children : undefined;
      return Array.isArray(children) ? children : [];
    })
    .map((child) => child && typeof child === "object" ? String((child as LooseRecord).text || "") : "")
    .join(" ")
    .trim();
}

function idOf(record: LooseRecord) {
  return String(value(record, "documentId", "id") || "");
}

function dateParts(dateValue: unknown) {
  const raw = String(dateValue || "").trim();
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return {
      day: String(parsed.getDate()).padStart(2, "0"),
      month: parsed.toLocaleString("en-US", { month: "short" }).toUpperCase(),
      year: String(parsed.getFullYear()),
    };
  }

  const match = raw.match(/(\d{1,2}).*?([A-Za-z]{3,9}).*?(\d{4})/);
  return match
    ? { day: match[1].padStart(2, "0"), month: match[2].slice(0, 3).toUpperCase(), year: match[3] }
    : { day: "--", month: "TBA", year: "" };
}

function mediaUrl(media: unknown) {
  const file = relatedEntries(media)[0];
  const rawUrl = value(file, "url");
  if (typeof rawUrl !== "string" || !rawUrl) return "";
  return rawUrl.startsWith("http") ? rawUrl : `${STRAPI_BASE}${rawUrl}`;
}

export async function GET() {
  try {
    const headers = STRAPI_TOKEN ? { Authorization: `Bearer ${STRAPI_TOKEN}` } : undefined;
    const [seriesResponse, eventsResponse] = await Promise.all([
      fetch(`${STRAPI_BASE}/api/event-series?populate=*&sort=displayOrder:asc`, { headers, cache: "no-store" }),
      fetch(`${STRAPI_BASE}/api/energdive-events?populate=*&sort=displayOrder:asc`, { headers, cache: "no-store" }),
    ]);

    if (!seriesResponse.ok || !eventsResponse.ok) {
      return NextResponse.json({ error: "Unable to fetch event data" }, { status: 502 });
    }

    const [seriesJson, eventsJson] = await Promise.all([seriesResponse.json(), eventsResponse.json()]);
    const events = (Array.isArray(eventsJson?.data) ? eventsJson.data : []).map(unwrap).filter(Boolean) as LooseRecord[];
    const seriesEntries = (Array.isArray(seriesJson?.data) ? seriesJson.data : []).map(unwrap).filter(Boolean) as LooseRecord[];
    const series = seriesEntries.map((entry) => {
      const linkedFromSeries = relatedEntries(value(entry, "events", "energdiveEvents", "energdive_events"));
      const seriesId = idOf(entry);
      const relatedEvents = linkedFromSeries.length > 0
        ? linkedFromSeries
        : events.filter((event) => relatedEntries(value(event, "eventSeries", "event_series", "series")).some((relation) => idOf(relation) === seriesId));
      // The direct events endpoint contains full media and rich-text fields;
      // prefer it when enriching an event obtained from the series relation.
      const linkedEvents = relatedEvents.map((event) => events.find((candidate) => idOf(candidate) === idOf(event)) || event);

      return {
        id: seriesId,
        title: String(value(entry, "title", "name") || "Untitled series"),
        description: text(value(entry, "description")),
        accent: String(value(entry, "accentColor", "accent_color") || "#00A651"),
        logoUrl: mediaUrl(value(entry, "logo")),
        externalWebsite: String(value(entry, "externalWebsite", "external_website", "url") || ""),
        displayOrder: Number(value(entry, "displayOrder", "display_order") || 0),
        calendar: linkedEvents.map((event) => ({
          id: idOf(event),
          title: String(value(event, "title") || "Untitled event"),
          date: String(value(event, "date") || ""),
          time: String(value(event, "time") || ""),
          ...dateParts(value(event, "date")),
          format: String(value(event, "format") || "In person"),
          location: String(value(event, "location", "venue") || ""),
          description: text(value(event, "description")),
          imageUrl: mediaUrl(value(event, "image")),
          href: String(value(event, "url") || ""),
          occurrence: value(event, "occurrence") === "past" ? "past" : "upcoming",
          displayOrder: Number(value(event, "displayOrder", "display_order") || 0),
        })).sort((a, b) => a.displayOrder - b.displayOrder),
      };
    }).sort((a, b) => a.displayOrder - b.displayOrder);

    return NextResponse.json({
      series: series.map((entry, index) => ({
        ...entry,
        number: String(index + 1).padStart(2, "0"),
      })),
    });
  } catch (error) {
    console.error("[PUBLIC_ENERGDIVE_EVENTS]", error);
    return NextResponse.json({ error: "Unable to fetch event data" }, { status: 500 });
  }
}
