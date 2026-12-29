// 우기 — 정리한 메일 장부(processed_mails.json) 관리 스크립트
//
// 사용법:
//   node mail_ledger.mjs add <장부 JSON> <요약 JSON>        요약 JSON 각 행의 "keys" 배열을 장부에 추가
//   node mail_ledger.mjs add-mails <장부 JSON> <메일 JSON...> fetch_mail_range.mjs 출력의 메일 전체를 장부에 추가
//   node mail_ledger.mjs status <장부 JSON>                 장부 건수와 마지막 갱신 시각 출력
//
// - 장부에는 메일 고유 키와 수신 시각만 적습니다(제목·본문·주소는 적지 않음).
// - 수신한 지 30일이 지난 키는 정리할 때 장부에서 뺍니다(조회 기간이 3일이라 다시 쓰이지 않음).
// - 장부 파일이 없으면 새로 만들고, 있으면 내용을 읽은 뒤 키를 더해서 저장합니다(기존 키는 지우지 않음).

import fs from "node:fs";

const TZ = "Asia/Seoul";
const KEEP_DAYS = 30;
const kstDateTime = (d) => d.toLocaleString("sv-SE", { timeZone: TZ, hour12: false }).slice(0, 16);
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8").replace(/^﻿/, ""));

const [cmd, ledgerPath, ...inputs] = process.argv.slice(2);
if (!["add", "add-mails", "status"].includes(cmd) || !ledgerPath || (cmd !== "status" && !inputs.length)) {
  console.error("사용법: node mail_ledger.mjs add|add-mails|status <장부 JSON> [입력 JSON...]");
  process.exit(2);
}

const ledger = fs.existsSync(ledgerPath) ? readJson(ledgerPath) : { updated_kst: null, keys: {} };
ledger.keys ||= {};
const before = Object.keys(ledger.keys).length;

if (cmd === "status") {
  console.log(`장부 ${before}건 / 마지막 갱신 ${ledger.updated_kst ?? "없음"} KST`);
  process.exit(0);
}

let added = 0;
const put = (key, receivedIso) => {
  if (!key) return;
  if (!(key in ledger.keys)) added++;
  ledger.keys[key] = receivedIso || ledger.keys[key] || new Date().toISOString();
};

if (cmd === "add") {
  const rows = readJson(inputs[0]);
  const noKeys = rows.map((r, i) => (Array.isArray(r.keys) && r.keys.length ? 0 : i + 1)).filter(Boolean);
  if (noKeys.length) {
    console.error(`입력 확인 필요: ${noKeys.join(", ")}번 항목에 keys 없음 — 장부를 바꾸지 않음`);
    process.exit(5);
  }
  for (const r of rows) for (const k of r.keys) put(k, r.date ? new Date(r.date).toISOString() : null);
} else {
  for (const p of inputs) for (const m of readJson(p).mails || []) put(m.key, m.received_iso);
}

// 오래된 키 정리
const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
let pruned = 0;
for (const [k, iso] of Object.entries(ledger.keys)) {
  if (Date.parse(iso) < cutoff) { delete ledger.keys[k]; pruned++; }
}

ledger.updated_kst = kstDateTime(new Date());
fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), "utf8");
console.log(`장부 갱신: 기존 ${before}건 / 새로 추가 ${added}건 / 30일 지나 정리 ${pruned}건 / 현재 ${Object.keys(ledger.keys).length}건`);
