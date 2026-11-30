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

const EVENT_PORTFOLIO = [
  {
    number: "01",
    title: "Bharat Electricity | Solar & Storage Conclave",
    logoUrl: "/events/bharat-electricity-solar-storage-conclave.png",
    format: "One-Day Regional Conference",
    statement: "The Opportunity is National. The Buying Decision is Local.",
    paragraphs: [
      "The Bharat Electricity | Solar & Storage Conclave is a focused, one-day regional conference series designed to bring national energy opportunities closer to local markets.",
      "India's solar and energy storage growth depends not just on national policies and investments, but also on regional businesses, technology adoption, channel capabilities, accessible financing and effective project implementation.",
      "The Conclave connects policymakers, government representatives, developers, manufacturers, EPC companies, dealers, distributors, investors and other regional stakeholders to identify opportunities and strengthen the local energy ecosystem.",
    ],
    listTitle: "Four Pillars of Market Growth",
    points: ["Demand Intelligence: Regional opportunities and customer needs.", "Deployment Economics: Financing, returns and project viability.", "Channel Capability: Stronger manufacturer, dealer and EPC networks.", "Policy & Confidence: Regulations, safety, standards and implementation."],
    audience: "Government departments, policymakers, DISCOMs, solar developers, C&I energy buyers, manufacturers, technology providers, EPC companies, dealers, distributors, investors and financial institutions.",
    accent: "#00A651",
  },
  {
    number: "02",
    title: "Bharat Electricity | Solar Expo",
    logoUrl: "/events/bharat-electricity-solar-expo.png",
    format: "Two-Day Exhibition & Conference",
    statement: "Showcasing Innovation. Connecting Markets. Driving Solar Growth.",
    paragraphs: [
      "The Bharat Electricity | Solar Expo is a large-format industry exhibition and conference designed to bring together the people, technologies and businesses powering India's solar and energy storage future.",
      "Built around the growing opportunities in India's renewable energy markets, the Expo provides a platform where policy intent meets project pipelines, manufacturers connect with qualified buyers, and national capabilities engage with regional demand.",
      "With an integrated exhibition and conference format, the event facilitates technology showcases, industry discussions, business networking and market development.",
    ],
    listTitle: "Key Highlights",
    points: ["Industry exhibition and technology showcases.", "Conference sessions on policy, markets, projects and emerging technologies.", "Business networking and buyer-seller engagement.", "Opportunities for manufacturers, developers, EPCs, dealers and distributors.", "Engagement with government institutions, utilities, investors and industry associations."],
    audience: "Policymakers, government institutions, solar developers, IPPs, EPC companies, C&I consumers, manufacturers, technology providers, dealers, distributors, investors, consultants and academia.",
    accent: "#f47721",
  },
] as const;

function PortfolioSeries({ item }: { item: (typeof EVENT_PORTFOLIO)[number] }) {
  return (
    <article className="grid gap-9 border-t border-zinc-200 py-10 lg:grid-cols-[.72fr_1.28fr] lg:gap-16 lg:py-14">
      <div>
        <div className="relative mb-7 h-28 overflow-hidden rounded-xl bg-[#031124]">
          <Image src={item.logoUrl} alt={`${item.title} logo`} fill sizes="(min-width: 1024px) 30vw, 100vw" className="object-contain p-3" />
        </div>
        <p className="text-[11px] font-black uppercase tracking-[.18em]" style={{ color: item.accent }}>{item.format}</p>
        <h3 className="mt-3 text-3xl font-black uppercase leading-[.94] tracking-[-.055em] text-zinc-950 sm:text-4xl">{item.title}</h3>
        <p className="mt-5 border-l-2 pl-4 text-base font-semibold leading-relaxed text-zinc-700" style={{ borderColor: item.accent }}>{item.statement}</p>
        <a href="#event-calendar" className="mt-7 inline-flex items-center gap-2 text-[10px] font-black uppercase tracking-[.16em] text-zinc-950 transition-colors hover:text-[#00A651]">Explore editions <ArrowUpRight size={14} /></a>
      </div>
      <div>
        <div className="space-y-4 text-[15px] leading-relaxed text-zinc-600">{item.paragraphs.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}</div>
        <div className="mt-8 rounded-2xl bg-zinc-100 p-6 sm:p-7">
          <h4 className="text-[11px] font-black uppercase tracking-[.16em] text-zinc-950">{item.listTitle}</h4>
          <ul className="mt-5 grid gap-3 sm:grid-cols-2">{item.points.map((point) => <li key={point} className="flex gap-3 text-sm leading-relaxed text-zinc-600"><span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: item.accent }} />{point}</li>)}</ul>
        </div>
        <div className="mt-6 border-l-2 border-zinc-950 pl-5"><h4 className="text-[11px] font-black uppercase tracking-[.16em] text-zinc-950">Who should participate?</h4><p className="mt-3 text-sm leading-relaxed text-zinc-600">{item.audience}</p></div>
      </div>
    </article>
  );
}

function EventSeriesCard({ series, occurrence }: { series: EventSeries; occurrence: Occurrence }) {
  const events = series.calendar.filter((event) => event.occurrence === occurrence);
  const normalizedTitle = series.title.toLowerCase();
  const fallbackLogo = normalizedTitle.includes("expo")
    ? "/events/bharat-electricity-solar-expo.png"
    : normalizedTitle.includes("conclave")
      ? "/events/bharat-electricity-solar-storage-conclave.png"
      : "";
  const logoUrl = series.logoUrl || fallbackLogo;
  return (
    <motion.article
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3 }}
      className="overflow-hidden rounded-[1.75rem] border border-zinc-200 bg-white shadow-sm"
    >
      <div className="border-b border-zinc-200 p-6 sm:p-8">
        {logoUrl && <div className="relative h-32 overflow-hidden rounded-xl bg-[#031124] sm:h-36"><Image src={logoUrl} alt={`${series.title} logo`} fill sizes="(min-width: 768px) 42vw, 100vw" className="object-contain p-3" /></div>}
        <h2 className="mt-5 text-2xl font-black uppercase tracking-[-0.04em] text-zinc-950 sm:text-3xl">{series.title}</h2>
        <p className="mt-4 max-w-xl text-sm leading-relaxed text-zinc-600">{series.description}</p>
        <a href={series.calendar[0]?.href} target="_blank" rel="noreferrer" className="mt-6 inline-flex items-center gap-2 text-xs font-black uppercase tracking-[0.16em] transition-colors hover:text-[#00A651]">
          Visit event website <ExternalLink size={14} />
        </a>
      </div>

      <div className="p-6 sm:p-8">
        <div className="mb-2 flex items-center justify-between border-b border-zinc-200 pb-4">
          <div className="flex items-center gap-2 text-[11px] font-black uppercase tracking-[0.18em]">
            <CalendarDays size={16} style={{ color: series.accent }} /> {occurrence} edition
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
        <section className="relative overflow-hidden border-b border-zinc-200 bg-[#f1f0e9] px-6 py-[4.5rem] sm:px-10 sm:py-24 lg:px-16 lg:py-28">
          <div className="relative mx-auto max-w-6xl">
            <div className="flex items-center gap-2 text-[10px] font-black uppercase tracking-[.24em] text-zinc-600"><Sparkles size={14} /> ENERGDIVE events</div>
            <h1 className="mt-7 max-w-6xl text-4xl font-black uppercase leading-[.88] tracking-[-.065em] text-zinc-950 sm:text-6xl lg:text-7xl">
              Connecting energy<br />markets. Enabling<br /><span className="text-[#008b45]">industry growth.</span>
            </h1>
            <p className="mt-8 max-w-5xl text-base leading-relaxed text-zinc-600 sm:text-lg">ENERGDIVE organises industry-focused exhibitions, conferences and regional conclaves across India, bringing together policymakers, businesses, technology providers, investors and industry leaders to explore opportunities, exchange knowledge and accelerate the energy transition.</p>
          </div>
        </section>

        <section className="mx-auto max-w-7xl px-6 pt-12 sm:px-10 sm:pt-16 lg:px-16 lg:pt-[4.5rem]">
          <div className="max-w-3xl pb-7"><p className="text-[10px] font-black uppercase tracking-[.2em] text-[#00A651]">Our event series</p><h2 className="mt-3 text-4xl font-black uppercase tracking-[-.055em] text-zinc-950 sm:text-5xl">National reach.<br />Local relevance.</h2><p className="mt-5 text-base leading-relaxed text-zinc-600">ENERGDIVE&apos;s event portfolio comprises two complementary formats, each designed to address different levels of industry engagement and market development.</p></div>
          {EVENT_PORTFOLIO.map((item) => <PortfolioSeries key={item.number} item={item} />)}
        </section>

        <section id="event-calendar" className="mx-auto max-w-7xl px-6 pb-4 pt-8 sm:px-10 sm:pt-12 lg:px-16 lg:pt-[4.5rem]">
          <div className="flex flex-col gap-6 border-b border-zinc-200 pb-7 sm:flex-row sm:items-end sm:justify-between">
            <div><p className="text-[10px] font-black uppercase tracking-[.2em] text-[#00A651]">Explore editions</p><h2 className="mt-3 text-4xl font-black uppercase tracking-[-.055em] text-zinc-950 sm:text-5xl">Upcoming events.</h2></div>
            <div className="flex w-fit rounded-full bg-zinc-100 p-1">
            {(["upcoming", "past"] as Occurrence[]).map((tab) => {
              const isUnavailable = tab === "past" && !hasPastEvents;
              return <button key={tab} type="button" disabled={isUnavailable} onClick={() => setOccurrence(tab)} className={cn("rounded-full px-5 py-2 text-[10px] font-black uppercase tracking-[0.15em] transition-all", occurrence === tab ? "bg-zinc-950 text-white shadow-sm" : "text-zinc-500 hover:text-zinc-950", isUnavailable && "cursor-not-allowed text-zinc-300 hover:text-zinc-300")}>
                {tab === "upcoming" ? "Upcoming" : "Past events"}
              </button>;
            })}
            </div>
          </div>
        </section>

        <section className="mx-auto grid max-w-7xl gap-6 px-6 pb-12 pt-8 sm:px-10 sm:pb-16 sm:pt-10 md:grid-cols-2 lg:px-16 lg:pb-[4.5rem]">
          {loading && <p className="py-12 text-sm text-zinc-500">Loading event calendar…</p>}
          {!loading && visibleSeries.map((item) => <EventSeriesCard key={`${item.id}-${occurrence}`} series={item} occurrence={occurrence} />)}
          {!loading && visibleSeries.length === 0 && <p className="py-12 text-sm text-zinc-500">No event series have been published yet.</p>}
        </section>

        <section className="border-t border-zinc-200 bg-zinc-950 px-6 py-12 text-white sm:px-10 lg:px-16"><div className="mx-auto flex max-w-6xl flex-col gap-6 sm:flex-row sm:items-end sm:justify-between"><div><p className="text-[10px] font-black uppercase tracking-[0.2em] text-[#35d981]">Partner with ENERGDIVE</p><h2 className="mt-3 text-3xl font-black uppercase tracking-[-0.05em]">Bring energy opportunity<br />closer to your market.</h2></div><a href="mailto:info@energdive.com" className="inline-flex w-fit items-center gap-2 text-xs font-black uppercase tracking-[0.16em] transition-colors hover:text-[#35d981]">Talk to our events team <ArrowUpRight size={15} /></a></div></section>
      </main>
    </div>
  );
}
