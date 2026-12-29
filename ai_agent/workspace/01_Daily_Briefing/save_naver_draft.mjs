// 우기 — 네이버 메일 임시보관함에 초안 저장 스크립트 (발송하지 않음)
//
// 사용법:
//   node save_naver_draft.mjs --list-folders                         메일함 목록과 임시보관함 위치만 확인
//   node save_naver_draft.mjs --subject <제목> --body-file <본문 파일> [--to <받는 주소>] [--dry-run]
//
// 안전 규칙 (README 4.2, email_write.md 6장):
//   - 임시보관함에 새 초안 1통을 추가만 합니다. 발송·삭제·이동·기존 메일 수정을 하지 않습니다.
//   - 첨부파일은 넣지 않습니다.
//   - 계정 정보는 화면에 출력하지 않습니다. 오류 메시지에서도 지웁니다.

import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ImapFlow } from "imapflow";
import MailComposer from "nodemailer/lib/mail-composer/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.resolve(here, "../../config/email.env");

const { values: a } = parseArgs({
  options: {
    "list-folders": { type: "boolean" }, to: { type: "string" }, subject: { type: "string" },
    "body-file": { type: "string" }, "dry-run": { type: "boolean" },
  },
});
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
let body = "";
if (!a["list-folders"]) {
  if (!a.subject || !a["body-file"] || (a.to && !EMAIL_RE.test(a.to))) {
    console.error("입력 확인 필요: 제목과 본문 파일이 필요하고, 받는 주소는 1개(형식 확인)만 넣을 수 있습니다.");
    process.exit(2);
  }
  body = fs.readFileSync(a["body-file"], "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
  if (!body) { console.error("입력 확인 필요: 본문이 비어 있습니다."); process.exit(2); }
  if (a["dry-run"]) {
    console.log(`[검사만] 받는 사람: ${a.to || "(비어 있음)"}\n제목: ${a.subject}\n본문 ${body.length}자\n----\n${body}\n----`);
    process.exit(0);
  }
}

process.loadEnvFile(ENV_FILE);
const user = process.env.NAVER_EMAIL, pass = process.env.NAVER_PASSWORD, host = process.env.NAVER_IMAP_SERVER;
if (!user || !pass || !host) { console.error("설정 확인 필요: 네이버 계정 정보 — 값 없음"); process.exit(3); }
const scrub = (t) => [user, pass].reduce((s, v) => s.split(v).join("[인증 정보 비표시]"), String(t ?? ""));

const client = new ImapFlow({ host, port: 993, secure: true, auth: { user, pass }, logger: false });
try {
  await client.connect();
  const folders = await client.list();
  const drafts = folders.find((f) => f.specialUse === "\\Drafts") || folders.find((f) => /임시|draft/i.test(f.name));
  if (a["list-folders"]) {
    console.log(folders.map((f) => `${f.path}${f.specialUse ? ` (${f.specialUse})` : ""}`).join("\n"));
    console.log(`임시보관함: ${drafts ? drafts.path : "찾지 못함"}`);
  } else {
    if (!drafts) throw new Error("임시보관함 폴더를 찾지 못함");
    const raw = await new MailComposer({ from: user, ...(a.to ? { to: a.to } : {}), subject: a.subject, text: body }).compile().build();
    const res = await client.append(drafts.path, raw, ["\\Draft", "\\Seen"]);
    // 저장 확인: 방금 넣은 메일의 제목을 다시 읽어 대조
    const lock = await client.getMailboxLock(drafts.path, { readOnly: true });
    let ok = false;
    try {
      if (res?.uid) {
        const msg = await client.fetchOne(String(res.uid), { envelope: true }, { uid: true });
        ok = msg?.envelope?.subject === a.subject;
      }
    } finally { lock.release(); }
    console.log(`저장 결과: 폴더 ${drafts.path} / 받는 사람 ${a.to || "(비어 있음)"} / 제목 대조 ${ok ? "일치" : "확인 못함"}`);
    if (!ok) process.exitCode = 1;
  }
  await client.logout();
} catch (e) {
  const reason = e?.authenticationFailed ? "인증 실패" : e?.code || "기타 오류";
  console.error(`임시저장 실패 (사유: ${reason}) ${scrub(e?.responseText || e?.message)}`);
  try { await client.logout(); } catch {}
  process.exit(1);
}
