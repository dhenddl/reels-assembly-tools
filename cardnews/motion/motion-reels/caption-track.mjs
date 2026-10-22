// caption-track.mjs — 말 자막 층. 2026-10-13 신설 (릴스 세션 · 사용자 「넣어 보자」 — 벤치마킹 29편에서 셋 다 가졌고 우리만 없었다).
//
// ── 무엇 ─────────────────────────────────────────────────────────
// 말(합성 음성)의 어절 경계(words.json)를 2~6어절 묶음으로 나눠, 말하는 동안 화면 아래 자막 띠에 띄운다.
//   묶음 = 절(쉼표·마침표) 경계 또는 한 줄 글자 수 한도에서 끊는다 · 0.5s 보다 짧은 묶음은 다음 묶음과 합친다.
//   ★ 글자는 **말 대본 그대로**다 — 어절 경계 JSON 의 text 가 대본과 글자까지 같은지 voice.mjs 가 이미 본다(출처 = 말 대본).
//
// ── 자리 (safe-zone 측정에서만) ───────────────────────────────────
// 프레임 아래 650px(y 1270~)은 인스타 캡션·프로필 자리 → 자막은 그 위 띠(BAND)에 둔다.
// 버튼 열(y 848 아래 오른쪽)을 피해 **왼쪽 정렬 · 오른쪽 끝 ≤ 760**(1080 기준) — 장면 글자와 같은 「줄마다」 규칙.
// 자막을 켜면 render-full 이 장면 글자 구역 아래 끝을 BAND 위로 올린다(겹치지 않게).
//
// ── 그리는 법 ────────────────────────────────────────────────────
// 묶음마다 투명 PNG 한 장(Playwright · 같은 글꼴 · assertFontsResolve)을 만들고 render-full 이 ffmpeg overlay(enable=between)로 얹는다.
// 렌더 전에 각 묶음의 잉크 폭이 띠 폭을 넘는지 · 줄 수가 2 를 넘는지 · 글자 크기 46px 미만인지 본다(넘으면 멈춘다).
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadTheme, assertFontsResolve, rgba } from '../../palette.mjs';

export const BAND = { x0: 76, x1: 760, y0: 1130, y1: 1266 };   // 1080×1920 기준
export const SCENE_Y1 = 1110;                                 // 자막을 켜면 장면 글자 구역 아래 끝
const PX = 46, LH = 1.22, PAD_X = 20, PAD_Y = 10, MAX_LINES = 2;   // 46px = STANDARD 5 본문 하한 · 2줄 = 112 + 20 → 띠 136 안

/** 어절 → 묶음. words = [{text, t0, t1}] (말 대본 순서) · text = 말 대본 전체 · offset = 그 말이 깔리는 시각(초) */
export function chunkWords(words, text, { offset = 0, maxChars = 13, minDur = 0.5, from = 0, to = Infinity } = {}) {
  // ✏️ 2026-10-13 첫 시험: 글자 수로 끊었더니 절 끝 「줄까요」가 떨어져 다음 문장 머리에 붙었다 → **절 경계에서만** 끊고,
  //    절이 두 줄(maxChars×2)을 넘으면 그 절 안에서 어절 수를 고르게 나눈다.
  const clauses = []; let cur = [], pos = 0;
  for (const w of words) {
    const i = text.indexOf(w.text, pos); pos = i < 0 ? pos : i + w.text.length;
    cur.push(w);
    if (pos >= text.length || ',.?!'.includes(text[pos])) { clauses.push(cur); cur = []; }
  }
  if (cur.length) clauses.push(cur);
  const lim = maxChars * MAX_LINES, out = [];
  for (const cl of clauses) {
    const len = cl.map((x) => x.text).join(' ').length;
    const k = Math.max(1, Math.ceil(len / lim)), per = Math.ceil(cl.length / k);
    for (let j = 0; j < cl.length; j += per) out.push(cl.slice(j, j + per));
  }
  let chunks = out.map((ws) => ({ text: ws.map((x) => x.text).join(' '), t0: ws[0].t0 + offset, t1: ws[ws.length - 1].t1 + offset }));
  // 짧은 묶음은 다음과 합친다(글자 수 한도 안에서) — 0.5s 안에 바뀌면 못 읽는다
  for (let k = 0; k < chunks.length - 1; k++) {
    const c = chunks[k], n = chunks[k + 1];
    if (c.t1 - c.t0 < minDur && (c.text + ' ' + n.text).length <= lim) { n.text = c.text + ' ' + n.text; n.t0 = c.t0; chunks.splice(k, 1); k--; }
  }
  // 보이는 구간: 다음 묶음 시작까지(빈틈 없이 · 쉼이 길면 말 끝 + 0.6s) · 마지막은 말 끝 + 0.25s · from–to 밖은 자른다
  chunks.forEach((c, k) => { c.show0 = c.t0; c.show1 = k < chunks.length - 1 ? Math.min(chunks[k + 1].t0, c.t1 + 0.6) : c.t1 + 0.25; });
  return chunks.filter((c) => c.show1 > from && c.show0 < to).map((c) => ({ ...c, show0: Math.max(c.show0, from), show1: Math.min(c.show1, to) }));
}

/** 묶음마다 투명 PNG. 반환 [{ ...chunk, png, x, y, w, h, lines, inkW, px }] · 띠를 넘으면 throw */
export async function renderCaptionPngs(chunks, outDir, { W = 1080, H = 1920 } = {}) {
  const { palette: pal, fonts } = loadTheme({});
  const s = W / 1080, band = { x0: BAND.x0 * s, x1: BAND.x1 * s, y0: BAND.y0 * s, y1: BAND.y1 * s };
  mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
      html,body{margin:0;background:transparent}
      #c{position:absolute;left:${band.x0}px;max-width:${band.x1 - band.x0}px;box-sizing:border-box;padding:${PAD_Y * s}px ${PAD_X * s}px;
        background:${rgba(pal.bg, 0.86)};border-radius:${14 * s}px;color:${pal.text};font-family:${fonts.sans};font-weight:800;
        font-size:${PX * s}px;line-height:${LH};word-break:keep-all;overflow-wrap:break-word;letter-spacing:-0.5px}
      </style></head><body><div id="c"></div></body></html>`, { waitUntil: 'networkidle' });
    await assertFontsResolve(page, fonts);
    const res = [];
    for (const [k, c] of chunks.entries()) {
      const m = await page.evaluate(([t, bottom]) => {
        const el = document.getElementById('c'); el.textContent = t; el.style.top = '0px';
        const r0 = el.getBoundingClientRect(), y = bottom - r0.height; el.style.top = y + 'px';
        const r = el.getBoundingClientRect(), lh = parseFloat(getComputedStyle(el).lineHeight);
        return { x: r.left, y: r.top, w: r.width, h: r.height, lines: Math.round((r.height - 2 * parseFloat(getComputedStyle(el).paddingTop)) / lh) };
      }, [c.text, band.y1]);
      if (m.lines > MAX_LINES) throw new Error(`자막 「${c.text}」 이 ${m.lines}줄 — ${MAX_LINES}줄까지(묶음을 줄인다)`);
      if (m.x + m.w > band.x1 + 0.5 || m.y < band.y0 - 0.5) throw new Error(`자막 「${c.text}」 이 띠 밖 (${m.x.toFixed(0)},${m.y.toFixed(0)}) ${m.w.toFixed(0)}×${m.h.toFixed(0)}`);
      const png = join(outDir, `cap-${String(k).padStart(3, '0')}.png`);
      const clip = { x: Math.floor(m.x), y: Math.floor(m.y), width: Math.ceil(m.w) + 1, height: Math.ceil(m.h) + 1 };
      clip.width += clip.width % 2; clip.height += clip.height % 2;
      await page.screenshot({ path: png, omitBackground: true, clip });
      res.push({ ...c, png, x: clip.x, y: clip.y, w: clip.width, h: clip.height, lines: m.lines, px: PX * s });
    }
    return res;
  } finally { await browser.close(); }
}

/** ffmpeg filter 조각 — base 라벨 위에 자막 PNG(입력 번호 idx0 부터)를 시간 창마다 얹는다. 반환 { filters, out } */
export function overlayFilters(caps, baseLabel, idx0) {
  const f = []; let last = baseLabel;
  caps.forEach((c, k) => {
    const o = `[cap${k}]`;
    f.push(`${last}[${idx0 + k}:v]overlay=${c.x}:${c.y}:enable='between(t,${c.show0.toFixed(3)},${(c.show1 - 0.001).toFixed(3)})'${o}`);
    last = o;
  });
  return { filters: f, out: last };
}
