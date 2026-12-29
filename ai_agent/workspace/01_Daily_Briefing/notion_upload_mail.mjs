// 우기 — 메일 요약을 노션 데이터베이스에 기록하는 스크립트
//
// 사용법: node notion_upload_mail.mjs <요약 JSON 경로> [--dry-run]
//   요약 JSON 형식: [{ "title": "...", "prefix": "긴급", "sender": "...", "company": "...", "date": "2026-12-21T12:13:00+09:00", "summary": "..." }, ...]
//     - prefix(말머리), company(회사명)는 생략 가능. 비어 있으면 "-"로 기록
//     - title 앞의 [ ] 말머리는 떼어 내고, prefix가 비어 있으면 뗀 말머리를 prefix로 사용
//   --dry-run: 노션에 쓰지 않고 검사 결과만 출력
//
// 안전 규칙 (skill_email.md 2장, 6장):
//   - 새 행 추가만 합니다. 기존 행을 수정·삭제하지 않습니다.
//   - 같은 제목·같은 날짜(시각 포함)의 행이 이미 있으면 건너뜁니다(중복 기록 방지).
//   - 토큰과 데이터베이스 ID는 출력하지 않습니다.

import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.resolve(here, "../../config/email.env");
const NOTION_VERSION = "2022-06-28";
const PROPS = {
  title: ["제목", "title"],
  prefix: ["말머리", "select"],
  sender: ["발신자", "rich_text"],
  company: ["회사명", "rich_text"],
  date: ["날짜", "date"],
  summary: ["내용 요약", "rich_text"],
};
const TEXT_LIMIT = 2000; // 노션 텍스트 한 칸 최대 글자 수
const EMPTY = "-"; // 말머리·회사명이 없을 때 넣는 값

// 제목 앞의 [말머리]를 떼어 냄. 괄호 한쪽이 빠진 "공지] ..." 형태도 처리
//   예: "[JTBC] 개인정보 이용내역 안내" → { prefix: "JTBC", title: "개인정보 이용내역 안내" }
function splitPrefix(rawTitle) {
  const m = String(rawTitle).trim().match(/^\[?\s*([^\[\]]{1,30}?)\s*\]\s*(.+)$/);
  return m ? { prefix: m[1], title: m[2].trim() } : { prefix: "", title: String(rawTitle).trim() };
}
// 노션 선택(select) 값에는 쉼표를 쓸 수 없고 100자까지만 허용됨
const selectName = (s) => String(s).replace(/,/g, " ").trim().slice(0, 100) || EMPTY;

const inPath = process.argv[2];
const dryRun = process.argv.includes("--dry-run");
if (!inPath) {
  console.error("사용법: node notion_upload_mail.mjs <요약 JSON 경로> [--dry-run]");
  process.exit(2);
}

process.loadEnvFile(ENV_FILE);
const token = process.env.NOTION_TOKEN || "";
const dbId = ((process.env.NOTION_DATABASE_ID || "").match(/[0-9a-f]{32}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i) || [""])[0].replace(/-/g, "");
if (!token || dbId.length !== 32) {
  console.error("설정 확인 필요: 노션 토큰 또는 데이터베이스 ID — 값 없음 또는 형식 오류");
  process.exit(3);
}
const scrub = (s) => String(s ?? "").split(token).join("[비표시]").split(dbId).join("[비표시]");
const headers = { Authorization: `Bearer ${token}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, url, body) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`https://api.notion.com/v1/${url}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 429) { await sleep(1000 * (attempt + 1)); continue; } // 요청 한도 초과 시 잠시 후 재시도
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`HTTP ${res.status} ${json.code || ""} ${scrub(json.message)}`);
    return json;
  }
  throw new Error("HTTP 429 요청 한도 초과 (재시도 3회 실패)");
}

const text = (s) => [{ type: "text", text: { content: String(s).slice(0, TEXT_LIMIT) } }];
const plain = (arr) => (arr || []).map((t) => t.plain_text).join("");

async function main() {
  // 맨 앞 BOM(PowerShell이 UTF-8 파일에 붙이는 표시 문자)은 제거하고 읽음
  const rows = JSON.parse(fs.readFileSync(inPath, "utf8").replace(/^﻿/, "")).map((r) => {
    const { prefix, title } = splitPrefix(r.title || "");
    return {
      ...r,
      title,
      prefix: selectName(String(r.prefix || "").trim() || prefix),
      company: String(r.company || "").trim() || EMPTY,
    };
  });

  // 1) 열 이름과 형식 확인
  const db = await api("GET", `databases/${dbId}`);
  const problems = Object.values(PROPS)
    .filter(([name, type]) => db.properties?.[name]?.type !== type)
    .map(([name, type]) => `'${name}' 열 (${type}) 없음 또는 형식 다름`);
  if (problems.length) {
    console.error(`데이터베이스 열 확인 필요: ${problems.join(", ")}`);
    process.exit(4);
  }

  // 2) 입력 검사
  const bad = rows.map((r, i) => (!r.title || !r.sender || !r.summary || isNaN(Date.parse(r.date)) ? i + 1 : 0)).filter(Boolean);
  if (bad.length) {
    console.error(`입력 확인 필요: ${bad.join(", ")}번 항목에 빈 값 또는 날짜 오류`);
    process.exit(5);
  }

  // 3) 이미 기록된 행 확인 (입력에 있는 날짜 범위만 조회)
  //    날짜만 쓰면 노션이 UTC 기준으로 해석해 KST 00:00~08:59 행이 빠지므로, KST 시각으로 범위를 지정
  const days = [...new Set(rows.map((r) => r.date.slice(0, 10)))].sort();
  const rangeEnd = new Date(`${days[days.length - 1]}T00:00:00+09:00`);
  rangeEnd.setUTCDate(rangeEnd.getUTCDate() + 1);
  const existing = new Set();
  let cursor;
  do {
    const q = await api("POST", `databases/${dbId}/query`, {
      page_size: 100,
      start_cursor: cursor,
      filter: { and: [
        { property: PROPS.date[0], date: { on_or_after: `${days[0]}T00:00:00+09:00` } },
        { property: PROPS.date[0], date: { before: rangeEnd.toISOString() } },
      ] },
    });
    for (const p of q.results) {
      const t = plain(p.properties[PROPS.title[0]]?.title);
      const d = p.properties[PROPS.date[0]]?.date?.start;
      if (t && d) existing.add(`${t}|${Date.parse(d)}`);
    }
    cursor = q.has_more ? q.next_cursor : undefined;
  } while (cursor);

  // 4) 새 행 추가
  let added = 0, skipped = 0;
  const failed = [];
  for (const [i, r] of rows.entries()) {
    if (existing.has(`${r.title}|${Date.parse(r.date)}`)) { skipped++; continue; }
    if (dryRun) { added++; continue; }
    try {
      await api("POST", "pages", {
        parent: { database_id: dbId },
        properties: {
          [PROPS.title[0]]: { title: text(r.title) },
          [PROPS.prefix[0]]: { select: { name: r.prefix } },
          [PROPS.sender[0]]: { rich_text: text(r.sender) },
          [PROPS.company[0]]: { rich_text: text(r.company) },
          [PROPS.date[0]]: { date: { start: r.date } },
          [PROPS.summary[0]]: { rich_text: text(r.summary) },
        },
      });
      added++;
    } catch (e) {
      failed.push(`${i + 1}번 (${e.message})`);
    }
    await sleep(350); // 노션 요청 한도(초당 약 3회) 지키기
  }

  console.log(`${dryRun ? "[검사만] " : ""}전체 ${rows.length}건 / 추가 ${added}건 / 이미 있어 건너뜀 ${skipped}건 / 실패 ${failed.length}건`);
  if (failed.length) console.log(`실패 항목: ${failed.join("; ")}`);
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(`노션 연결 실패: ${scrub(e.message)}`);
  process.exit(1);
});
