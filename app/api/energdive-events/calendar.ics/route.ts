import { NextResponse } from "next/server";
import { calendarIcs, isFutureEvent, type EnergdiveCalendarEvent } from "@/lib/energdive-events-ical";

const STRAPI_BASE = process.env.NEXT_PUBLIC_STRAPI_URL || "https://cms.energdive.com";
const STRAPI_TOKEN = process.env.STRAPI_API_TOKEN;

type RecordValue = Record<string, unknown>;

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.flatMap((block) => Array.isArray((block as RecordValue)?.children) ? (block as RecordValue).children as unknown[] : [])
    .map((child) => String((child as RecordValue)?.text || "")).join(" ").trim();
}

function normalize(item: unknown): EnergdiveCalendarEvent | null {
  if (!item || typeof item !== "object") return null;
  const raw = item as RecordValue;
  const fields = raw.attributes && typeof raw.attributes === "object" ? { ...raw.attributes as RecordValue, id: raw.id, documentId: raw.documentId } : raw;
  const id = String(fields.documentId || fields.id || "");
  const title = String(fields.title || "");
  const date = String(fields.date || "");
  return id && title && date ? {
    id, title, date, time: String(fields.time || ""), location: String(fields.location || ""), venue: String(fields.venue || ""),
    description: text(fields.description), url: String(fields.url || ""), updatedAt: String(fields.updatedAt || ""),
  } : null;
}

export async function GET(request: Request) {
  try {
    const requestedId = new URL(request.url).searchParams.get("event");
    const headers = STRAPI_TOKEN ? { Authorization: `Bearer ${STRAPI_TOKEN}` } : undefined;
    const query = new URLSearchParams({ "filters[publishedAt][$notNull]": "true", "pagination[pageSize]": "500" });
    if (requestedId) query.set("filters[documentId][$eq]", requestedId);
    else query.set("filters[occurrence][$eq]", "upcoming");
    const response = await fetch(`${STRAPI_BASE}/api/energdive-events?${query}`, { headers, cache: "no-store" });
    if (!response.ok) return new NextResponse("Unable to fetch ENERGDIVE Events", { status: 502 });
    const json = await response.json();
    const events = ((Array.isArray(json?.data) ? json.data : []) as unknown[]).map(normalize).filter((event): event is EnergdiveCalendarEvent => Boolean(event));
    const eligibleEvents = requestedId ? events : events.filter(isFutureEvent);
    if (requestedId && !eligibleEvents.length) return new NextResponse("Event is unavailable for calendar export", { status: 404 });
    const hostname = new URL(request.url).hostname;
    const body = calendarIcs(eligibleEvents, hostname);
    return new NextResponse(body, {
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": requestedId ? `attachment; filename="energdive-event-${requestedId}.ics"` : 'inline; filename="energdive-events-calendar.ics"',
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("[ENERGDIVE_EVENTS_ICAL]", error);
    return new NextResponse("Unable to generate calendar", { status: 500 });
  }
}
