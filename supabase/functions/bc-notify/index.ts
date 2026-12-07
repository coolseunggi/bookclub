// 둥둥 서재 알림 서버: 글·댓글·책·공지·꾸미기가 저장되면 푸시를 보내고, 매시간 마감을 확인해요.
import webpush from "npm:web-push@3.6.7";
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 3 });

type Sub = { endpoint: string; member: string; sub: any; prefs: Record<string, unknown> };
type Msg = { title: string; body: string; url: string; tag?: string };

const DEFAULTS: Record<string, boolean> = { book: true, post: true, comment: true, due: true, notice: true, theme: false };
const TYPES: Record<string, string> = { pre: "사전글", lead: "발제글", essay: "에세이", after: "후기", free: "질문" };
const KST = 9 * 3600e3, HOUR = 3600e3;

let cfg: Record<string, string> | null = null;
async function conf() {
  if (!cfg) {
    const rows = await sql`select k, v from private.bc_secret`;
    cfg = Object.fromEntries(rows.map((r: any) => [r.k, r.v]));
    webpush.setVapidDetails(cfg.vapid_subject, cfg.vapid_public, cfg.vapid_private);
  }
  return cfg;
}

async function docs(col: string): Promise<Record<string, any>> {
  const rows = await sql`select id, data from public.bc_docs where col = ${col}`;
  const m: Record<string, any> = {};
  for (const r of rows as any[]) m[r.id] = r.data;
  return m;
}
async function subs(): Promise<Sub[]> {
  return (await sql`select endpoint, member, sub, prefs from private.bc_push where active`) as any;
}
const pref = (s: Sub, k: string) => (s.prefs && typeof s.prefs[k] === "boolean" ? (s.prefs[k] as boolean) : DEFAULTS[k]);
const cut = (t: unknown, n = 70) => {
  const s = String(t ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
};
const title = (b: any) => (b?.kind === "essay" ? `「${b.title}」` : `《${b?.title ?? "책"}》`);
const fmt = (d: string) => {
  if (!/^\d{4}-\d\d-\d\d$/.test(d || "")) return "날짜 미정";
  const [y, m, dd] = d.split("-").map(Number);
  return `${m}/${dd}(${"일월화수목금토"[new Date(Date.UTC(y, m - 1, dd)).getUTCDay()]})`;
};
// 모임 날짜(한국 시간)의 0시 + add일, 밀리초
const midnight = (d: string, add = 0) => {
  const [y, m, dd] = d.split("-").map(Number);
  return Date.UTC(y, m - 1, dd + add) - KST;
};

async function send(list: Sub[], msg: Msg) {
  if (!list.length) return 0;
  const c = await conf();
  const payload = JSON.stringify({ ...msg, url: new URL(msg.url, c.site_url).href });
  let n = 0;
  await Promise.all(list.map(async (s) => {
    try {
      await webpush.sendNotification(s.sub, payload, { TTL: 86400 });
      n++;
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) {
        await sql`update private.bc_push set active = false where endpoint = ${s.endpoint}`;
      } else console.error("push failed", e?.statusCode, e?.body ?? String(e));
    }
  }));
  return n;
}
async function once(key: string) {
  const r = await sql`insert into private.bc_sent (key) values (${key}) on conflict do nothing returning key`;
  return r.length > 0;
}

async function onDoc(ev: any) {
  const { op, col, id, data: d, old } = ev;
  if (!d || typeof d !== "object") return 0;
  const S = await subs();
  if (!S.length) return 0;
  const members = await docs("members");
  const nm = (m: string) => members[m]?.name || "누군가";

  if (col === "posts" && op === "INSERT") {
    const b = (await docs("books"))[d.book];
    return send(S.filter((s) => s.member !== d.member && pref(s, "post")), {
      title: `${title(b)} 새 ${TYPES[d.type] ?? "글"}`,
      body: `${nm(d.member)}: ${cut(d.text)}`,
      url: `#p-${id}`, tag: `p-${id}`,
    });
  }
  if (col === "comments" && op === "INSERT") {
    const p = (await docs("posts"))[d.post];
    if (!p) return 0;
    const cm = await docs("comments");
    const thread = new Set<string>();
    for (const k in cm) if (cm[k].post === d.post) thread.add(cm[k].member);
    const body = `${nm(d.member)}: ${cut(d.text)}`;
    const toAuthor = S.filter((s) => s.member === p.member && s.member !== d.member && pref(s, "comment"));
    const toOthers = S.filter((s) => thread.has(s.member) && s.member !== p.member && s.member !== d.member && pref(s, "comment"));
    return (await send(toAuthor, { title: "내 글에 댓글이 달렸어요", body, url: `#p-${d.post}`, tag: `c-${d.post}` })) +
      (await send(toOthers, { title: "댓글 단 글에 새 댓글", body, url: `#p-${d.post}`, tag: `c-${d.post}` }));
  }
  if (col === "books") {
    let n = 0;
    if (op === "INSERT") {
      n += await send(S.filter((s) => pref(s, "book")), {
        title: "새 책이 올라왔어요",
        body: `${title(d)} · ${fmt(d.date)} 모임${d.presenter ? ` · 발제 ${nm(d.presenter)}` : ""}`,
        url: `#b-${id}`, tag: `b-${id}`,
      });
    }
    if (d.presenter && (op === "INSERT" || old?.presenter !== d.presenter)) {
      n += await send(S.filter((s) => s.member === d.presenter && pref(s, "book")), {
        title: "이번 발제자로 지정됐어요",
        body: `${title(d)} 발제글은 모임 전날 밤 12시까지 올려 주세요.`,
        url: `#b-${id}`, tag: `lead-${id}`,
      });
    }
    return n;
  }
  if (col === "notices" && op === "INSERT") {
    return send(S.filter((s) => pref(s, "notice")), { title: "매니저 공지", body: cut(d.text, 140), url: "#notice", tag: `n-${id}` });
  }
  if (col === "theme") {
    if (old && old.at === d.at) return 0;
    return send(S.filter((s) => s.member !== d.by && pref(s, "theme")), {
      title: "서재가 새로 꾸며졌어요",
      body: `${nm(d.by)} 님이 ${cut(d.name || "서재", 30)}를 꾸몄어요.`,
      url: "./", tag: "theme",
    });
  }
  return 0;
}

async function reminders() {
  const [books, posts, att, members, settings] = await Promise.all(
    ["books", "posts", "att", "members", "settings"].map(docs),
  );
  const S = (await subs()).filter((s) => pref(s, "due"));
  if (!S.length) return 0;
  const days = Number(settings.main?.days ?? 3) >= 0 ? Number(settings.main?.days ?? 3) : 3;
  const now = Date.now();
  let n = 0;
  const to = (mid: string) => S.filter((s) => s.member === mid);
  const wrote = (bid: string, mid: string, t: string) =>
    Object.values(posts).some((p: any) => p.book === bid && p.member === mid && p.type === t);

  for (const [bid, b] of Object.entries<any>(books)) {
    if (!/^\d{4}-\d\d-\d\d$/.test(b.date || "")) continue;
    const pre = midnight(b.date), meet = midnight(b.date), essay = midnight(b.date, days + 1);
    // 모임 날 아침 9시: 모두에게
    if (now >= meet + 9 * HOUR && now < meet + 13 * HOUR && await once(`meet:${bid}:${b.date}`)) {
      n += await send(S, { title: "오늘 모임 날이에요", body: `${title(b)} 같이 이야기해요.`, url: `#b-${bid}`, tag: `meet-${bid}` });
    }
    for (const [mid, m] of Object.entries<any>(members)) {
      if (m?.joined && b.date < m.joined) continue;
      if (!to(mid).length) continue;
      const a = att[`${bid}_${mid}`] || {}, ov = (a.ov && typeof a.ov === "object") ? a.ov : {};
      const isP = b.presenter === mid, need = isP ? "lead" : "pre";
      const done = ov[need] === "ok" || wrote(bid, mid, need);
      if (!done) {
        for (const [h, lo, label] of [[24, 3, "하루"], [3, 0, "3시간"]] as const) {
          if (now >= pre - h * HOUR && now < pre - lo * HOUR && await once(`${need}:${bid}:${mid}:${h}:${b.date}`)) {
            n += await send(to(mid), {
              title: `${isP ? "발제글" : "사전글"} 마감까지 ${label}`,
              body: `${title(b)} ${isP ? "발제글" : "사전글"}은 ${fmt(b.date)} 모임 전날 밤 12시까지예요.`,
              url: `#b-${bid}`, tag: `${need}-${bid}`,
            });
          }
        }
      }
      if (a.status === "out" && ov.essay !== "ok" && !wrote(bid, mid, "essay")) {
        if (now >= essay - 24 * HOUR && now < essay && await once(`essay:${bid}:${mid}:${b.date}`)) {
          n += await send(to(mid), {
            title: "에세이 마감까지 하루",
            body: `${title(b)} 모임에 못 온 대신 짧은 에세이를 남겨 주세요.`,
            url: `#b-${bid}`, tag: `essay-${bid}`,
          });
        }
      }
    }
  }
  return n;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  try {
    const c = await conf();
    if (!c.fn_secret || req.headers.get("x-bc-secret") !== c.fn_secret) return new Response("forbidden", { status: 403 });
    const ev = await req.json().catch(() => ({}));
    const sent = ev.op === "CRON" ? await reminders() : ev.op === "TEST" ? await send(
      (await subs()).filter((s) => (!ev.member || s.member === ev.member) && (!ev.endpoint || s.endpoint === ev.endpoint)),
      { title: "둥둥 서재 알림 테스트", body: "알림이 잘 와요!", url: "./", tag: "test" },
    ) : await onDoc(ev);
    return Response.json({ ok: true, sent });
  } catch (e) {
    console.error(e);
    return Response.json({ ok: false, error: String(e) }, { status: 500 });
  }
});
