"use client";

import "add-to-calendar-button";
import { useEffect, useRef } from "react";

type CalendarButtonProps = {
  id: string;
  title: string;
  date: string;
  time?: string;
  location?: string;
  description?: string;
  url?: string;
};

const months: Record<string, number> = { jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12 };

function eventDate(date: string) {
  const match = date.match(/(\d{1,2}).*?([A-Za-z]{3,9}).*?(\d{4})/);
  const month = match ? months[match[2].toLowerCase()] : undefined;
  return match && month ? `${match[3]}-${String(month).padStart(2, "0")}-${match[1].padStart(2, "0")}` : "";
}

function eventTime(time?: string) {
  const match = time?.match(/(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?/i);
  if (!match) return { startTime: "09:00", endTime: "10:00" };
  let hours = Number(match[1]);
  const minutes = Number(match[2] || 0);
  const meridiem = match[3]?.toUpperCase();
  if (meridiem === "PM" && hours < 12) hours += 12;
  if (meridiem === "AM" && hours === 12) hours = 0;
  const start = new Date(2000, 0, 1, hours, minutes);
  const end = new Date(start.getTime() + 60 * 60 * 1000);
  const format = (value: Date) => `${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}`;
  return { startTime: format(start), endTime: format(end) };
}

export function EnergdiveCalendarButton({ id, title, date, time, location, description, url }: CalendarButtonProps) {
  const startDate = eventDate(date);
  const containerRef = useRef<HTMLSpanElement>(null);
  const { startTime, endTime } = eventTime(time);
  const details = [description, url ? `Website: ${url}` : ""].filter(Boolean).join("\n\n");

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !startDate) return;
    const element = document.createElement("add-to-calendar-button");
    element.setAttribute("name", title);
    element.setAttribute("start-date", startDate);
    element.setAttribute("end-date", startDate);
    element.setAttribute("start-time", startTime);
    element.setAttribute("end-time", endTime);
    element.setAttribute("time-zone", "Asia/Kolkata");
    element.setAttribute("location", location || "India");
    element.setAttribute("description", details);
    element.setAttribute("options", "['apple','google','ical','ms365','outlookcom']");
    element.setAttribute("label", "Add to calendar");
    element.setAttribute("ical-file-name", `energdive-event-${id}`);
    element.setAttribute("list-style", "modal");
    container.replaceChildren(element);
  }, [details, endTime, id, location, startDate, startTime, title]);

  if (!startDate) return null;

  return (
    <span ref={containerRef} className="inline-flex items-center [&_button]:!rounded-full [&_button]:!border-0 [&_button]:!bg-transparent [&_button]:!p-0 [&_button]:!font-sans [&_button]:!text-[9px] [&_button]:!font-black [&_button]:!uppercase [&_button]:!tracking-[.14em] [&_button]:!text-[#008b45]" />
  );
}

export function EnergdiveCalendarSubscribeButton() {
  const containerRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const element = document.createElement("add-to-calendar-button");
    element.setAttribute("name", "ENERGDIVE Events Calendar");
    element.setAttribute("subscribe", "true");
    element.setAttribute("ics-file", `${window.location.origin}/api/energdive-events/calendar.ics`);
    element.setAttribute("options", "['apple','google','ical','ms365','outlookcom']");
    element.setAttribute("label", "Subscribe to calendar");
    element.setAttribute("list-style", "modal");
    container.replaceChildren(element);
  }, []);

  return <span ref={containerRef} className="inline-flex items-center [&_button]:!rounded-full [&_button]:!border [&_button]:!border-[#008b45] [&_button]:!bg-transparent [&_button]:!px-4 [&_button]:!py-2.5 [&_button]:!font-sans [&_button]:!text-[10px] [&_button]:!font-black [&_button]:!uppercase [&_button]:!tracking-[.14em] [&_button]:!text-[#008b45] [&_button]:hover:!bg-[#008b45] [&_button]:hover:!text-white" />;
}
