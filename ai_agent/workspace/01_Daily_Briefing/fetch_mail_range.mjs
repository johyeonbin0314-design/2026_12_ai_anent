// 우기 — 기간 지정 메일 읽기 전용 조회 스크립트 (네이버·구글 공용)
//
// 사용법:
//   node fetch_mail_range.mjs --account naver|google --since <ISO 시각> --until <ISO 시각> --out <출력 JSON> [--ledger <장부 JSON>]
//   예: --since 2026-12-18T13:23:00+09:00 --until 2026-12-21T13:23:00+09:00
//   - since 이상, until 이하에 받은(수신 시각 기준) 메일만 가져옵니다.
//   - --ledger를 주면 장부(processed_mails.json)에 이미 있는 메일(이미 정리한 메일)은 뺍니다.
//
// 안전 규칙 (skill_email.md 2장):
//   - 받은편지함을 읽기 전용(EXAMINE)으로 엽니다. 읽음 표시·삭제·이동·발송을 하지 않습니다.
//   - 계정 정보는 화면에 출력하지 않습니다. 오류 메시지에서도 지웁니다.
//   - 링크에 접속하지 않고, 첨부파일은 이름과 형식만 기록합니다(저장·실행하지 않음).

import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.resolve(here, "../../config/email.env");
const TZ = "Asia/Seoul";
const BODY_LIMIT = 4000; // 메일 한 통당 본문 최대 글자 수
const ACCOUNTS = {
  naver: { label: "네이버 계정", prefix: "NAVER" },
  google: { label: "구글 계정", prefix: "GOOGLE" },
};

const { values: args } = parseArgs({
  options: {
    account: { type: "string" },
    since: { type: "string" },
    until: { type: "string" },
    out: { type: "string" },
    ledger: { type: "string" },
  },
});
const acc = ACCOUNTS[args.account];
const since = new Date(args.since ?? "");
const until = new Date(args.until ?? "");
if (!acc || !args.out || isNaN(since) || isNaN(until) || since > until) {
  console.error("사용법: node fetch_mail_range.mjs --account naver|google --since <ISO> --until <ISO> --out <출력 JSON> [--ledger <장부 JSON>]");
  process.exit(2);
}

const kstDateTime = (d) => d.toLocaleString("sv-SE", { timeZone: TZ, hour12: false }).slice(0, 16); // YYYY-MM-DD HH:MM

// 장부: 이미 정리한 메일의 고유 키 목록
let done = new Set();
if (args.ledger && fs.existsSync(args.ledger)) {
  const ledger = JSON.parse(fs.readFileSync(args.ledger, "utf8").replace(/^﻿/, ""));
  done = new Set(Object.keys(ledger.keys || {}));
}

// 계정 정보 읽기 (값은 출력하지 않음)
process.loadEnvFile(ENV_FILE);
const user = process.env[`${acc.prefix}_EMAIL`];
const pass = process.env[`${acc.prefix}_PASSWORD`];
const host = process.env[`${acc.prefix}_IMAP_SERVER`];
const secrets = [user, pass].filter(Boolean);
const missing = [["계정 이메일", user], ["계정 비밀번호", pass], ["IMAP 서버", host]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`설정 확인 필요 (${acc.label}): ${missing.join(", ")} — 값 없음`);
  process.exit(3);
}
const scrub = (text) => {
  let s = String(text ?? "");
  for (const v of secrets) s = s.split(v).join("[인증 정보 비표시]");
  return s.split(ENV_FILE).join("[설정 파일 비표시]");
};

const client = new ImapFlow({ host, port: 993, secure: true, auth: { user, pass }, logger: false });
const addr = (list) => (list?.value ?? []).map((a) => ({ name: a.name || "", address: a.address || "" }));

async function main() {
  await client.connect();
  const lock = await client.getMailboxLock("INBOX", { readOnly: true });
  const mails = [];
  let inRange = 0;
  try {
    const uidValidity = String(client.mailbox?.uidValidity ?? "");
    // IMAP SINCE는 날짜 단위라서 하루 앞부터 찾은 뒤 수신 시각으로 다시 거름
    const searchSince = new Date(since);
    searchSince.setUTCDate(searchSince.getUTCDate() - 1);
    const uids = (await client.search({ since: searchSince }, { uid: true })) || [];

    if (uids.length) {
      for await (const msg of client.fetch(uids, { uid: true, internalDate: true, flags: true, source: true }, { uid: true })) {
        const received = msg.internalDate ? new Date(msg.internalDate) : null;
        if (!received || received < since || received > until) continue;
        inRange++;

        const parsed = await simpleParser(msg.source, { skipImageLinks: true });
        // 메일 고유 키: Message-ID가 있으면 그것을, 없으면 사서함 번호(UIDVALIDITY:UID)를 씀
        const key = `${args.account}:${parsed.messageId || `uid:${uidValidity}:${msg.uid}`}`;
        if (done.has(key)) continue;

        const text = (parsed.text || "").replace(/\r\n/g, "\n").trim();
        mails.push({
          key,
          uid: msg.uid,
          received_kst: kstDateTime(received),
          received_iso: received.toISOString(),
          header_date_kst: parsed.date ? kstDateTime(parsed.date) : null,
          subject: parsed.subject || "",
          from: addr(parsed.from),
          to: addr(parsed.to),
          cc: addr(parsed.cc),
          seen: msg.flags?.has("\\Seen") ?? null,
          thread: Boolean(parsed.inReplyTo || parsed.references),
          attachments: (parsed.attachments || []).map((a) => ({ filename: a.filename || "(이름 없음)", contentType: a.contentType })),
          link_domains: [...new Set([...text.matchAll(/https?:\/\/([^\/\s)>"']+)/gi)].map((m) => m[1].toLowerCase()))],
          body: text.length > BODY_LIMIT ? text.slice(0, BODY_LIMIT) + "\n…(이하 생략)" : text,
          body_truncated: text.length > BODY_LIMIT,
        });
      }
    }
  } finally {
    lock.release();
  }
  await client.logout();

  mails.sort((a, b) => a.received_iso.localeCompare(b.received_iso)); // 오래된 메일부터
  const result = {
    account: acc.label,
    since_kst: kstDateTime(since),
    until_kst: kstDateTime(until),
    fetched_kst: kstDateTime(new Date()),
    in_range: inRange,
    already_processed: inRange - mails.length,
    count: mails.length,
    first_unprocessed_kst: mails[0]?.received_kst ?? null,
    mails,
  };
  fs.writeFileSync(args.out, JSON.stringify(result, null, 2), "utf8");
  console.log(`완료 (${acc.label}): ${result.since_kst} ~ ${result.until_kst} KST 수신 ${inRange}건 / 이미 정리 ${result.already_processed}건 / 새로 정리할 메일 ${mails.length}건` +
    (mails.length ? ` (첫 메일 ${result.first_unprocessed_kst})` : ""));
}

main().catch(async (err) => {
  const reason = err?.authenticationFailed
    ? "인증 실패"
    : ["ETIMEDOUT", "ECONNREFUSED", "ENOTFOUND", "ECONNRESET"].includes(err?.code) ? `서버 응답 없음 (${err.code})` : "기타 오류";
  console.error(`연결 실패 (${acc.label}, 사유: ${reason}) ${scrub(err?.responseText || err?.message)}`);
  try { await client.logout(); } catch {}
  process.exit(1);
});
