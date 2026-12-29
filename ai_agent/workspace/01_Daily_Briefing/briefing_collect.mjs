// 우기 — 일일 브리핑용 자료 수집 (읽기 전용)
//
// 사용법: node briefing_collect.mjs --out <결과 JSON 경로>
//   - 노션 캘린더(calendar.env): 오늘·내일 일정 조회 (본문의 장소·참석자 메모 포함)
//   - OpenWeather(weather.env): 서울 현재 날씨 + 오늘 남은 3시간 간격 예보
//   메일은 fetch_mail_range.mjs로 따로 가져옵니다.
//
// 안전 규칙:
//   - 조회만 합니다. 노션 일정을 만들거나 고치지 않습니다.
//   - 토큰, API 키, 데이터베이스 ID는 출력하지 않습니다.
//   - 설정 파일은 process.env에 올리지 않고 파일별로 따로 읽습니다.
//     (calendar.env와 email.env·briefing.env의 변수 이름이 같아 값이 섞이는 것을 막기 위함)

import path from "node:path";
import fs from "node:fs";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = path.resolve(here, "../../config");
const NOTION_VERSION = "2022-06-28";
const CAL = { title: "일정", date: "날짜", category: "카테고리", done: "완료" };
const LOC = { lat: 37.5665, lon: 126.978 }; // weather_check.md 3장 (서울)

const outIdx = process.argv.indexOf("--out");
const outPath = outIdx > 0 ? process.argv[outIdx + 1] : "";
if (!outPath) {
  console.error("사용법: node briefing_collect.mjs --out <결과 JSON 경로>");
  process.exit(2);
}

const secrets = [];
const scrub = (s) => secrets.reduce((acc, v) => acc.split(v).join("[비표시]"), String(s ?? ""));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readEnv(file) {
  const p = path.join(CONFIG, file);
  if (!fs.existsSync(p)) throw new Error(`${file} 파일 없음`);
  const env = parseEnv(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
  Object.values(env).filter((v) => v && v.length >= 8).forEach((v) => secrets.push(v));
  return env;
}

// KST 날짜·시각 도우미
const kst = (d) => new Date(d).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" }).replace(" ", "T") + "+09:00";
const now = new Date();
const today = kst(now).slice(0, 10);
const dayStart = (ymd, add = 0) => {
  const d = new Date(`${ymd}T00:00:00+09:00`);
  d.setUTCDate(d.getUTCDate() + add);
  return d;
};
const tomorrow = kst(dayStart(today, 1)).slice(0, 10);

// ── 노션 캘린더 ──────────────────────────────────────────
async function collectCalendar() {
  const env = readEnv("calendar.env");
  const token = env.NOTION_TOKEN || "";
  const dbId = ((env.NOTION_DATABASE_ID || "").match(/[0-9a-f]{32}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i) || [""])[0].replace(/-/g, "");
  if (!token || dbId.length !== 32) throw new Error("calendar.env 토큰 또는 데이터베이스 ID 값 없음·형식 오류");
  secrets.push(dbId);
  const headers = { Authorization: `Bearer ${token}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" };
  const api = async (method, url, body) => {
    for (let a = 0; a < 3; a++) {
      const res = await fetch(`https://api.notion.com/v1/${url}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
      if (res.status === 429) { await sleep(1000 * (a + 1)); continue; }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`노션 HTTP ${res.status} ${json.code || ""}`);
      return json;
    }
    throw new Error("노션 요청 한도 초과");
  };

  // 여러 날 일정(출장 등)도 잡히도록 30일 전 시작분부터 모레 0시 전 시작분까지 조회한 뒤 걸러 냄
  const from = dayStart(today, -30), to = dayStart(today, 2);
  const pages = [];
  let cursor;
  do {
    const q = await api("POST", `databases/${dbId}/query`, {
      page_size: 100, start_cursor: cursor,
      filter: { and: [
        { property: CAL.date, date: { on_or_after: from.toISOString() } },
        { property: CAL.date, date: { before: to.toISOString() } },
      ] },
      sorts: [{ property: CAL.date, direction: "ascending" }],
    });
    pages.push(...q.results);
    cursor = q.has_more ? q.next_cursor : undefined;
  } while (cursor);

  const plain = (arr) => (arr || []).map((t) => t.plain_text).join("");
  // 하루 끝까지 걸치는지 판단 (종료일이 없으면 시작일 하루)
  const covers = (start, end, ymd) => {
    const s = start.slice(0, 10) <= ymd;
    const e = (end || start).slice(0, 10) >= ymd;
    return s && e;
  };
  const toEvent = async (p) => {
    const pr = p.properties || {};
    const date = pr[CAL.date]?.date || {};
    let notes = [];
    try {
      const blocks = await api("GET", `blocks/${p.id}/children?page_size=50`);
      notes = blocks.results.map((b) => plain(b[b.type]?.rich_text)).filter(Boolean);
      await sleep(350);
    } catch { notes = ["(본문 조회 실패)"]; }
    return {
      title: plain(pr[CAL.title]?.title) || "(제목 없음)",
      category: pr[CAL.category]?.select?.name || "-",
      done: !!pr[CAL.done]?.checkbox,
      start: date.start || "",
      end: date.end || "",
      all_day: !!date.start && !date.start.includes("T"),
      notes,
    };
  };
  const pick = async (ymd) => {
    const list = [];
    for (const p of pages) {
      const d = p.properties?.[CAL.date]?.date;
      if (d?.start && covers(kstDate(d.start), d.end ? kstDate(d.end) : "", ymd)) list.push(await toEvent(p));
    }
    return list;
  };
  return { today: await pick(today), tomorrow: await pick(tomorrow) };
}
// 노션 날짜 문자열을 KST 날짜 문자열로 (시각 없는 종일 일정은 그대로)
function kstDate(s) { return s.includes("T") ? kst(s) : s; }

// ── 날씨 (OpenWeather) ───────────────────────────────────
async function collectWeather() {
  const env = readEnv("weather.env");
  const key = env.OPENWEATHER_API_KEY || "";
  if (!key) throw new Error("weather.env API 키 값 없음");
  const base = `lat=${LOC.lat}&lon=${LOC.lon}&units=metric&lang=kr&appid=${key}`;
  const get = async (url) => {
    const res = await fetch(`https://api.openweathermap.org/data/2.5/${url}?${base}`);
    if (!res.ok) throw new Error(`OpenWeather HTTP ${res.status}`);
    return res.json();
  };
  const cur = await get("weather");
  const fc = await get("forecast");
  const blocks = (fc.list || [])
    .map((b) => {
      const start = kst(b.dt * 1000);
      const endD = new Date((b.dt + 3 * 3600) * 1000);
      return {
        time: `${start.slice(11, 16)}-${kst(endD).slice(11, 16)}`,
        date: start.slice(0, 10),
        temp: b.main?.temp, temp_min: b.main?.temp_min, temp_max: b.main?.temp_max,
        humidity: b.main?.humidity,
        weather: b.weather?.[0]?.description || "",
        pop: Math.round((b.pop ?? 0) * 100),
        rain_mm: b.rain?.["3h"] ?? 0,
        snow_mm: b.snow?.["3h"] ?? 0,
        wind: b.wind?.speed,
        thunder: (b.weather || []).some((w) => w.id >= 200 && w.id < 300),
      };
    })
    .filter((b) => b.date === today);
  const temps = [cur.main?.temp, ...blocks.flatMap((b) => [b.temp_min, b.temp_max])].filter((v) => typeof v === "number");
  const winds = [cur.wind?.speed, ...blocks.map((b) => b.wind)].filter((v) => typeof v === "number");
  return {
    region: "서울",
    note: "최고·최저 기온과 강수량은 조회 시각 이후 오늘 남은 3시간 간격 예보와 현재 날씨로 계산한 값입니다.",
    current: {
      observed_kst: kst((cur.dt || 0) * 1000),
      weather: cur.weather?.[0]?.description || "",
      temp: cur.main?.temp, feels_like: cur.main?.feels_like, humidity: cur.main?.humidity, wind: cur.wind?.speed,
    },
    today_summary: {
      max: temps.length ? Math.max(...temps) : null,
      min: temps.length ? Math.min(...temps) : null,
      rain_mm: +blocks.reduce((s, b) => s + b.rain_mm, 0).toFixed(1),
      snow_mm: +blocks.reduce((s, b) => s + b.snow_mm, 0).toFixed(1),
      pop_max: blocks.length ? Math.max(...blocks.map((b) => b.pop)) : null,
      wind_max: winds.length ? Math.max(...winds) : null,
      precip_times: blocks.filter((b) => b.rain_mm > 0 || b.snow_mm > 0).map((b) => b.time),
      thunder: blocks.some((b) => b.thunder),
    },
    today_blocks: blocks,
  };
}

async function main() {
  const result = { fetched_kst: kst(now), date: today, tomorrow, calendar: null, weather: null, errors: [] };
  try { result.calendar = await collectCalendar(); } catch (e) { result.errors.push(`캘린더: ${scrub(e.message)}`); }
  try { result.weather = await collectWeather(); } catch (e) { result.errors.push(`날씨: ${scrub(e.message)}`); }
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2), "utf8");
  const c = result.calendar;
  console.log(`수집 완료 (${result.fetched_kst}) / 오늘 일정 ${c ? c.today.length : "-"}건 / 내일 일정 ${c ? c.tomorrow.length : "-"}건 / 날씨 ${result.weather ? "성공" : "실패"}`);
  if (result.errors.length) console.log(`실패 항목: ${result.errors.join("; ")}`);
}

main().catch((e) => { console.error(`수집 실패: ${scrub(e.message)}`); process.exit(1); });
