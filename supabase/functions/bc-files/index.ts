// 둥둥 서재 원문·자료: 로그인(이름+PIN 세션)을 확인하고, Apps Script로 구글 드라이브에 저장한 뒤 사이트 목록(bc_docs 'files')에 기록해요.
// 사이트에서 FormData로 부름: op=upload(token, book, file) / op=delete(token, id)
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2 });
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const MAX = 10 * 1024 * 1024;
const OK_EXT = /\.(pdf|hwp|hwpx|doc|docx|ppt|pptx|xls|xlsx|txt|md|rtf|epub|jpg|jpeg|png|gif|webp|heic)$/i;
const uid = () => Date.now().toString(36) + crypto.getRandomValues(new Uint32Array(1))[0].toString(36);

async function cfg(): Promise<Record<string, string>> {
  const rows = await sql`select k, v from private.bc_secret where k in ('drive_url', 'drive_secret')`;
  return Object.fromEntries((rows as any[]).map((r) => [r.k, r.v]));
}
async function who(token: string) {
  if (!token || token.length < 20 || token.length > 200) return null;
  const r = await sql`select member, role from private.bc_me(${token})`;
  return (r as any[])[0]?.member ? (r as any[])[0] : null;
}
async function script(c: Record<string, string>, body: Record<string, unknown>) {
  const r = await fetch(c.drive_url, {
    method: "POST", redirect: "follow", headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ secret: c.drive_secret, ...body }),
  });
  const t = await r.text();
  let j: any;
  try { j = JSON.parse(t); } catch (_) { return { ok: false, error: `드라이브 응답을 읽지 못했어요 (HTTP ${r.status})` }; }
  if (j?.folders) await saveFolders(j.folders).catch((e) => console.error("folders", e));
  return j;
}
// 드라이브 폴더 주소를 bc_docs('drive','main')에 모아 둬요 (bc-notify와 같은 모양)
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
function b64(buf: Uint8Array) {
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ ok: true });
  try {
    const fd = await req.formData();
    const op = String(fd.get("op") || "");
    const u = await who(String(fd.get("token") || ""));
    if (!u) return json({ error: "로그인한 뒤에 할 수 있어요" }, 401);
    const c = await cfg();
    if (!c.drive_url) return json({ error: "구글 드라이브가 아직 연결되지 않았어요" }, 400);

    if (op === "upload") {
      const bid = String(fd.get("book") || ""), f = fd.get("file");
      if (!(f instanceof File)) return json({ error: "파일이 없어요" }, 400);
      if (f.size > MAX) return json({ error: "10MB까지 올릴 수 있어요" }, 413);
      const name = f.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 120);
      if (!OK_EXT.test(name)) return json({ error: "PDF, 한글, 워드, 파워포인트, 엑셀, 이미지, 텍스트 파일만 올릴 수 있어요" }, 415);
      const bk = ((await sql`select data from public.bc_docs where col = 'books' and id = ${bid}`) as any[])[0]?.data;
      if (!bk) return json({ error: "책을 찾을 수 없어요" }, 404);
      const seg = { key: `b_${bid}`, name: `${bk.date ? bk.date + " " : ""}${String(bk.title ?? "책").slice(0, 60)}`.trim() };
      const r = await script(c, {
        op: "file", name: `[${String(bk.title ?? "책").slice(0, 40)}] ${name}`, path: [seg, { key: "files", name: "원문·자료" }],
        mime: f.type || "application/octet-stream", data: b64(new Uint8Array(await f.arrayBuffer())),
      });
      if (!r?.ok || !r.id) {
        return json({ error: r?.error || "드라이브에 저장하지 못했어요. Apps Script 코드를 최신으로 바꿔 다시 배포했는지 확인해 주세요" }, 502);
      }
      const id = uid();
      const data = { book: bid, member: u.member, name, mime: f.type || "", size: f.size, drive: String(r.id), url: String(r.url || ""), created: Date.now() };
      await sql`insert into public.bc_docs (col, id, data, updated_at) values ('files', ${id}, ${sql.json(data)}, now())`;
      return json({ ok: true, id });
    }

    if (op === "delete") {
      const id = String(fd.get("id") || "");
      const cur = ((await sql`select data from public.bc_docs where col = 'files' and id = ${id}`) as any[])[0]?.data;
      if (!cur) return json({ ok: true });
      if (cur.member !== u.member && u.role !== "manager") return json({ error: "올린 사람이나 매니저만 지울 수 있어요" }, 403);
      if (cur.drive) await script(c, { op: "trash", id: cur.drive });
      await sql`delete from public.bc_docs where col = 'files' and id = ${id}`;
      return json({ ok: true });
    }
    return json({ error: "bad op" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "서버 오류: " + String(e).slice(0, 120) }, 500);
  }
});
