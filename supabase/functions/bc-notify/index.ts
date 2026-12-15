// 둥둥 서재 알림 서버: 글·댓글·책·공지·꾸미기가 저장되면 푸시를 보내고, 매시간 마감을 확인해요.
import webpush from "npm:web-push@3.6.7";
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 3 });

type Sub = { endpoint: string; member: string; sub: any; prefs: Record<string, unknown> };
type Msg = { title: string; body: string; url: string; tag?: string };

const DEFAULTS: Record<string, boolean> = { book: true, post: true, comment: true, due: true, notice: true, theme: false };
const TYPES: Record<string, string> = { pre: "사전글", lead: "발제글", essay: "에세이", after: "후기", free: "질문" };
const KST = 9 * 3600e3, HOUR = 3600e3;

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };
let cfg: Record<string, string> | null = null, cfgAt = 0;
async function conf() {
  if (!cfg || Date.now() - cfgAt > 60000) {
    const rows = await sql`select k, v from private.bc_secret`;
    cfg = Object.fromEntries(rows.map((r: any) => [r.k, r.v]));
    cfgAt = Date.now();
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
// 책마다 정한 사전글·발제글 마감: 모임 n일 전 밤 12시 (기본: 전날)
const preDays = (b: any) => { const n = Math.round(Number(b?.preDays)); return n >= 1 && n <= 7 ? n : 1; };
const shift = (d: string, add: number) => {
  const [y, m, dd] = d.split("-").map(Number), t = new Date(Date.UTC(y, m - 1, dd + add));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
};
const dueTxt = (b: any) => /^\d{4}-\d\d-\d\d$/.test(b?.date || "") ? `${fmt(shift(b.date, -preDays(b)))} 밤 12시` : "모임 전날 밤 12시";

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
    const [books, settings] = await Promise.all([docs("books"), docs("settings")]);
    const b = books[d.book], hide = settings.main?.lock === true && (d.type === "pre" || d.type === "lead");
    return send(S.filter((s) => s.member !== d.member && pref(s, "post")), {
      title: `${title(b)} 새 ${TYPES[d.type] ?? "글"}`,
      body: hide ? `${nm(d.member)} 님이 ${TYPES[d.type]}을 올렸어요. 내 글을 올리면 볼 수 있어요.` : `${nm(d.member)}: ${cut(d.text)}`,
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
        body: `${title(d)} 발제글은 ${dueTxt(d)}까지 올려 주세요.`,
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

// ---------- 구글 드라이브 저장 (Apps Script 웹 앱으로 전송) ----------
const STYLE: Record<string, string> = {
  "f-serif": "font-family:'Gowun Batang',serif", "f-pen": "font-family:'Nanum Pen Script',cursive;font-size:1.3em",
  "f-round": "font-family:Jua,sans-serif", "f-bold": "font-family:'Black Han Sans',sans-serif",
  "sz-s": "font-size:0.85em", "sz-l": "font-size:1.25em", "sz-xl": "font-size:1.6em", "hl": "background-color:#fff27a",
  "c-red": "color:#d93a27", "c-blue": "color:#2a62d6", "c-green": "color:#1d8a5a", "al-c": "text-align:center",
};
const escH = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" } as Record<string, string>)[c]);
const inline = (h: string) => h
  .replace(/class="([^"]*)"/g, (_m, c: string) => `style="${c.split(/\s+/).map((k) => STYLE[k] || "").filter(Boolean).join(";")}"`)
  .replace(/<blockquote>/g, '<blockquote style="border-left:4px solid #2944c4;margin:8px 0;padding:2px 12px;color:#555">');
// 드라이브 폴더: 둥둥서재 / "2026-12-03 공간의 시학" / 글 · 원문·자료
const bookSeg = (bid: string, b: any) => ({ key: `b_${bid}`, name: `${b?.date ? b.date + " " : ""}${String(b?.title ?? "책").slice(0, 60)}`.trim() });
const SUB = { posts: { key: "posts", name: "글" }, files: { key: "files", name: "원문·자료" } };
const bookPaths = (bid: string, b: any) => [[bookSeg(bid, b), SUB.posts], [bookSeg(bid, b), SUB.files]];
// Apps Script가 알려 준 폴더 주소를 bc_docs('drive','main')에 모아 둬요. 사이트의 '드라이브' 버튼이 이걸 읽어요.
async function saveFolders(f: any) {
  if (!f || typeof f !== "object") return;
  const cur = ((await sql`select data from public.bc_docs where col = 'drive' and id = 'main'`) as any[])[0]?.data || {};
  const books: Record<string, any> = { ...(cur.books || {}) };
  let root = typeof cur.root === "string" ? cur.root : "", n = 0;
  for (const [k, url] of Object.entries(f)) {
    if (typeof url !== "string" || !/^https:\/\/drive\.google\.com\//.test(url)) continue;
    if (k === "root") { if (root !== url) { root = url; n++; } continue; }
    const m = k.match(/^b_([A-Za-z0-9_-]+)(?:\/(posts|files))?$/);
    if (!m) continue;
    const e = books[m[1]] = { ...(books[m[1]] || {}) }, slot = m[2] || "folder";
    if (e[slot] !== url) { e[slot] = url; n++; }
  }
  if (!n) return;
  const data = { root, books, at: Date.now() };
  await sql`insert into public.bc_docs (col, id, data, updated_at) values ('drive', 'main', ${sql.json(data)}, now())
    on conflict (col, id) do update set data = excluded.data, updated_at = now()`;
}
async function script(body: Record<string, unknown>) {
  const c = await conf();
  if (!c.drive_url) return null;
  const r = await fetch(c.drive_url, {
    method: "POST", redirect: "follow", headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ secret: c.drive_secret, ...body }),
  });
  const t = await r.text();
  let j: any = null;
  try { j = JSON.parse(t); } catch (_) { j = { ok: false, error: `HTTP ${r.status}: ${t.slice(0, 140)}` }; }
  if (j?.folders) await saveFolders(j.folders);
  return j;
}
async function driveFolders(bids?: string[]) {
  const books = await docs("books");
  const paths = Object.entries(books).filter(([id]) => !bids || bids.includes(id)).flatMap(([id, b]) => bookPaths(id, b));
  if (!paths.length) return null;
  return script({ op: "folders", paths });
}
function driveItem(id: string, p: any, books: Record<string, any>, members: Record<string, any>) {
  const b = books[p.book], w = new Date((Number(p.created) || Date.now()) + KST);
  const date = `${w.getUTCFullYear()}-${String(w.getUTCMonth() + 1).padStart(2, "0")}-${String(w.getUTCDate()).padStart(2, "0")}`;
  const type = TYPES[p.type] ?? "글", author = members[p.member]?.name || "누군가";
  const body = typeof p.html === "string" && p.html.trim()
    ? inline(p.html)
    : String(p.text ?? "").split(/\n/).map((l) => `<p>${escH(l) || "&nbsp;"}</p>`).join("");
  return {
    id, name: `[${b?.title ?? "책"}] ${date} ${type} - ${author}`, path: b ? [bookSeg(p.book, b), SUB.posts] : undefined,
    html: `<html><head><meta charset="utf-8"></head><body><h2>${escH(title(b))} · ${escH(type)}</h2><p style="color:#777">${escH(author)} · ${date}${p.edited ? " · 고침" : ""}</p><hr>${body}</body></html>`,
  };
}
async function drive(items: any[]) {
  const c = await conf();
  if (!c.drive_url || !items.length) return 0;
  let ok = 0, err = "";
  for (let i = 0; i < items.length; i += 15) {
    try {
      const j = await script({ items: items.slice(i, i + 15) });
      if (j?.ok) ok += Number(j.n) || 0; else err = j?.error || "드라이브 응답 없음";
    } catch (e) { err = String(e); }
  }
  const last = JSON.stringify({ at: Date.now(), ok, error: err });
  await sql`insert into private.bc_secret (k, v) values ('drive_last', ${last}) on conflict (k) do update set v = excluded.v`;
  return ok;
}
async function drivePost(ev: any) {
  const [books, members] = await Promise.all([docs("books"), docs("members")]);
  return drive([driveItem(ev.id, ev.data, books, members)]);
}
async function driveSync() {
  const [books, members, posts, files] = await Promise.all([docs("books"), docs("members"), docs("posts"), docs("files")]);
  // 1) 책마다 폴더(글, 원문·자료) 만들기  2) 예전에 올린 파일을 책 폴더로 옮기기  3) 글 문서를 책 폴더로 저장·옮기기
  try { await driveFolders(); } catch (e) { console.error("drive folders", e); }
  const place = Object.values(files).filter((f: any) => f?.drive && books[f.book]).map((f: any) => ({ id: f.drive, path: [bookSeg(f.book, books[f.book]), SUB.files] }));
  try { await script({ op: "place", items: place }); } catch (e) { console.error("drive place", e); }
  return drive(Object.entries(posts).map(([id, p]) => driveItem(id, p, books, members)));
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
    const pre = midnight(b.date, 1 - preDays(b)), meet = midnight(b.date), essay = midnight(b.date, days + 1);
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
              body: `${title(b)} ${isP ? "발제글" : "사전글"}은 ${dueTxt(b)}까지예요.`,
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
    if (ev.op === "DRIVE_SYNC") {
      cfgAt = 0; // 방금 연결한 주소를 바로 읽도록
      EdgeRuntime.waitUntil(driveSync().catch((e) => console.error("drive sync", e)));
      return Response.json({ ok: true, drive: "started" });
    }
    if (ev.col === "posts" && (ev.op === "INSERT" || ev.op === "UPDATE") && c.drive_url) {
      EdgeRuntime.waitUntil(drivePost(ev).catch((e) => console.error("drive post", e)));
    }
    if (ev.col === "books" && (ev.op === "INSERT" || ev.op === "UPDATE") && c.drive_url && ev.id) {
      // 새 책이면 폴더를 바로 만들고, 제목·날짜가 바뀌면 폴더 이름도 맞춰요
      const o = ev.old || {}, d = ev.data || {};
      if (ev.op === "INSERT" || o.title !== d.title || o.date !== d.date) {
        EdgeRuntime.waitUntil(driveFolders([String(ev.id)]).catch((e) => console.error("drive folders", e)));
      }
    }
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
