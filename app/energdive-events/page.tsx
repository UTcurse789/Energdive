"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import { motion } from "framer-motion";
import { ArrowUpRight, CalendarDays, ExternalLink, MapPin, Sparkles } from "lucide-react";
import { Header } from "@/components/layout/header";
import { cn } from "@/lib/utils";

type CalendarItem = {
  id: string;
  day: string;
  month: string;
  year: string;
  title: string;
  format: string;
  location: string;
  href: string;
  occurrence: "upcoming" | "past";
};

type Occurrence = CalendarItem["occurrence"];

type EventSeries = {
  id: string;
  number: string;
  title: string;
  description: string;
  accent: string;
  logoUrl?: string;
  calendar: CalendarItem[];
};

function EventSeriesCard({ series, occurrence }: { series: EventSeries; occurrence: Occurrence }) {
  const events = series.calendar.filter((event) => event.occurrence === occurrence);
  const logoUrl = series.logoUrl || (series.number === "01" ? "/events/bharat-electricity-solar-storage-conclave.png" : "");
  return (
    <motion.article
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3 }}
      className="overflow-hidden rounded-[1.75rem] border border-zinc-200 bg-white shadow-sm"
    >
      <div className="border-b border-zinc-200 p-6 sm:p-8">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3 text-[10px] font-black uppercase tracking-[0.22em] text-zinc-500">
            <span className="grid h-8 w-8 place-items-center rounded-full text-white" style={{ backgroundColor: series.accent }}>{series.number}</span>
            Event series
          </div>
          <span className="rounded-full bg-zinc-100 px-2.5 py-1 text-[9px] font-black uppercase tracking-[0.12em] text-zinc-500">{events.length} dates</span>
        </div>
        {logoUrl && <div className="relative mt-5 h-32 overflow-hidden rounded-xl bg-[#031124] sm:h-36"><Image src={logoUrl} alt={`${series.title} logo`} fill sizes="(min-width: 768px) 42vw, 100vw" className="object-contain p-3" /></div>}
        <h2 className="mt-5 text-2xl font-black uppercase tracking-[-0.04em] text-zinc-950 sm:text-3xl">{series.title}</h2>
        <p className="mt-4 max-w-xl text-sm leading-relaxed text-zinc-600">{series.description}</p>
        <a href={series.calendar[0]?.href} target="_blank" rel="noreferrer" className="mt-6 inline-flex items-center gap-2 text-xs font-black uppercase tracking-[0.16em] transition-colors hover:text-[#00A651]">
          Visit event website <ExternalLink size={14} />
        </a>
      </div>

      <div className="p-6 sm:p-8">
        <div className="mb-2 flex items-center justify-between border-b border-zinc-200 pb-4">
          <div className="flex items-center gap-2 text-[11px] font-black uppercase tracking-[0.18em]">
            <CalendarDays size={16} style={{ color: series.accent }} /> {occurrence} calendar
          </div>
        </div>
        <div className="divide-y divide-zinc-200">
          {events.map((event, index) => (
            <motion.a
              key={event.href}
              href={event.href}
              target="_blank"
              rel="noreferrer"
              initial={{ opacity: 0, x: 12 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: index * 0.06 }}
              className="group grid grid-cols-[48px_1fr_auto] gap-3 py-5 sm:grid-cols-[62px_1fr_auto] sm:gap-4"
            >
              <div className="text-center">
                <div className="text-3xl font-black leading-none tracking-tighter">{event.day}</div>
                <div className="mt-1 text-[10px] font-black tracking-[0.16em] text-zinc-500">{event.month}</div>
                <div className="text-[9px] font-bold text-zinc-400">{event.year}</div>
              </div>
              <div className="min-w-0 self-center">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <h3 className="text-sm font-bold tracking-tight transition-colors group-hover:text-[#00A651] sm:text-base">{event.title}</h3>
                  <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[9px] font-black uppercase tracking-[0.12em] text-zinc-500">{event.format}</span>
                </div>
                <div className="mt-2 flex items-center gap-1.5 text-xs text-zinc-500"><MapPin size={13} style={{ color: series.accent }} />{event.location}</div>
              </div>
              <span className="self-center rounded-full border border-zinc-200 p-2.5 text-zinc-500 transition-all group-hover:border-zinc-950 group-hover:bg-zinc-950 group-hover:text-white"><ArrowUpRight size={17} /></span>
            </motion.a>
          ))}
          {events.length === 0 && <p className="py-8 text-sm text-zinc-500">No {occurrence} dates in this series yet.</p>}
        </div>
      </div>
    </motion.article>
  );
}

export default function EnergdiveEventsPage() {
  const [occurrence, setOccurrence] = useState<Occurrence>("upcoming");
  const [series, setSeries] = useState<EventSeries[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function loadSeries() {
      try {
        const response = await fetch("/api/public/energdive-events", { cache: "no-store" });
        const data = await response.json();
        setSeries(response.ok && Array.isArray(data.series) ? data.series : []);
      } catch (error) {
        console.error("Unable to load ENERGDIVE events", error);
        setSeries([]);
      } finally {
        setLoading(false);
      }
    }

    loadSeries();
  }, []);

  // A series only appears when it has at least one event. This also means a
  // future Event 2 stays hidden until its first CMS event is published.
  const visibleSeries = series.filter((item) => item.calendar.length > 0);
  const hasPastEvents = visibleSeries.some((item) => item.calendar.some((event) => event.occurrence === "past"));

  useEffect(() => {
    if (!hasPastEvents && occurrence === "past") setOccurrence("upcoming");
  }, [hasPastEvents, occurrence]);

  return (
    <div className="min-h-screen bg-[#fbfcfa] font-sans text-zinc-900 selection:bg-[#00A651]/25">
      <Header />
      <main>
        <section className="relative overflow-hidden border-b border-zinc-200 px-6 pb-16 pt-14 sm:px-10 md:pb-24 md:pt-20 lg:px-16">
          <div className="pointer-events-none absolute -right-24 -top-20 h-80 w-80 rounded-full bg-[#00A651]/10 blur-3xl" />
          <div className="relative mx-auto max-w-6xl">
            <div className="flex items-center gap-2 text-[10px] font-black uppercase tracking-[0.22em] text-[#00A651]"><Sparkles size={14} /> ENERGDIVE presents</div>
            <h1 className="mt-5 max-w-4xl text-5xl font-black uppercase leading-[0.88] tracking-[-0.07em] sm:text-7xl md:text-8xl">
              India&apos;s energy<br /><span className="text-[#00A651]">transition,</span> in action.
            </h1>
            <p className="mt-7 max-w-2xl text-base leading-relaxed text-zinc-600 sm:text-lg">Discover the forums, conversations and industry connections shaping India&apos;s electricity, solar and energy-storage future.</p>
          </div>
        </section>

        <section className="mx-auto max-w-6xl px-6 pt-10 sm:px-10 lg:px-16">
          <div className="flex w-fit rounded-full bg-zinc-100 p-1">
            {(["upcoming", "past"] as Occurrence[]).map((tab) => {
              const isUnavailable = tab === "past" && !hasPastEvents;
              return <button key={tab} type="button" disabled={isUnavailable} onClick={() => setOccurrence(tab)} className={cn("rounded-full px-5 py-2 text-[10px] font-black uppercase tracking-[0.15em] transition-all", occurrence === tab ? "bg-zinc-950 text-white shadow-sm" : "text-zinc-500 hover:text-zinc-950", isUnavailable && "cursor-not-allowed text-zinc-300 hover:text-zinc-300")}>
                {tab === "upcoming" ? "Upcoming" : "Past events"}
              </button>;
            })}
          </div>
        </section>

        <section className="mx-auto grid max-w-6xl gap-6 px-6 pb-14 pt-10 sm:px-10 md:grid-cols-2 md:pb-20 lg:px-16">
          {loading && <p className="py-12 text-sm text-zinc-500">Loading event calendar…</p>}
          {!loading && visibleSeries.map((item) => <EventSeriesCard key={`${item.id}-${occurrence}`} series={item} occurrence={occurrence} />)}
          {!loading && visibleSeries.length === 0 && <p className="py-12 text-sm text-zinc-500">No event series have been published yet.</p>}
        </section>

        <section className="border-t border-zinc-200 bg-zinc-950 px-6 py-12 text-white sm:px-10 lg:px-16"><div className="mx-auto flex max-w-6xl flex-col gap-6 sm:flex-row sm:items-end sm:justify-between"><div><p className="text-[10px] font-black uppercase tracking-[0.2em] text-[#35d981]">Stay in the loop</p><h2 className="mt-3 text-3xl font-black uppercase tracking-[-0.05em]">More dates coming soon.</h2></div><a href="mailto:hello@energdive.com" className="inline-flex w-fit items-center gap-2 text-xs font-black uppercase tracking-[0.16em] transition-colors hover:text-[#35d981]">Talk to our events team <ArrowUpRight size={15} /></a></div></section>
      </main>
    </div>
  );
}
