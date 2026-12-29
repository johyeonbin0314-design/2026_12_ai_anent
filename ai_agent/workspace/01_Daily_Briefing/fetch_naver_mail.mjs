// 우기 — 네이버 메일 읽기 전용 조회 스크립트
//
// 사용법: node fetch_naver_mail.mjs <출력 JSON 경로> [YYYY-MM-DD]
//   - 날짜를 주지 않으면 오늘(KST) 받은 메일을 가져옵니다.
//
// 안전 규칙 (skill_email.md 2장):
//   - 받은편지함을 읽기 전용(EXAMINE)으로 엽니다. 읽음 표시·삭제·이동·발송을 하지 않습니다.
//   - 계정 정보는 화면에 출력하지 않습니다. 오류 메시지에서도 지웁니다.
//   - 링크에 접속하지 않고, 첨부파일은 이름과 형식만 기록합니다(저장·실행하지 않음).

import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.resolve(here, "../../config/email.env");
const TZ = "Asia/Seoul";
const BODY_LIMIT = 4000; // 메일 한 통당 본문 최대 글자 수

const outPath = process.argv[2];
if (!outPath) {
  console.error("사용법: node fetch_naver_mail.mjs <출력 JSON 경로> [YYYY-MM-DD]");
  process.exit(2);
}

const kstDate = (d) => d.toLocaleDateString("sv-SE", { timeZone: TZ }); // YYYY-MM-DD
const kstDateTime = (d) =>
  d.toLocaleString("sv-SE", { timeZone: TZ, hour12: false }).slice(0, 16); // YYYY-MM-DD HH:MM
const targetDate = process.argv[3] ?? kstDate(new Date());

// 계정 정보 읽기 (값은 출력하지 않음)
process.loadEnvFile(ENV_FILE);
const user = process.env.NAVER_EMAIL;
const pass = process.env.NAVER_PASSWORD;
const host = process.env.NAVER_IMAP_SERVER;
const secrets = [user, pass].filter(Boolean);

const missing = [["네이버 계정 이메일", user], ["네이버 계정 비밀번호", pass], ["네이버 IMAP 서버", host]]
  .filter(([, v]) => !v)
  .map(([k]) => k);
if (missing.length) {
  console.error(`설정 확인 필요: ${missing.join(", ")} — 값 없음`);
  process.exit(3);
}

// 오류 메시지에서 계정 정보를 지움
const scrub = (text) => {
  let s = String(text ?? "");
  for (const v of secrets) s = s.split(v).join("[인증 정보 비표시]");
  return s.split(ENV_FILE).join("[설정 파일 비표시]");
};

const client = new ImapFlow({
  host,
  port: 993,
  secure: true,
  auth: { user, pass },
  logger: false,
});

const addr = (list) =>
  (list?.value ?? []).map((a) => ({ name: a.name || "", address: a.address || "" }));

async function main() {
  await client.connect();
  const lock = await client.getMailboxLock("INBOX", { readOnly: true });
  const mails = [];
  try {
    // IMAP SINCE는 날짜 단위라서 하루 앞부터 찾은 뒤 KST 날짜로 다시 거름
    const since = new Date(`${targetDate}T00:00:00+09:00`);
    since.setUTCDate(since.getUTCDate() - 1);
    const uids = (await client.search({ since }, { uid: true })) || [];

    if (uids.length) {
      for await (const msg of client.fetch(
        uids,
        { uid: true, internalDate: true, flags: true, source: true },
        { uid: true }
      )) {
        const received = msg.internalDate ? new Date(msg.internalDate) : null;
        if (!received || kstDate(received) !== targetDate) continue;

        const parsed = await simpleParser(msg.source, { skipImageLinks: true });
        const text = (parsed.text || "").replace(/\r\n/g, "\n").trim();

        mails.push({
          uid: msg.uid,
          received_kst: kstDateTime(received),
          header_date_kst: parsed.date ? kstDateTime(parsed.date) : null,
          subject: parsed.subject || "",
          from: addr(parsed.from),
          to: addr(parsed.to),
          cc: addr(parsed.cc),
          seen: msg.flags?.has("\\Seen") ?? null,
          thread: Boolean(parsed.inReplyTo || parsed.references),
          attachments: (parsed.attachments || []).map((a) => ({
            filename: a.filename || "(이름 없음)",
            contentType: a.contentType,
          })),
          link_domains: [
            ...new Set(
              [...text.matchAll(/https?:\/\/([^\/\s)>"']+)/gi)].map((m) => m[1].toLowerCase())
            ),
          ],
          body: text.length > BODY_LIMIT ? text.slice(0, BODY_LIMIT) + "\n…(이하 생략)" : text,
          body_truncated: text.length > BODY_LIMIT,
        });
      }
    }
  } finally {
    lock.release();
  }
  await client.logout();

  mails.sort((a, b) => b.received_kst.localeCompare(a.received_kst));
  const result = { account: "네이버 계정", target_date: targetDate, fetched_kst: kstDateTime(new Date()), count: mails.length, mails };
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2), "utf8");
  console.log(`완료: ${targetDate} (KST) 수신 메일 ${mails.length}건`);
}

main().catch(async (err) => {
  const reason = err?.authenticationFailed
    ? "인증 실패"
    : ["ETIMEDOUT", "ECONNREFUSED", "ENOTFOUND", "ECONNRESET"].includes(err?.code)
      ? `서버 응답 없음 (${err.code})`
      : "기타 오류";
  console.error(`연결 실패 (사유: ${reason}) ${scrub(err?.responseText || err?.message)}`);
  try { await client.logout(); } catch {}
  process.exit(1);
});
