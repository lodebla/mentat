// One 16 px line family (1.5 stroke, round joins) drawn for Mentat; decorative, so always aria-hidden.
const PATHS = {
  menu: <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />,
  // Three linked concepts: the roadmap the product is built around.
  mark: <><circle cx="4" cy="4" r="2" /><circle cx="12" cy="6" r="2" /><circle cx="6" cy="12.5" r="2" /><path d="M5.9 4.6 10.1 5.4M4.6 5.9l.9 4.7M10.6 7.5 7.5 11.1" /></>,
  today: <><rect x="2.5" y="3.5" width="11" height="10" rx="1.5" /><path d="M2.5 6.5h11M5.5 2v3M10.5 2v3" /><circle cx="8" cy="10" r="1" fill="currentColor" stroke="none" /></>,
  plus: <path d="M8 3v10M3 8h10" />,
  pulse: <path d="M1.5 8.5h3l1.5-4 3 7 1.5-3h4" />,
  person: <><circle cx="8" cy="5.5" r="2.5" /><path d="M3 13.5c.6-2.5 2.6-4 5-4s4.4 1.5 5 4" /></>,
  people: <><circle cx="6" cy="5.5" r="2.25" /><path d="M1.75 13.5c.5-2.3 2.2-3.75 4.25-3.75s3.75 1.45 4.25 3.75" /><path d="M10.5 3.6a2.25 2.25 0 0 1 0 4.1M12 9.9c1.2.5 2 1.7 2.25 3.6" /></>,
  gear: <><circle cx="8" cy="8" r="2" /><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4" /></>,
  sun: <><circle cx="8" cy="8" r="2.75" /><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" /></>,
  moon: <path d="M13 9.8A5.5 5.5 0 0 1 6.2 3a5.5 5.5 0 1 0 6.8 6.8Z" />,
  monitor: <><rect x="1.5" y="2.5" width="13" height="9" rx="1.5" /><path d="M5.5 14h5M8 11.5V14" /></>,
  check: <path d="m3.5 8.5 3 3 6-7" />,
  x: <path d="m4 4 8 8M12 4l-8 8" />,
  info: <><circle cx="8" cy="8" r="6.25" /><path d="M8 7.25v4M8 4.9v.1" /></>,
  alert: <><path d="M7.13 2.5a1 1 0 0 1 1.74 0l5.5 9.75a1 1 0 0 1-.87 1.5H2.5a1 1 0 0 1-.87-1.5Z" /><path d="M8 6.5v3M8 11.6v.1" /></>,
  error: <><circle cx="8" cy="8" r="6.25" /><path d="m5.75 5.75 4.5 4.5M10.25 5.75l-4.5 4.5" /></>,
  success: <><circle cx="8" cy="8" r="6.25" /><path d="m5.25 8.25 1.9 1.9 3.6-4.15" /></>,
  chevronRight: <path d="m6 3.5 4.5 4.5L6 12.5" />,
  chevronDown: <path d="m3.5 6 4.5 4.5L12.5 6" />,
  arrowLeft: <path d="M13 8H3.5M7.5 3.5 3 8l4.5 4.5" />,
  arrowRight: <path d="M3 8h9.5M8.5 3.5 13 8l-4.5 4.5" />,
  map: <><path d="M1.75 3.75 5.5 2.5l5 1.75 3.75-1.25v9.25l-3.75 1.25-5-1.75-3.75 1.25Z" /><path d="M5.5 2.5v9.25M10.5 4.25v9.25" /></>,
  repeat: <><path d="M2.5 7V6a2 2 0 0 1 2-2h8M10.5 2l2 2-2 2" /><path d="M13.5 9v1a2 2 0 0 1-2 2h-8M5.5 14l-2-2 2-2" /></>,
  chart: <path d="M2.5 2.5v11h11M5 10.5l2.75-3 2.25 2 3.5-4.5" />,
  target: <><circle cx="8" cy="8" r="6.25" /><circle cx="8" cy="8" r="3.5" /><circle cx="8" cy="8" r=".75" fill="currentColor" /></>,
  branch: <><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5" r="1.5" /><path d="M4.5 5v6M11.5 6.5c0 3-3.5 2.5-6.25 4.75" /></>,
  clock: <><circle cx="8" cy="8" r="6.25" /><path d="M8 4.5V8l2.5 1.5" /></>,
  archive: <><rect x="1.75" y="2.75" width="12.5" height="3" rx=".75" /><path d="M2.75 5.75v6.5a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1v-6.5M6.5 8.5h3" /></>,
  key: <><circle cx="5" cy="11" r="2.75" /><path d="m7 9 6.5-6.5M11 5l1.75 1.75M9.5 6.5l1.25 1.25" /></>,
  cpu: <><rect x="3.5" y="3.5" width="9" height="9" rx="1.5" /><rect x="6" y="6" width="4" height="4" rx=".5" /><path d="M6 1.5v2M10 1.5v2M6 12.5v2M10 12.5v2M1.5 6h2M1.5 10h2M12.5 6h2M12.5 10h2" /></>,
  shield: <><path d="M8 1.75 13.25 3.5v4c0 3.3-2.2 5.6-5.25 6.75C4.95 13.1 2.75 10.8 2.75 7.5v-4Z" /><path d="m5.75 8 1.6 1.6 2.9-3.1" /></>,
  bell: <><path d="M4 11.25V7a4 4 0 0 1 8 0v4.25l1.25 1.25H2.75Z" /><path d="M6.5 14a1.6 1.6 0 0 0 3 0" /></>,
  download: <path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M2.5 13.5h11" />,
  trash: <path d="M2.5 4.25h11M6.25 4.25V2.75h3.5v1.5M4 4.25l.6 8.6a1 1 0 0 0 1 .9h4.8a1 1 0 0 0 1-.9l.6-8.6M6.75 7v4M9.25 7v4" />,
  more: <><circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none" /><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" /><circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none" /></>,
  book: <><path d="M2.5 3c1.9-.6 3.9-.4 5.5.75v10C6.4 12.6 4.4 12.4 2.5 13Z" /><path d="M13.5 3c-1.9-.6-3.9-.4-5.5.75v10c1.6-1.15 3.6-1.35 5.5-.75Z" /></>,
  chat: <path d="M2.5 4a1.5 1.5 0 0 1 1.5-1.5h8A1.5 1.5 0 0 1 13.5 4v5.5A1.5 1.5 0 0 1 12 11H6.5l-3 2.5V11h0A1 1 0 0 1 2.5 10Z" />,
  bolt: <path d="M9 1.75 3.5 9h4L7 14.25 12.5 7h-4Z" />,
  server: <><rect x="2" y="2.5" width="12" height="4.5" rx="1" /><rect x="2" y="9" width="12" height="4.5" rx="1" /><path d="M4.5 4.75h.1M4.5 11.25h.1" /></>,
  link: <path d="M6.75 9.25a2.5 2.5 0 0 0 3.5 0l2-2a2.5 2.5 0 0 0-3.5-3.5l-.75.75M9.25 6.75a2.5 2.5 0 0 0-3.5 0l-2 2a2.5 2.5 0 0 0 3.5 3.5l.75-.75" />,
  external: <path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3" />,
  search: <><circle cx="7" cy="7" r="4.5" /><path d="m10.4 10.4 3.1 3.1" /></>,
  lock: <><rect x="3" y="7" width="10" height="7" rx="1.25" /><path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" /></>,
  sparkle: <path d="M8 2v3M8 11v3M2 8h3M11 8h3M4.2 4.2l1.6 1.6M10.2 10.2l1.6 1.6M4.2 11.8l1.6-1.6M10.2 5.8l1.6-1.6" />,
  logout: <path d="M6 13.5H3.5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1H6M10.5 11l3-3-3-3M13.5 8h-7" />,
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon" viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  );
}
