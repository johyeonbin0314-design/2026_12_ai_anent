// 우기 — 네이버 계정 메일 발송 스크립트 (사용자 승인 건만 1통씩 발송)
//
// 사용법: node send_naver_mail.mjs --to <받는 주소> --subject <제목> --body-file <본문 텍스트 파일> [--dry-run]
//   --dry-run: 발송하지 않고 받는 사람·제목·본문만 확인
//
// 안전 규칙 (README 4.2, email_write.md 6장):
//   - 사용자가 받는 사람·제목·본문을 승인한 메일만 보냅니다. 받는 사람은 1명만 허용합니다.
//   - 첨부파일은 보내지 않습니다.
//   - 계정 정보는 화면에 출력하지 않습니다. 오류 메시지에서도 지웁니다.

import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import nodemailer from "nodemailer";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.resolve(here, "../../config/email.env");

const { values: a } = parseArgs({
  options: { to: { type: "string" }, subject: { type: "string" }, "body-file": { type: "string" }, "dry-run": { type: "boolean" } },
});
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
if (!a.to || !EMAIL_RE.test(a.to) || !a.subject || !a["body-file"]) {
  console.error("입력 확인 필요: 받는 주소 1개(형식 확인), 제목, 본문 파일이 필요합니다.");
  process.exit(2);
}
const body = fs.readFileSync(a["body-file"], "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
if (!body) { console.error("입력 확인 필요: 본문이 비어 있습니다."); process.exit(2); }

if (a["dry-run"]) {
  console.log(`[검사만] 받는 사람: ${a.to}\n제목: ${a.subject}\n본문 ${body.length}자\n----\n${body}\n----`);
  process.exit(0);
}

process.loadEnvFile(ENV_FILE);
const user = process.env.NAVER_EMAIL;
const pass = process.env.NAVER_PASSWORD;
if (!user || !pass) { console.error("설정 확인 필요: 네이버 계정 이메일 또는 비밀번호 — 값 없음"); process.exit(3); }
const scrub = (t) => [user, pass].reduce((s, v) => s.split(v).join("[인증 정보 비표시]"), String(t ?? ""));

const transporter = nodemailer.createTransport({ host: "smtp.naver.com", port: 465, secure: true, auth: { user, pass } });
try {
  const info = await transporter.sendMail({ from: user, to: a.to, subject: a.subject, text: body });
  const accepted = (info.accepted || []).length, rejected = (info.rejected || []).length;
  console.log(`발송 결과: 받는 사람 ${a.to} / 수락 ${accepted}건 / 거부 ${rejected}건 / 서버 응답 ${scrub(info.response).slice(0, 60)}`);
  if (!accepted || rejected) process.exit(1);
} catch (e) {
  const reason = e?.code === "EAUTH" ? "인증 실패 (네이버 메일 환경설정에서 SMTP 사용 설정 필요할 수 있음)" : e?.code || "기타 오류";
  console.error(`발송 실패 (사유: ${reason}) ${scrub(e?.response || e?.message)}`);
  process.exit(1);
}
