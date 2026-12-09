export type EnergdiveCalendarEvent = {
  id: string;
  title: string;
  date: string;
  time?: string;
  location?: string;
  venue?: string;
  description?: string;
  url?: string;
  updatedAt?: string;
};

const MONTHS: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8,
  september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

function pad(value: number) { return String(value).padStart(2, "0"); }
function icalDate(date: Date) { return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}T${pad(date.getHours())}${pad(date.getMinutes())}00`; }
function utcStamp(date: Date) { return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`; }
function escapeIcal(value: string) { return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n"); }

function parseStart(dateValue: string, timeValue?: string) {
  const dateMatch = dateValue.match(/(\d{1,2}).*?([A-Za-z]{3,9}).*?(\d{4})/);
  if (!dateMatch) return null;
  const month = MONTHS[dateMatch[2].toLowerCase()];
  if (month === undefined) return null;
  const date = new Date(Number(dateMatch[3]), month, Number(dateMatch[1]), 9, 0, 0);
  const timeMatch = timeValue?.match(/(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?/i);
  if (timeMatch) {
    let hours = Number(timeMatch[1]);
    const minutes = Number(timeMatch[2] || 0);
    const meridiem = timeMatch[3]?.toUpperCase();
    if (meridiem === "PM" && hours < 12) hours += 12;
    if (meridiem === "AM" && hours === 12) hours = 0;
    if (hours < 24 && minutes < 60) date.setHours(hours, minutes, 0, 0);
  }
  return Number.isNaN(date.getTime()) ? null : date;
}

export function isFutureEvent(event: EnergdiveCalendarEvent) {
  const start = parseStart(event.date, event.time);
  return Boolean(start && start.getTime() >= new Date().setHours(0, 0, 0, 0));
}

export function eventToIcal(event: EnergdiveCalendarEvent, domain: string) {
  const start = parseStart(event.date, event.time);
  if (!start) return null;
  const end = new Date(start.getTime() + 60 * 60 * 1000);
  const description = [event.description, event.url ? `Website: ${event.url}` : ""].filter(Boolean).join("\n\n");
  const location = [event.venue, event.location].filter(Boolean).join(", ");
  return [
    "BEGIN:VEVENT",
    `UID:energdive-event-${escapeIcal(event.id)}@${domain}`,
    `DTSTAMP:${utcStamp(new Date(event.updatedAt || Date.now()))}`,
    "DTSTART;TZID=Asia/Kolkata:" + icalDate(start),
    "DTEND;TZID=Asia/Kolkata:" + icalDate(end),
    `SUMMARY:${escapeIcal(event.title)}`,
    location ? `LOCATION:${escapeIcal(location)}` : "",
    description ? `DESCRIPTION:${escapeIcal(description)}` : "",
    event.url ? `URL:${escapeIcal(event.url)}` : "",
    "END:VEVENT",
  ].filter(Boolean).join("\r\n");
}

export function calendarIcs(events: EnergdiveCalendarEvent[], domain: string) {
  const entries = events.map((event) => eventToIcal(event, domain)).filter((entry): entry is string => Boolean(entry));
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//ENERGDIVE//Events Calendar//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:ENERGDIVE Events", "X-WR-TIMEZONE:Asia/Kolkata", ...entries, "END:VCALENDAR", ""].join("\r\n");
}
