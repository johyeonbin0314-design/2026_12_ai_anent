// 우기 — 일일 브리핑을 노션 briefing 데이터베이스에 기록하는 스크립트
//
// 사용법: node notion_upload_briefing.mjs <브리핑 JSON 경로> [--dry-run]
//   브리핑 JSON 형식: { "title": "[데일리] ...", "date": "YYYY-MM-DD", "summary": "5줄 이내", "body": "브리핑 본문 Markdown" }
//     - title: 20자 이내 (daily_briefing.md 5장)
//     - summary: '요약 내용' 열에 들어감. 최대 5줄
//     - body: 페이지 본문. "## ", "### " 제목, "- " 목록, 나머지는 문단으로 넣음
//   --dry-run: 노션에 쓰지 않고 검사 결과만 출력
//
// 안전 규칙:
//   - 새 행 추가만 합니다. 기존 행을 수정·삭제하지 않습니다.
//   - 같은 날짜의 브리핑이 이미 있으면 추가하지 않고 알립니다.
//   - 토큰과 데이터베이스 ID는 출력하지 않습니다. briefing.env만 읽습니다.

import path from "node:path";
import fs from "node:fs";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.resolve(here, "../../config/briefing.env");
const NOTION_VERSION = "2022-06-28";
const PROPS = { title: ["제목", "title"], date: ["날짜", "date"], summary: ["요약 내용", "rich_text"] };
const TEXT_LIMIT = 2000;

const inPath = process.argv[2];
const dryRun = process.argv.includes("--dry-run");
if (!inPath) {
  console.error("사용법: node notion_upload_briefing.mjs <브리핑 JSON 경로> [--dry-run]");
  process.exit(2);
}

const env = parseEnv(fs.readFileSync(ENV_FILE, "utf8").replace(/^\uFEFF/, ""));
const token = env.NOTION_TOKEN || "";
const dbId = ((env.NOTION_DATABASE_ID || "").match(/[0-9a-f]{32}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i) || [""])[0].replace(/-/g, "");
if (!token || dbId.length !== 32) {
  console.error("설정 확인 필요: briefing.env 토큰 또는 데이터베이스 ID — 값 없음 또는 형식 오류");
  process.exit(3);
}
const scrub = (s) => String(s ?? "").split(token).join("[비표시]").split(dbId).join("[비표시]");
const headers = { Authorization: `Bearer ${token}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, url, body) {
  for (let a = 0; a < 3; a++) {
    const res = await fetch(`https://api.notion.com/v1/${url}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 429) { await sleep(1000 * (a + 1)); continue; }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`HTTP ${res.status} ${json.code || ""} ${scrub(json.message)}`);
    return json;
  }
  throw new Error("HTTP 429 요청 한도 초과 (재시도 3회 실패)");
}

// 텍스트를 노션 글자 단위로 나눔. **굵게** 표시는 굵은 글씨로 바꿈
function rich(s) {
  const out = [];
  String(s).split(/(\*\*[^*]+\*\*)/).filter(Boolean).forEach((part) => {
    const bold = /^\*\*[^*]+\*\*$/.test(part);
    const t = bold ? part.slice(2, -2) : part;
    for (let i = 0; i < t.length; i += TEXT_LIMIT) {
      out.push({ type: "text", text: { content: t.slice(i, i + TEXT_LIMIT) }, annotations: { bold } });
    }
  });
  return out.length ? out : [{ type: "text", text: { content: "" } }];
}

function toBlocks(md) {
  const blocks = [];
  for (const raw of String(md).split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    if (/^\|\s*-{3,}/.test(line)) continue; // 표 구분선은 생략
    let type = "paragraph", content = line;
    if (line.startsWith("### ")) { type = "heading_3"; content = line.slice(4); }
    else if (line.startsWith("## ")) { type = "heading_2"; content = line.slice(3); }
    else if (line.startsWith("# ")) { type = "heading_1"; content = line.slice(2); }
    else if (/^\s*[-*] /.test(line)) { type = "bulleted_list_item"; content = line.replace(/^\s*[-*] /, ""); }
    blocks.push({ object: "block", type, [type]: { rich_text: rich(content) } });
  }
  return blocks;
}

async function main() {
  const b = JSON.parse(fs.readFileSync(inPath, "utf8").replace(/^\uFEFF/, ""));

  // 1) 입력 검사
  const problems = [];
  if (!b.title) problems.push("제목 없음");
  else if ([...b.title].length > 20) problems.push(`제목 20자 초과 (${[...b.title].length}자)`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || "")) problems.push("날짜 형식 오류 (YYYY-MM-DD)");
  if (!b.summary) problems.push("요약 내용 없음");
  else if (String(b.summary).split(/\r?\n/).filter((l) => l.trim()).length > 5) problems.push("요약 내용 5줄 초과");
  if (!b.body) problems.push("본문 없음");
  if (problems.length) { console.error(`입력 확인 필요: ${problems.join(", ")}`); process.exit(5); }

  // 2) 열 이름과 형식 확인
  const db = await api("GET", `databases/${dbId}`);
  const bad = Object.values(PROPS).filter(([n, t]) => db.properties?.[n]?.type !== t).map(([n, t]) => `'${n}' 열 (${t}) 없음 또는 형식 다름`);
  if (bad.length) { console.error(`데이터베이스 열 확인 필요: ${bad.join(", ")}`); process.exit(4); }

  // 3) 같은 날짜 브리핑 확인
  const q = await api("POST", `databases/${dbId}/query`, { page_size: 10, filter: { property: PROPS.date[0], date: { equals: b.date } } });
  if (q.results.length) {
    console.log(`${dryRun ? "[검사만] " : ""}${b.date} 브리핑이 이미 ${q.results.length}건 있어 추가하지 않음`);
    process.exit(6);
  }

  const blocks = toBlocks(b.body);
  if (dryRun) { console.log(`[검사만] 추가 가능 / 제목 ${[...b.title].length}자 / 본문 블록 ${blocks.length}개`); return; }

  // 4) 새 행 추가 (본문은 100블록씩 나눠 넣음)
  const page = await api("POST", "pages", {
    parent: { database_id: dbId },
    properties: {
      [PROPS.title[0]]: { title: rich(b.title) },
      [PROPS.date[0]]: { date: { start: b.date } },
      [PROPS.summary[0]]: { rich_text: rich(b.summary) },
    },
    children: blocks.slice(0, 100),
  });
  for (let i = 100; i < blocks.length; i += 100) {
    await sleep(350);
    await api("PATCH", `blocks/${page.id}/children`, { children: blocks.slice(i, i + 100) });
  }
  console.log(`추가 1건 / 본문 블록 ${blocks.length}개`);
}

main().catch((e) => { console.error(`노션 연결 실패: ${scrub(e.message)}`); process.exit(1); });
