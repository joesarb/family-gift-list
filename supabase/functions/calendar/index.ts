// Family birthday calendar feed (.ics). Public URL, protected by a per-person secret token.
// Calendar apps (iPhone, Google, Outlook) poll this URL; nothing here exposes addresses.
import { createClient } from "npm:@supabase/supabase-js@2";

const APP_URL = "https://joesarb.github.io/family-gift-list/";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

const esc = (s: string) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (y: number, m: number, d: number) => `${y}${pad(m)}${pad(d)}`;
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

// fold long lines at 74 chars per RFC 5545
const fold = (line: string) => { const out: string[] = []; let s = line; while (s.length > 74) { out.push(s.slice(0, 74)); s = " " + s.slice(74); } out.push(s); return out.join("\r\n"); };

// alarm at 9:00 local, `days` before an all-day event
function alarm(days: number, text: string) {
  const minutes = days * 1440 - 540; // 9am = +540 min from midnight
  const trig = minutes <= 0 ? `PT${-minutes}M` : `-PT${minutes}M`;
  return ["BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${esc(text)}`, `TRIGGER:${trig}`, "END:VALARM"];
}

function yearlyEvent(uid: string, month: number, day: number, summary: string, desc: string, alarms: string[][]) {
  if (month === 2 && day === 29) day = 28; // yearly rule on Feb 29 would skip non-leap years
  const y = new Date().getUTCFullYear() - 1;
  const next = new Date(Date.UTC(y, month - 1, day + 1));
  return [
    "BEGIN:VEVENT", `UID:${uid}@family-gift-list`, `DTSTAMP:${stamp()}`,
    `DTSTART;VALUE=DATE:${ymd(y, month, day)}`,
    `DTEND;VALUE=DATE:${ymd(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate())}`,
    "RRULE:FREQ=YEARLY", `SUMMARY:${esc(summary)}`, `DESCRIPTION:${esc(desc)}`, "TRANSP:TRANSPARENT",
    ...alarms.flat(), "END:VEVENT",
  ];
}

const label = (d: number) => d === 0 ? "today" : d === 1 ? "tomorrow" : d % 7 === 0 ? `in ${d / 7} week${d === 7 ? "" : "s"}` : `in ${d} days`;

Deno.serve(async (req) => {
  try {
    const token = new URL(req.url).searchParams.get("t") || "";
    if (!/^[A-Za-z0-9_-]{16,40}$/.test(token)) return new Response("Not found", { status: 404 });
    const { data: feed } = await db.from("cal_feeds").select("user_id,family_id,windows,parent_reminders").eq("token", token).maybeSingle();
    if (!feed) return new Response("Not found", { status: 404 });
    const { data: member } = await db.from("members").select("user_id").eq("family_id", feed.family_id).eq("user_id", feed.user_id).maybeSingle();
    if (!member) return new Response("Not found", { status: 404 });

    const [{ data: fam }, { data: people }] = await Promise.all([
      db.from("families").select("name").eq("id", feed.family_id).single(),
      db.from("people").select("id,name,birthday,anniversary,partner,parents,is_child,self_user").eq("family_id", feed.family_id),
    ]);
    const ppl = people || [];
    const me = ppl.find((p) => p.self_user === feed.user_id);
    const windows: number[] = [...new Set((feed.windows || []).filter((n: number) => n >= 0 && n <= 60))].sort((a, b) => b - a);

    const lines: string[] = [
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Family Gift List//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
      `X-WR-CALNAME:${esc((fam?.name || "Family") + " birthdays")}`, "REFRESH-INTERVAL;VALUE=DURATION:PT12H", "X-PUBLISHED-TTL:PT12H",
    ];

    for (const p of ppl) {
      if (!p.birthday) continue;
      const [, m, d] = p.birthday.split("-").map(Number);
      const alarms = windows.map((w) => alarm(w, `${p.name}'s birthday is ${label(w)}`));
      lines.push(...yearlyEvent(`bday-${p.id}`, m, d, `${p.name}'s birthday`, `See ${p.name}'s wishlist: ${APP_URL}#person/${p.id}`, alarms));

      // parents: nudge to refresh sizes and wishlist a month ahead
      if (feed.parent_reminders && me && p.is_child && (p.parents || []).includes(me.id)) {
        const t = new Date(Date.UTC(2001, m - 1, d - 30));
        lines.push(...yearlyEvent(`update-${p.id}`, t.getUTCMonth() + 1, t.getUTCDate(), `Update ${p.name}'s sizes & wishlist`,
          `${p.name}'s birthday is in 30 days. Family will shop from this: ${APP_URL}#person/${p.id}`, [alarm(0, `Update ${p.name}'s sizes and wishlist`)]));
      }
    }

    const seen = new Set<string>();
    for (const p of ppl) {
      if (p.is_child || !p.anniversary) continue;
      const q = ppl.find((x) => x.id === p.partner) || ppl.find((x) => x.partner === p.id && !x.is_child);
      const key = [p.id, q?.id || ""].sort().join("|");
      if (seen.has(key)) continue; seen.add(key);
      const [, m, d] = p.anniversary.split("-").map(Number);
      const names = q ? `${p.name} & ${q.name}` : p.name;
      lines.push(...yearlyEvent(`anniv-${key.replace("|", "-")}`, m, d, `${names}'s anniversary`, APP_URL, windows.map((w) => alarm(w, `${names}'s anniversary is ${label(w)}`))));
    }

    lines.push("END:VCALENDAR");
    return new Response(lines.map(fold).join("\r\n") + "\r\n", {
      headers: { "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "public, max-age=3600", "Content-Disposition": "inline; filename=family-birthdays.ics" },
    });
  } catch (e) {
    console.error(e);
    return new Response("Calendar unavailable", { status: 500 });
  }
});
