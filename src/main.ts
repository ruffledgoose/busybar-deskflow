import { device } from "@shared/device";
import type { DisplayDrawParams } from "@busy-app/busy-lib";
import manifest from "./appmeta/manifest.json";
import { DEFAULTS, DESK, DESK_CM, PHASE_MIN, type Config } from "./config";

const APP = manifest.id;

type Element = NonNullable<DisplayDrawParams["elements"]>[number];
type Rgb = readonly [number, number, number];
type Phase = "sit" | "stand";
type Screen = "home" | "run";

/** Phase colors; the badge glows in these like the BUSY badge glows red. */
const COLOR: Record<Phase | "error" | "warn" | "crit" | "lock", Rgb> = {
  sit: [40, 120, 255],
  stand: [255, 130, 20],
  error: [255, 40, 40],
  warn: [255, 195, 0],
  crit: [255, 45, 30],
  lock: [255, 195, 30],
};

const LED_WARN = "#FFCC00FF";
const LED_RED = "#FF2020FF";
/** Minimum gap between LED blink triggers so fast display animations don't make it flicker. */
const LED_PULSE_MS = 2000;

/** How long the total length + phase-colored time stay visible after turning the wheel. */
const ADJUST_SEC = 2;
/** Last seconds of pre-warning that turn red (display + LED). */
const CRIT_SEC = 5;
/** Frame interval for hazard stripe scrolling during pre-warning (~6.6 FPS). */
const WARN_FRAME_MS = 150;
/** Frame interval for the living shimmer in the running badge (~10 FPS). */
const SHIMMER_FRAME_MS = 100;
/** Frame interval for the one-shot padlock snap-shut animation. */
const LOCK_FRAME_MS = 140;

/**
 * While the desk moves (a few seconds) the badge is redrawn ten times a second for the
 * elevator animation. The height is read one request after the other, only to notice
 * when the desk has arrived: readings reach the bar about a second late (measured),
 * too late to show them as numbers.
 */
const MOVE_FRAME_MS = 100;
const MOVE_ANIM_DELAY_MS = 600;
const MOVE_ANIM_MS = 10000;
const MOVE_SETTLE_MS = 2000;
const MOVE_NO_START_MS = 8000;
const MOVE_MAX_MS = 60000;

// Layout on the 72×16 front display.
const BADGE_W = 37;
const RIGHT_X = 39;
const RIGHT_W = 72 - RIGHT_X; // 33 px
const RIGHT_MID = RIGHT_X + Math.floor(RIGHT_W / 2); // 55
const RIM_OPACITY = 55;

/** A phase and its time left, to go back to when a move is undone. */
interface Resume {
  phase: Phase;
  left: number;
}

interface Move {
  to: Phase;
  p0: number;
  back: Resume;
  cm: number;
  read: boolean;
  startedMs: number;
  lastChangeMs: number;
  changed: boolean;
  flow: number;
  errors: number;
}

interface Halt {
  from: Phase;
  to: Phase;
  p: number;
  back: Resume;
}

/** Manual mode (moveDesk off): waiting for the user to adjust the desk and press OK. */
interface Confirm {
  to: Phase;
  flow: number;
}

interface DailyStats {
  day: string;
  sitSec: number;
  standSec: number;
}

interface State {
  screen: Screen;
  homeFocus: Phase;
  deskPhase: Phase | null;
  lastCm: number | null;
  phase: Phase;
  /** Unix seconds when the running phase ends, null while paused or waiting at 00:00. */
  endsAt: number | null;
  /** Seconds left while paused. */
  pausedLeft: number;
  /** Length of the current phase in seconds, wheel adjustments included. */
  runSec: number;
  error: boolean;
  /** Unix seconds until which the total length + colored time are shown (wheel feedback). */
  adjustingUntil: number;
  /** Meeting lock: prevents automatic desk movement when the timer hits 00:00. */
  locked: boolean;
  /** True once the timer hit 00:00 while locked and is waiting to be unlocked. */
  lockWaiting: boolean;
  /** One-shot snap-shut animation step (0..3), null when finished. */
  lockAnim: number | null;
  /** Scrolling step for the W1 hazard stripes during pre-warning. */
  warnStep: number;
  /** Animation step for the living badge shimmer while running. */
  shimmerStep: number;
  move: Move | null;
  halt: Halt | null;
  confirm: Confirm | null;
  stats: DailyStats;
}

let cfg: Config = { ...DEFAULTS };
let settingsVersion = 1;
const lengths: Record<Phase, number> = { sit: DEFAULTS.sitMin * 60, stand: DEFAULTS.standMin * 60 };
const heights: Record<Phase, number> = { sit: DESK_CM.sit, stand: DESK_CM.stand };

const nowSec = (): number => Math.floor(Date.now() / 1000);
const other = (p: Phase): Phase => (p === "sit" ? "stand" : "sit");

function todayKey(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${y}-${m < 10 ? "0" : ""}${m}-${day < 10 ? "0" : ""}${day}`;
}

function report(err: unknown): void {
  console.error(`${APP}: ${err instanceof Error ? err.message : String(err)}`);
}

const num = (v: unknown, fallback: number, min: number, max: number): number =>
  typeof v === "number" && v >= min && v <= max ? v : fallback;
const int = (v: unknown, fallback: number, min: number, max: number): number => Math.round(num(v, fallback, min, max));

// ---------------------------------------------------------------- settings

async function loadConfig(): Promise<Config> {
  const doc = await device.AppsSettingsGet({ app_id: APP });
  if (typeof doc.version === "number") settingsVersion = doc.version;
  const v = (doc.values ?? {}) as Record<string, unknown>;
  const host = typeof v.desk_host === "string" && v.desk_host.trim() ? v.desk_host.trim() : DEFAULTS.deskHost;
  return {
    deskHost: host,
    standingAboveCm: int(v.standing_above_cm, DEFAULTS.standingAboveCm, 60, 130),
    moveDesk: typeof v.move_desk === "boolean" ? v.move_desk : DEFAULTS.moveDesk,
    sitMin: int(v.sit_min, DEFAULTS.sitMin, PHASE_MIN.min, PHASE_MIN.max),
    standMin: int(v.stand_min, DEFAULTS.standMin, PHASE_MIN.min, PHASE_MIN.max),
    prewarnSec: int(v.prewarn_sec, DEFAULTS.prewarnSec, 0, 120),
    animated: typeof v.animated === "boolean" ? v.animated : DEFAULTS.animated,
  };
}

/** Syncs sit/stand lengths back to app settings so the web UI stays in step. */
function syncSettings(): void {
  cfg.sitMin = Math.round(lengths.sit / 60);
  cfg.standMin = Math.round(lengths.stand / 60);
  void device
    .AppsSettingsSet({
      app_id: APP,
      settings: {
        version: settingsVersion,
        values: {
          desk_host: cfg.deskHost,
          standing_above_cm: cfg.standingAboveCm,
          move_desk: cfg.moveDesk,
          sit_min: cfg.sitMin,
          stand_min: cfg.standMin,
          prewarn_sec: cfg.prewarnSec,
          animated: cfg.animated,
        },
      },
    })
    .catch(report);
}

function deskBase(): string {
  let host = cfg.deskHost.replace(/\/+$/, "");
  if (host.indexOf("://") < 0) host = `http://${host}`;
  return host;
}

// ---------------------------------------------------------------- saved state

interface Saved {
  sitSec: number;
  standSec: number;
  sitCm: number;
  standCm: number;
  stats: DailyStats;
}

const SAVE_KEY = "deskflow_v1";

function save(s: State): void {
  const data: Saved = {
    sitSec: lengths.sit,
    standSec: lengths.stand,
    sitCm: heights.sit,
    standCm: heights.stand,
    stats: s.stats,
  };
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify(data));
  } catch (e) {
    report(e);
  }
}

function loadSaved(): Saved | null {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<Saved>;
    const lo = PHASE_MIN.min * 60;
    const hi = PHASE_MIN.max * 60;
    const today = todayKey();
    const st = d.stats;
    const stats: DailyStats =
      st && st.day === today
        ? { day: today, sitSec: Math.max(0, int(st.sitSec, 0, 0, 86400)), standSec: Math.max(0, int(st.standSec, 0, 0, 86400)) }
        : { day: today, sitSec: 0, standSec: 0 };
    return {
      sitSec: int(d.sitSec, PHASE_MIN.default * 60, lo, hi),
      standSec: int(d.standSec, PHASE_MIN.default * 60, lo, hi),
      sitCm: num(d.sitCm, DESK_CM.sit, 40, 140),
      standCm: num(d.standCm, DESK_CM.stand, 40, 140),
      stats,
    };
  } catch (e) {
    report(e);
    return null;
  }
}

// ---------------------------------------------------------------- desk

function post(url: string): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "Content-Length": "0" }, body: "" });
}

async function pressButton(id: string): Promise<void> {
  const res = await post(`${deskBase()}/button/${encodeURIComponent(id)}/press`);
  if (!res.ok) throw new Error(`button ${res.status}`);
}

async function readHeight(): Promise<number> {
  const res = await fetch(`${deskBase()}/sensor/${encodeURIComponent(DESK.heightSensor)}`);
  if (!res.ok) throw new Error(`height ${res.status}`);
  const body = (await res.json()) as { value?: number };
  if (typeof body.value !== "number") throw new Error("height: no value");
  return body.value;
}

// ---------------------------------------------------------------- drawing helpers

const hex2 = (n: number): string => (n < 16 ? "0" : "") + n.toString(16).toUpperCase();
const shade = (c: Rgb, f: number): Rgb => [
  Math.min(255, Math.round(c[0] * f)),
  Math.min(255, Math.round(c[1] * f)),
  Math.min(255, Math.round(c[2] * f)),
];

function hsv(c: Rgb): [number, number, number] {
  const r = c[0] / 255;
  const g = c[1] / 255;
  const b = c[2] / 255;
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  return [(h * 60 + 360) % 360, max === 0 ? 0 : d / max, max];
}

function fromHsv(h: number, s: number, v: number): Rgb {
  const f = (n: number): number => {
    const k = (n + h / 60) % 6;
    return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return [f(5), f(3), f(1)];
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  const x = hsv(a);
  const y = hsv(b);
  let dh = y[0] - x[0];
  if (dh > 180) dh -= 360;
  if (dh < -180) dh += 360;
  return fromHsv((x[0] + dh * t + 360) % 360, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t);
}

const rgb6 = (c: Rgb): string => `#${hex2(c[0])}${hex2(c[1])}${hex2(c[2])}`;
const rgba = (c: Rgb): string => `${rgb6(c)}FF`;

function mmss(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m < 10 ? "0" : ""}${m}:${s < 10 ? "0" : ""}${s}`;
}

function hhmm(sec: number): string {
  const totalMin = Math.floor(sec / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h ${m < 10 ? "0" : ""}${m}m` : `${m}m`;
}

// ---------------------------------------------------------------- pixel art & XPMs

const GLYPH: Record<string, string[]> = {
  S: [".####", "#####", "##...", "####.", ".####", "...##", "...##", "#####", "####."],
  I: ["##", "##", "##", "##", "##", "##", "##", "##", "##"],
  T: ["######", "######", "..##..", "..##..", "..##..", "..##..", "..##..", "..##..", "..##.."],
  A: [".###.", "#####", "##.##", "##.##", "#####", "#####", "##.##", "##.##", "##.##"],
  N: ["##..##", "###.##", "######", "######", "##.###", "##..##", "##..##", "##..##", "##..##"],
  D: ["####.", "#####", "##.##", "##.##", "##.##", "##.##", "##.##", "#####", "####."],
};

function wordmark(word: string): { data: string; width: number } {
  const rows: string[] = [];
  for (let r = 0; r < 9; r++) {
    let row = "";
    for (let i = 0; i < word.length; i++) row += (i ? "." : "") + GLYPH[word[i]][r];
    rows.push(row);
  }
  const width = rows[0].length;
  return { data: `! XPM2\n${width} 9 2 1\n. c none\n# c #FFFFFF\n${rows.join("\n")}`, width };
}

const WORD: Record<Phase, { data: string; width: number }> = { sit: wordmark("SIT"), stand: wordmark("STAND") };

/** Bold 6×8 digits for the W1 textured warning sign (symmetrically framed inside 16 px). */
const DIGIT_8: Record<string, string[]> = {
  "0": [".####.", "######", "##..##", "##.###", "###.##", "##..##", "######", ".####."],
  "1": ["..##..", ".###..", "####..", "..##..", "..##..", "..##..", "######", "######"],
  "2": [".####.", "######", "....##", "..###.", ".##...", "##....", "######", "######"],
  "3": [".####.", "######", "....##", "..###.", "....##", "##..##", "######", ".####."],
  "4": ["...##.", "..###.", ".####.", "##.##.", "######", "######", "...##.", "...##."],
  "5": ["######", "######", "##....", "#####.", "....##", "##..##", "######", ".####."],
  "6": [".####.", "######", "##....", "#####.", "##..##", "##..##", "######", ".####."],
  "7": ["######", "######", "....##", "...##.", "..##..", ".##...", ".##...", ".##..."],
  "8": [".####.", "######", "##..##", ".####.", "##..##", "##..##", "######", ".####."],
  "9": [".####.", "######", "##..##", ".#####", "....##", "##..##", "######", ".####."],
};

/** 9×8 padlock frames: open -> closing -> closed + sparkle -> closed. */
const LOCK_FRAMES: string[][] = [
  ["....###..", "...#...#.", "...#.....", ".#######.", ".###.###.", ".###.###.", ".#######.", "........."],
  ["...###...", "..#...#..", "..#......", ".#######.", ".###.###.", ".###.###.", ".#######.", "........."],
  ["s..###..s", "..#...#..", "..#...#..", ".#######.", ".###.###.", ".###.###.", ".#######.", ".s.....s."],
  ["...###...", "..#...#..", "..#...#..", ".#######.", ".###.###.", ".###.###.", ".#######.", "........."],
];

function lockBitmap(step: number, c: Rgb): string {
  const rows = LOCK_FRAMES[Math.min(step, LOCK_FRAMES.length - 1)];
  const spark = rgb6(COLOR.lock);
  return (
    `! XPM2\n9 8 3 1\n. c none\n# c ${rgb6(c)}\ns c ${spark}\n` +
    rows.join("\n")
  );
}

const CHEV_UP = ["..#..", ".###.", "##.##", "#...#"];
const CHEV_DN = [...CHEV_UP].reverse();

/** 5×16 strip with two cascading chevrons scrolling in travel direction. */
function chevronStripBitmap(c: Rgb, up: boolean, flow: number): string {
  const chev = up ? CHEV_UP : CHEV_DN;
  const grid: string[][] = [];
  for (let y = 0; y < 16; y++) grid.push([".", ".", ".", ".", "."]);
  for (let k = 0; k < 2; k++) {
    const offset = (flow + k * 8) % 16;
    const cy = up ? 14 - offset : offset - 2;
    const bright = Math.abs(cy - 6) <= 4 ? "a" : "b";
    for (let r = 0; r < chev.length; r++) {
      const yy = cy + r;
      if (yy < 0 || yy >= 16) continue;
      for (let i = 0; i < 5; i++) {
        if (chev[r][i] === "#") grid[yy][i] = bright;
      }
    }
  }
  const rows = grid.map((r) => r.join("")).join("\n");
  return `! XPM2\n5 16 3 1\n. c none\na c ${rgb6(c)}\nb c ${rgb6(shade(c, 0.4))}\n${rows}`;
}

function hash(a: number, b: number): number {
  let h = (Math.imul(a, 374761393) + Math.imul(b, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Fast 32-bit string hash so we never keep full XPM/JSON copies in the diff map. */
function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Compact fingerprint of an Element for diffing (avoids JSON.stringify on large XPMs). */
function elementSig(el: Element): string {
  const d = el.display ?? "f";
  if (el.type === "xpmbitmap") {
    return `x:${d}:${el.x}:${el.y}:${el.opacity ?? 100}:${el.z_index ?? 0}:${el.data.length}:${hashStr(el.data)}`;
  }
  if (el.type === "text") {
    return `t:${d}:${el.x}:${el.y}:${el.font}:${el.align ?? ""}:${el.color ?? ""}:${el.text}`;
  }
  if (el.type === "rectangle") {
    return `r:${d}:${el.x}:${el.y}:${el.width}:${el.height}:${el.border_width ?? 0}:${el.border_color ?? ""}:${el.fill_colors ? el.fill_colors[0] : ""}`;
  }
  return JSON.stringify(el);
}

/** Pre-allocated row buffers to avoid ~1,200 temporary string allocations per frame in JerryScript. */
const badgeRowA = new Array<string>(BADGE_W);
const badgeRowB = new Array<string>(BADGE_W);
const badgeRowsA = new Array<string>(16);
const badgeRowsB = new Array<string>(16);
const warnRow = new Array<string>(RIGHT_W);
const warnRows = new Array<string>(16);

/** Single-entry cache so wheel turns & unchanged frames skip the 37×16 pixel loop. */
let cachedBadgeKey = "";
let cachedBadgeTex: { full: string; rim: string } = { full: "", rim: "" };

/**
 * Progress badge (37×16), matching the official BUSY timer:
 * - Elapsed (left of `elapsedX`): rich saturated phase color with a top-to-bottom glow
 *   gradient and fine per-pixel glimmer when animated.
 * - Remaining (right of `elapsedX`): bright glowing rim with dark interior and soft sparks.
 * Set `withRim = true` only during elevator slides so words can pass behind the rim.
 */
function badgeTexture(c: Rgb, seed: number, progress = 1, flow = 0, withRim = false): { full: string; rim: string } {
  const h = 16;
  const w = BADGE_W;
  const elapsed = 1 - Math.max(0, Math.min(1, progress));
  const elapsedX = Math.round(w * elapsed);
  const key = `${c[0]},${c[1]},${c[2]}:${seed}:${elapsedX}:${flow}:${withRim ? 1 : 0}`;
  if (key === cachedBadgeKey) return cachedBadgeTex;
  const tFill = seed * 0.2;
  const tSpark = seed * 0.32;
  for (let y = 0; y < h; y++) {
    const vGrad = 1 - y / 15;
    for (let i = 0; i < w; i++) {
      const edge = Math.min(i, y, w - 1 - i, h - 1 - y);
      if ((i === 0 || i === w - 1) && (y === 0 || y === h - 1)) {
        badgeRowA[i] = ".";
        if (withRim) badgeRowB[i] = ".";
        continue;
      }
      const h0 = hash(i * 31 + 7, y + flow);
      const r0 = (h0 >>> 8) / 16777216;
      const filled = i < elapsedX;
      if (filled) {
        const glimmer = (h0 & 3) === 0 ? Math.sin(tFill + (h0 & 255)) * 0.14 : 0;
        const level = vGrad + glimmer;
        const tone = level > 0.72 ? "a" : level > 0.45 ? "b" : level > 0.2 ? "c" : "d";
        if (edge === 0) {
          const ch = y === 0 ? "a" : y === h - 1 ? "d" : tone;
          badgeRowA[i] = ch;
          if (withRim) badgeRowB[i] = ch;
        } else if (edge === 1) {
          badgeRowA[i] = tone;
          if (withRim) badgeRowB[i] = tone;
        } else {
          badgeRowA[i] = tone;
          if (withRim) badgeRowB[i] = ".";
        }
      } else {
        const twinkle = (h0 & 7) === 0 && Math.sin(tSpark + (h0 & 255)) > 0.45;
        if (edge === 0) {
          const ch = twinkle ? "a" : r0 < 0.55 ? "a" : r0 < 0.85 ? "b" : "c";
          badgeRowA[i] = ch;
          if (withRim) badgeRowB[i] = ch;
        } else if (edge === 1) {
          const ch = twinkle ? "b" : r0 < 0.25 ? "c" : r0 < 0.6 ? "f" : "g";
          badgeRowA[i] = ch;
          if (withRim) badgeRowB[i] = ch;
        } else {
          badgeRowA[i] = twinkle ? "e" : r0 < 0.05 ? "f" : "h";
          if (withRim) badgeRowB[i] = ".";
        }
      }
    }
    badgeRowsA[y] = badgeRowA.join("");
    if (withRim) badgeRowsB[y] = badgeRowB.join("");
  }
  const header =
    `! XPM2\n${w} ${h} 9 1\n. c none\n` +
    `a c ${rgb6(c)}\n` +
    `b c ${rgb6(shade(c, 0.82))}\n` +
    `c c ${rgb6(shade(c, 0.6))}\n` +
    `d c ${rgb6(shade(c, 0.4))}\n` +
    `e c ${rgb6(shade(c, 0.42))}\n` +
    `f c ${rgb6(shade(c, 0.24))}\n` +
    `g c ${rgb6(shade(c, 0.14))}\n` +
    `h c ${rgb6(shade(c, 0.06))}\n`;
  cachedBadgeKey = key;
  cachedBadgeTex = {
    full: header + badgeRowsA.join("\n"),
    rim: withRim ? header + badgeRowsB.join("\n") : "",
  };
  return cachedBadgeTex;
}

function badgeLayers(c: Rgb, seed: number, progress = 1, flow = 0, withRim = false): Element[] {
  const tex = badgeTexture(c, seed, progress, flow, withRim);
  if (!withRim) return [{ id: "tex", type: "xpmbitmap", data: tex.full, x: 0, y: 0, z_index: 1 }];
  return [
    { id: "tex", type: "xpmbitmap", data: tex.full, x: 0, y: 0, z_index: 1 },
    { id: "rim", type: "xpmbitmap", data: tex.rim, x: 0, y: 0, opacity: RIM_OPACITY, z_index: 3 },
  ];
}

function badge(c: Rgb, seed: number, phase: Phase, progress = 1, opacity = 100): Element[] {
  const word = WORD[phase];
  return [
    ...badgeLayers(c, seed, progress, 0, false),
    { id: "word", type: "xpmbitmap", data: word.data, x: Math.floor((BADGE_W - word.width) / 2), y: 4, opacity, z_index: 2 },
  ];
}

let cachedWarnKey = "";
let cachedWarnXpm = "";

/**
 * W1 Textured Hazard Sign (33×16): solid top/bottom/side frame, moving diagonal
 * yellow/black stripes on rows 1..2 and 13..14, grainy glowing yellow (or red in
 * last 5 s) body, and bold 6×8 countdown digits symmetrically centered on rows 4..11.
 */
function warningSignBitmap(sec: number, step: number, critical: boolean): string {
  const key = `${sec}:${step}:${critical ? 1 : 0}`;
  if (key === cachedWarnKey) return cachedWarnXpm;
  const w = RIGHT_W;
  const h = 16;
  const base = critical ? COLOR.crit : COLOR.warn;
  const s = `${sec < 10 ? "0" : ""}${Math.min(99, Math.max(0, sec))}`;
  const d0 = DIGIT_8[s[0]];
  const d1 = DIGIT_8[s[1]];
  // Two 6px digits with 2px gap = 14px, centered in 33px -> x0 = 9
  const x0 = Math.floor((w - 14) / 2);
  const y0 = 4;

  for (let y = 0; y < h; y++) {
    let xh = hash(40 + Math.floor(step / 2), y) || 1;
    for (let i = 0; i < w; i++) {
      xh ^= xh << 13;
      xh ^= xh >>> 17;
      xh ^= xh << 5;
      xh >>>= 0;
      const r = xh / 4294967296;
      if ((i === 0 || i === w - 1) && (y === 0 || y === h - 1)) {
        warnRow[i] = ".";
        continue;
      }
      // Solid outer frame (row 0, row 15, col 0, col w-1).
      if (y === 0 || y === h - 1 || i === 0 || i === w - 1) {
        warnRow[i] = "a";
        continue;
      }
      // Animated diagonal hazard stripes one row inward (rows 1..2 and 13..14).
      if (y === 1 || y === 2 || y === 13 || y === 14) {
        const stripe = (((i + y + step) % 6) + 6) % 6 < 3;
        warnRow[i] = stripe ? "a" : "k";
        continue;
      }
      // Bold 6×8 digits on rows 4..11 (1 px breathing room on rows 3 and 12).
      const dy = y - y0;
      let isDigit = false;
      if (dy >= 0 && dy < 8) {
        const dx0 = i - x0;
        const dx1 = i - (x0 + 8);
        if (dx0 >= 0 && dx0 < 6 && d0[dy][dx0] === "#") isDigit = true;
        else if (dx1 >= 0 && dx1 < 6 && d1[dy][dx1] === "#") isDigit = true;
      }
      warnRow[i] = isDigit ? "t" : r < 0.25 ? "c" : r < 0.7 ? "b" : "a";
    }
    warnRows[y] = warnRow.join("");
  }
  const textCol = critical ? "#FFFFFF" : "#0C0C0C";
  cachedWarnKey = key;
  cachedWarnXpm =
    `! XPM2\n${w} ${h} 6 1\n. c none\n` +
    `a c ${rgb6(base)}\n` +
    `b c ${rgb6(shade(base, 0.92))}\n` +
    `c c ${rgb6(shade(base, 0.8))}\n` +
    `k c #12100C\n` +
    `t c ${textCol}\n` +
    warnRows.join("\n");
  return cachedWarnXpm;
}

// ---------------------------------------------------------------- frames

function moveProgress(m: Move, nowMs: number): number {
  return Math.max(0, Math.min(1, m.p0 + (nowMs - m.startedMs - MOVE_ANIM_DELAY_MS) / MOVE_ANIM_MS));
}

function slideBadge(from: Phase, to: Phase, p: number, c: Rgb, flow: number): Element[] {
  const up = to === "stand";
  const shift = Math.round(p * 16);
  const oldY = up ? 4 + shift : 4 - shift;
  const newY = up ? oldY - 16 : oldY + 16;
  const word = (id: string, ph: Phase, y: number): Element => ({
    id, type: "xpmbitmap", data: WORD[ph].data, x: Math.floor((BADGE_W - WORD[ph].width) / 2), y,
    opacity: 100, z_index: 2,
  });
  const els = badgeLayers(c, 7, 0, up ? -flow : flow, true);
  if (oldY > -9 && oldY < 16) els.push(word("word", from, oldY));
  if (newY > -9 && newY < 16) els.push(word("word2", to, newY));
  return els;
}

function moveFrame(s: State, m: Move, nowMs: number): Element[] {
  const from = other(m.to);
  const p = moveProgress(m, nowMs);
  const c = s.error ? COLOR.error : mix(COLOR[from], COLOR[m.to], p);
  const up = m.to === "stand";
  return [
    ...slideBadge(from, m.to, p, c, m.flow),
    { id: "chev", type: "xpmbitmap", data: chevronStripBitmap(c, up, m.flow), x: RIGHT_X, y: 0, z_index: 2 },
    {
      id: "dir",
      type: "text",
      text: up ? "UP" : "DOWN",
      font: up ? "bold" : "normal",
      align: "center",
      x: RIGHT_X + 19,
      y: 7,
      color: "#FFFFFFFF",
      z_index: 2,
    },
  ];
}

function haltFrame(h: Halt): Element[] {
  const c = mix(COLOR[h.from], COLOR[h.to], h.p);
  return [
    ...slideBadge(h.from, h.to, h.p, c, 0),
    { id: "stopsign", type: "rectangle", x: RIGHT_X + 1, y: 5, width: 5, height: 5, border_width: 0,
      fill: "solid", fill_colors: [rgba(c)], z_index: 2 },
    { id: "dir", type: "text", text: "STOP", font: "normal", align: "mid_left", x: RIGHT_X + 8, y: 7,
      color: "#FFFFFFFF", z_index: 2 },
  ];
}

/** Manual mode prompt: target phase badge + cascading chevrons, alternating UP/DOWN and an animated [OK] button press. */
function confirmFrame(cf: Confirm): Element[] {
  const c = COLOR[cf.to];
  const up = cf.to === "stand";
  const phaseStep = cfg.animated ? cf.flow % 24 : cf.flow % 2;
  const showOk = cfg.animated ? phaseStep >= 12 : phaseStep === 1;
  // During the [OK] half (steps 12..23), press the button down on steps 16..18 for a clear click feel.
  const pressed = cfg.animated && phaseStep >= 16 && phaseStep <= 18;

  const els: Element[] = [
    ...badge(c, cfg.animated ? cf.flow : 1, cf.to, 0),
    { id: "chev", type: "xpmbitmap", data: chevronStripBitmap(c, up, cf.flow), x: RIGHT_X, y: 0, z_index: 2 },
  ];

  if (showOk) {
    const by = pressed ? 3 : 2;
    els.push(
      {
        id: "okbtn",
        type: "rectangle",
        x: RIGHT_X + 7,
        y: by,
        width: 24,
        height: 11,
        radius: 2,
        border_width: 1,
        border_color: rgba(c),
        fill: "solid",
        fill_colors: [rgba(pressed ? c : shade(c, 0.2))],
        z_index: 1,
      },
      {
        id: "dir",
        type: "text",
        text: "OK",
        font: "normal",
        align: "center",
        x: RIGHT_X + 19,
        y: by + 5,
        color: pressed ? "#0C0C0CFF" : "#FFFFFFFF",
        z_index: 2,
      },
    );
  } else {
    els.push({
      id: "dir",
      type: "text",
      text: up ? "UP" : "DOWN",
      font: up ? "bold" : "normal",
      align: "center",
      x: RIGHT_X + 19,
      y: 7,
      color: "#FFFFFFFF",
      z_index: 2,
    });
  }
  return els;
}

/** Home screen: SIT & STAND lengths side by side, OK switches focus, wheel adjusts, START begins. */
function homeFrame(s: State): Element[] {
  const selSit = s.homeFocus === "sit";
  const sitMin = Math.round(lengths.sit / 60);
  const standMin = Math.round(lengths.stand / 60);
  const els: Element[] = [
    {
      id: "hsit_bg", type: "rectangle", x: 0, y: 0, width: 35, height: 16, radius: 2,
      border_width: selSit ? 1 : 0, border_color: rgba(COLOR.sit),
      fill: "solid", fill_colors: [rgba(shade(COLOR.sit, selSit ? 0.24 : 0.1))], z_index: 0,
    },
    // Font "small" has 2 px top padding & 5 px cap height: y=0 -> rows 2..6, y=7 -> rows 9..13.
    { id: "hsit_lbl", type: "text", text: "SIT", font: "small", align: "top_mid", x: 17, y: 0, color: rgba(COLOR.sit), z_index: 2 },
    { id: "hsit_val", type: "text", text: `${sitMin}m`, font: "small", align: "top_mid", x: 17, y: 7,
      color: selSit ? "#FFFFFFFF" : "#B4BED2FF", z_index: 2 },
    {
      id: "hstd_bg", type: "rectangle", x: 37, y: 0, width: 35, height: 16, radius: 2,
      border_width: !selSit ? 1 : 0, border_color: rgba(COLOR.stand),
      fill: "solid", fill_colors: [rgba(shade(COLOR.stand, !selSit ? 0.24 : 0.1))], z_index: 0,
    },
    { id: "hstd_lbl", type: "text", text: "STAND", font: "small", align: "top_mid", x: 54, y: 0, color: rgba(COLOR.stand), z_index: 2 },
    { id: "hstd_val", type: "text", text: `${standMin}m`, font: "small", align: "top_mid", x: 54, y: 7,
      color: !selSit ? "#FFFFFFFF" : "#B4BED2FF", z_index: 2 },
  ];
  // Small indicator dot showing where the desk actually is right now.
  if (s.deskPhase !== null) {
    const dotX = s.deskPhase === "sit" ? 3 : 40;
    const dotCol = s.deskPhase === "sit" ? COLOR.sit : COLOR.stand;
    els.push({
      id: "hdot", type: "rectangle", x: dotX, y: 11, width: 2, height: 2, border_width: 0,
      fill: "solid", fill_colors: [rgba(dotCol)], z_index: 3,
    });
  }
  return els;
}

/** Back display (160×80 grayscale): today's standing/sitting totals & current desk height. */
function backElements(s: State): Element[] {
  const cmText = cfg.moveDesk ? (s.lastCm !== null ? `${Math.round(s.lastCm)} cm` : "-- cm") : "MANUAL";
  const status =
    s.screen === "home"
      ? (cfg.moveDesk ? "START: GO  OK: EDIT" : `START: ${s.homeFocus.toUpperCase()}  OK: SWITCH`)
      : s.confirm !== null
        ? (s.confirm.to === "stand" ? "STAND UP -> PRESS OK" : "SIT DOWN -> PRESS OK")
        : s.move !== null
          ? (s.move.to === "stand" ? "MOVING UP" : "MOVING DOWN")
          : s.locked
            ? (s.lockWaiting ? "LOCKED (WAITING)" : "LOCKED")
            : s.endsAt === null
              ? "PAUSED"
              : s.phase === "stand"
                ? "STANDING"
                : "SITTING";
  return [
    { id: "b_title", display: "back", type: "text", text: "DESKFLOW", font: "small", align: "top_left", x: 4, y: 4, color: "#FFFFFFFF", z_index: 1 },
    { id: "b_cm", display: "back", type: "text", text: cmText, font: "small", align: "top_right", x: 142, y: 4, color: "#FFFFFFFF", z_index: 1 },
    { id: "b_stand", display: "back", type: "text", text: `STAND ${hhmm(s.stats.standSec)}`, font: "normal", align: "top_left", x: 4, y: 24, color: "#FFFFFFFF", z_index: 1 },
    { id: "b_sit", display: "back", type: "text", text: `SIT   ${hhmm(s.stats.sitSec)}`, font: "normal", align: "top_left", x: 4, y: 44, color: "#FFFFFFFF", z_index: 1 },
    { id: "b_stat", display: "back", type: "text", text: status, font: "small", align: "bottom_left", x: 4, y: 76, color: "#FFFFFFFF", z_index: 1 },
  ];
}

function isPrewarn(s: State, now: number): boolean {
  if (s.screen !== "run" || s.move !== null || s.halt !== null || s.confirm !== null || s.locked || s.endsAt === null) return false;
  if (cfg.prewarnSec <= 0) return false;
  const left = Math.max(0, s.endsAt - now);
  return left > 0 && left <= cfg.prewarnSec;
}

function activeLedColor(s: State, now: number): string | undefined {
  if (s.move !== null || s.confirm !== null) return LED_RED;
  if (isPrewarn(s, now)) {
    const left = Math.max(0, (s.endsAt as number) - now);
    return left <= CRIT_SEC ? LED_RED : LED_WARN;
  }
  return undefined;
}

let frozenBadgeSeed = 1;
let frozenBadgeProgress = 1;

function frame(s: State, now: number): Element[] {
  const back = backElements(s);
  if (s.screen === "home") return [...homeFrame(s), ...back];
  if (s.confirm !== null) return [...confirmFrame(s.confirm), ...back];
  if (s.move !== null) return [...moveFrame(s, s.move, Date.now()), ...back];
  if (s.halt !== null) return [...haltFrame(s.halt), ...back];

  const paused = s.endsAt === null && !s.lockWaiting;
  const base = s.error ? COLOR.error : COLOR[s.phase];
  const c = paused ? shade(base, 0.35) : base;
  const text = paused ? "#FFFFFF50" : "#FFFFFFFF";
  const left = s.lockWaiting ? 0 : paused ? s.pausedLeft : Math.max(0, (s.endsAt as number) - now);
  const progress = s.lockWaiting ? 0.04 : Math.max(0.04, Math.min(1, left / Math.max(1, s.runSec)));
  const adjusting = now < s.adjustingUntil;

  // While turning the wheel (or in calm mode), freeze the badge XPM so only tiny texts are sent.
  const badgeSeed = adjusting ? frozenBadgeSeed : paused || !cfg.animated ? 1 : s.shimmerStep;
  const badgeProg = adjusting ? frozenBadgeProgress : progress;
  if (!adjusting) {
    frozenBadgeSeed = badgeSeed;
    frozenBadgeProgress = badgeProg;
  }

  // Left: progress badge (fills like BUSY timer).
  const els = badge(c, badgeSeed, s.phase, badgeProg, paused ? 35 : 100);

  // Right: W1 yellow/red hazard warning sign during pre-warning (unless adjusting wheel).
  if (isPrewarn(s, now) && !adjusting) {
    const critical = left <= CRIT_SEC;
    els.push({
      id: "warn",
      type: "xpmbitmap",
      data: warningSignBitmap(left, s.warnStep, critical),
      x: RIGHT_X,
      y: 0,
      z_index: 2,
    });
    return [...els, ...back];
  }

  // Right bottom: remaining time. Font "normal" has 2 px top padding & 7 px cap height: y=6 -> rows 8..14.
  const timeColor = adjusting ? rgba(base) : s.lockWaiting ? rgba(COLOR.lock) : text;
  els.push({
    id: "time",
    type: "text",
    text: mmss(left),
    font: "normal",
    align: "top_mid",
    x: RIGHT_MID,
    y: 6,
    color: timeColor,
    z_index: 2,
  });

  // Right top: special mode slot (wheel total length / padlock / PAUSE).
  // Font "small" has 2 px top padding & 5 px cap height: y=-1 -> rows 1..5.
  if (adjusting) {
    els.push({
      id: "total",
      type: "text",
      text: `/${mmss(s.runSec)}`,
      font: "small",
      align: "top_mid",
      x: RIGHT_MID,
      y: -1,
      color: "#A0AABBFF",
      z_index: 2,
    });
  } else if (s.locked) {
    const step = s.lockAnim !== null ? s.lockAnim : 3;
    const blinkDim = cfg.animated && s.lockWaiting && now % 2 === 1;
    const lockCol =
      s.lockAnim === 0
        ? ([210, 220, 235] as Rgb)
        : s.lockAnim === 2
          ? ([255, 255, 220] as Rgb)
          : blinkDim
            ? shade(COLOR.lock, 0.35)
            : COLOR.lock;
    els.push({
      id: "lock",
      type: "xpmbitmap",
      data: lockBitmap(step, lockCol),
      x: RIGHT_MID - 4,
      y: 0,
      z_index: 2,
    });
  } else if (paused) {
    els.push({
      id: "pause",
      type: "text",
      text: "PAUSE",
      font: "small",
      align: "top_mid",
      x: RIGHT_MID,
      y: -1,
      color: "#FFFFFFFF",
      z_index: 2,
    });
  }

  return [...els, ...back];
}

// ---------------------------------------------------------------- app

function main(): void {
  const saved = loadSaved();
  if (saved) {
    lengths.sit = saved.sitSec;
    lengths.stand = saved.standSec;
    heights.sit = saved.sitCm;
    heights.stand = saved.standCm;
  }

  const state: State = {
    screen: "home",
    homeFocus: "sit",
    deskPhase: null,
    lastCm: null,
    phase: "sit",
    endsAt: null,
    pausedLeft: lengths.sit,
    runSec: lengths.sit,
    error: false,
    adjustingUntil: 0,
    locked: false,
    lockWaiting: false,
    lockAnim: null,
    warnStep: 0,
    shimmerStep: 1,
    move: null,
    halt: null,
    confirm: null,
    stats: saved ? saved.stats : { day: todayKey(), sitSec: 0, standSec: 0 },
  };

  let stopped = false;
  let started = false;
  let tickTimer: ReturnType<typeof setTimeout> | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let moveTimer: ReturnType<typeof setTimeout> | null = null;
  let frameTimer: ReturnType<typeof setTimeout> | null = null;
  let haltTimer: ReturnType<typeof setTimeout> | null = null;
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  let warnTimer: ReturnType<typeof setTimeout> | null = null;
  let shimmerTimer: ReturnType<typeof setTimeout> | null = null;
  let lockTimer: ReturnType<typeof setTimeout> | null = null;
  let pauseRedrawTimer: ReturnType<typeof setTimeout> | null = null;
  let saveNeedsSync = false;
  let switching = false;
  let statsDirtySec = 0;

  // What the bar shows, by element id, as last sent. Only differences go out.
  const shown = new Map<string, string>();
  let lastLed: string | undefined = undefined;
  let lastLedSentMs = 0;
  let lastPrio = 50;
  let inFlight = false;
  let dirty = false;
  let failures = 0;
  let retryAt = 0;

  const draw = (force = false): void => {
    if (stopped || !started) return;
    if (inFlight) {
      dirty = true;
      return;
    }
    if (!force && Date.now() < retryAt) return;

    const now = nowSec();
    const nowMs = Date.now();
    const els = frame(state, now);
    const led = activeLedColor(state, now);
    const prio = state.move !== null || state.confirm !== null || isPrewarn(state, now) ? 100 : 50;
    const changed: Element[] = [];
    const next = new Map<string, string>();
    for (const el of els) {
      const sig = elementSig(el);
      next.set(el.id, sig);
      if (shown.get(el.id) !== sig) changed.push(el);
    }
    const gone: string[] = [];
    shown.forEach((_, id) => {
      if (!next.has(id)) gone.push(id);
    });
    const ledTrigger = led !== undefined && (led !== lastLed || nowMs - lastLedSentMs >= LED_PULSE_MS);
    const prioChanged = prio !== lastPrio;
    const prioDropped = prio < lastPrio;
    if (changed.length === 0 && gone.length === 0 && !ledTrigger && !prioChanged) return;

    // Dropping priority (e.g. 100 -> 50) requires clearing the app's high-priority layer first,
    // otherwise the firmware rejects the lower-priority DisplayDraw with HTTP 409.
    const toSend = prioDropped
      ? els
      : changed.length > 0
        ? changed
        : (ledTrigger || prioChanged) && els.length > 0
          ? [els[0]]
          : [];
    inFlight = true;
    dirty = false;
    const params: DisplayDrawParams = { application_name: APP, priority: prio, elements: toSend };
    if (ledTrigger) params.led_notification_color = led;

    const work = prioDropped
      ? device.DisplayClear({ application_name: APP }).then(() => (toSend.length ? device.DisplayDraw(params) : undefined))
      : toSend.length
        ? device.DisplayDraw(params)
        : Promise.resolve();
    void work
      .then(() => (!prioDropped && gone.length ? device.DisplayClear({ application_name: APP, element_ids: gone }) : undefined))
      .then(() => {
        shown.clear();
        next.forEach((v, k) => shown.set(k, v));
        lastLed = led;
        lastPrio = prio;
        if (ledTrigger) lastLedSentMs = nowMs;
        failures = 0;
        retryAt = 0;
      })
      .catch((err: unknown) => {
        shown.clear();
        lastLed = undefined;
        failures++;
        retryAt = Date.now() + Math.min(15, Math.pow(2, failures)) * 1000;
        if ((err as { status?: number }).status !== 409) report(err);
      })
      .then(() => {
        inFlight = false;
        if (dirty) draw();
      });
  };

  const clear = (t: ReturnType<typeof setTimeout> | null): null => {
    if (t !== null) clearTimeout(t);
    return null;
  };

  const flushSave = (): void => {
    saveTimer = clear(saveTimer);
    save(state);
    if (saveNeedsSync) {
      saveNeedsSync = false;
      syncSettings();
    }
  };

  const saveSoon = (alsoSettings = false): void => {
    if (alsoSettings) saveNeedsSync = true;
    saveTimer = clear(saveTimer);
    saveTimer = setTimeout(flushSave, ADJUST_SEC * 1000);
  };

  /** Rolls daily stats over at midnight. */
  const rollStatsDay = (): void => {
    const today = todayKey();
    if (state.stats.day !== today) {
      state.stats = { day: today, sitSec: 0, standSec: 0 };
    }
  };

  // ------------------------------------------------------------ warning stripe anim

  const stopWarnAnim = (): void => {
    warnTimer = clear(warnTimer);
  };

  const stopShimmer = (): void => {
    shimmerTimer = clear(shimmerTimer);
  };

  const shouldShimmer = (): boolean =>
    !stopped &&
    cfg.animated &&
    state.screen === "run" &&
    state.move === null &&
    state.halt === null &&
    state.confirm === null &&
    (state.endsAt !== null || state.lockWaiting);

  const ensureShimmer = (): void => {
    if (!shouldShimmer()) {
      stopShimmer();
      return;
    }
    if (shimmerTimer !== null) return;
    const stepShimmer = (): void => {
      shimmerTimer = null;
      if (!shouldShimmer()) return;
      if (nowSec() >= state.adjustingUntil && !inFlight) {
        state.shimmerStep++;
        draw();
      }
      shimmerTimer = setTimeout(stepShimmer, SHIMMER_FRAME_MS);
    };
    shimmerTimer = setTimeout(stepShimmer, SHIMMER_FRAME_MS);
  };

  const ensureWarnAnim = (): void => {
    if (stopped || !cfg.animated || !isPrewarn(state, nowSec())) {
      stopWarnAnim();
      return;
    }
    if (warnTimer !== null) return;
    const stepWarn = (): void => {
      warnTimer = null;
      if (stopped || !isPrewarn(state, nowSec())) return;
      state.warnStep = (state.warnStep + 1) % 6;
      draw();
      warnTimer = setTimeout(stepWarn, WARN_FRAME_MS);
    };
    warnTimer = setTimeout(stepWarn, WARN_FRAME_MS);
  };

  // ------------------------------------------------------------ lock snap-shut anim

  const playLockAnim = (): void => {
    lockTimer = clear(lockTimer);
    state.lockAnim = 0;
    draw(true);
    const stepLock = (): void => {
      lockTimer = null;
      if (stopped || !state.locked || state.lockAnim === null) {
        state.lockAnim = null;
        return;
      }
      if (state.lockAnim < 3) {
        state.lockAnim++;
        draw(true);
        lockTimer = setTimeout(stepLock, LOCK_FRAME_MS);
      } else {
        state.lockAnim = null;
        draw(true);
      }
    };
    lockTimer = setTimeout(stepLock, LOCK_FRAME_MS);
  };

  // ------------------------------------------------------------ tick & phase

  const tick = (): void => {
    tickTimer = null;
    if (stopped || state.screen !== "run") return;

    if (state.lockWaiting) {
      draw();
      tickTimer = setTimeout(tick, 1020 - (Date.now() % 1000));
      return;
    }
    if (state.endsAt === null) return;

    rollStatsDay();
    if (state.phase === "stand") state.stats.standSec++;
    else state.stats.sitSec++;
    statsDirtySec++;
    if (statsDirtySec >= 60) {
      statsDirtySec = 0;
      save(state);
    }

    const now = nowSec();
    if (now >= state.endsAt) {
      stopWarnAnim();
      if (state.locked) {
        // Hold at 00:00 without moving the desk until unlocked.
        state.endsAt = null;
        state.pausedLeft = 0;
        state.lockWaiting = true;
        draw(true);
        tickTimer = setTimeout(tick, 1020 - (Date.now() % 1000));
        return;
      }
      checkAndSwitch();
      return;
    }

    ensureWarnAnim();
    draw();
    tickTimer = setTimeout(tick, 1020 - (Date.now() % 1000));
  };

  const startPhase = (phase: Phase, seconds: number, runSec = lengths[phase]): void => {
    tickTimer = clear(tickTimer);
    pauseRedrawTimer = clear(pauseRedrawTimer);
    confirmTimer = clear(confirmTimer);
    stopWarnAnim();
    state.confirm = null;
    state.screen = "run";
    state.phase = phase;
    state.runSec = runSec;
    state.endsAt = nowSec() + seconds;
    state.pausedLeft = seconds;
    state.lockWaiting = false;
    save(state);
    ensureWarnAnim();
    ensureShimmer();
    if (state.move === null) draw(true);
    tickTimer = setTimeout(tick, 1020 - (Date.now() % 1000));
  };

  // ------------------------------------------------------------ desk move & halt

  const endMove = (m: Move, arrived: boolean): void => {
    if (state.move !== m) return;
    if (arrived) {
      heights[m.to] = Math.round(m.cm * 10) / 10;
      state.lastCm = heights[m.to];
      state.deskPhase = m.to;
      save(state);
    }
    state.move = null;
    moveTimer = clear(moveTimer);
    frameTimer = clear(frameTimer);
    ensureShimmer();
    draw(true);
  };

  const onHeight = (m: Move, cm: number): void => {
    if (m.read && Math.abs(cm - m.cm) >= 0.3) {
      m.changed = true;
      m.lastChangeMs = Date.now();
    }
    m.cm = cm;
    state.lastCm = cm;
    m.read = true;
    m.errors = 0;
  };

  const pollMove = (): void => {
    moveTimer = null;
    const m = state.move;
    if (stopped || m === null) return;
    void readHeight()
      .then((cm) => onHeight(m, cm))
      .catch((e) => {
        m.errors++;
        if (m.errors === 3) report(e);
      })
      .then(() => {
        if (!stopped && state.move === m) moveTimer = setTimeout(pollMove, m.errors ? 400 : 250);
      });
  };

  const animateMove = (): void => {
    frameTimer = null;
    const m = state.move;
    if (stopped || m === null) return;
    const t = Date.now();
    if (!cfg.moveDesk) {
      if (t - m.startedMs >= MOVE_ANIM_DELAY_MS + (1 - m.p0) * MOVE_ANIM_MS + 1000) {
        endMove(m, false);
        return;
      }
    } else {
      const arrived = m.changed && t - m.lastChangeMs >= MOVE_SETTLE_MS;
      const idle = !m.changed && t - m.startedMs >= MOVE_NO_START_MS;
      if (arrived || idle || m.errors >= 3 || t - m.startedMs >= MOVE_MAX_MS) {
        endMove(m, arrived);
        return;
      }
    }
    m.flow++;
    draw(true);
    frameTimer = setTimeout(animateMove, MOVE_FRAME_MS);
  };

  const deskButton = (p: Phase): string => (p === "sit" ? DESK.sitButton : DESK.standButton);

  const startMove = (to: Phase, p0: number, back: Resume, run: Resume): void => {
    moveTimer = clear(moveTimer);
    frameTimer = clear(frameTimer);
    haltTimer = clear(haltTimer);
    stopWarnAnim();
    stopShimmer();
    state.halt = null;
    const ms = Date.now();
    const m: Move = {
      to, p0, back, cm: heights[other(to)], read: false, startedMs: ms, lastChangeMs: ms,
      changed: false, flow: 0, errors: 0,
    };
    state.move = m;
    animateMove();
    startPhase(run.phase, run.left);
    if (!cfg.moveDesk) return;
    pollMove();
    void pressButton(deskButton(to))
      .then(() => {
        state.error = false;
      })
      .catch((e) => {
        state.error = true;
        report(e);
        endMove(m, false);
      });
  };

  function switchPhase(): void {
    if (stopped) return;
    const next = other(state.phase);
    const left = state.endsAt !== null ? state.endsAt - nowSec() : state.pausedLeft;
    const back = { phase: state.phase, left: left >= 60 ? left : lengths[state.phase] };
    startMove(next, 0, back, { phase: next, left: lengths[next] });
  }

  const haltMove = (m: Move): void => {
    const p = moveProgress(m, Date.now());
    state.move = null;
    moveTimer = clear(moveTimer);
    frameTimer = clear(frameTimer);
    const h: Halt = { from: other(m.to), to: m.to, p, back: m.back };
    state.halt = h;
    if (state.endsAt !== null) {
      state.pausedLeft = Math.max(0, state.endsAt - nowSec());
      state.endsAt = null;
    }
    tickTimer = clear(tickTimer);
    stopShimmer();
    draw(true);
    if (!cfg.moveDesk) return;
    void pressButton(deskButton(h.from)).catch(report);
    haltTimer = setTimeout(() => {
      haltTimer = null;
      void readHeight()
        .then((cm) => {
          state.lastCm = cm;
          if (state.halt !== h) return;
          const span = heights[h.to] - heights[h.from];
          if (span !== 0) h.p = Math.max(0, Math.min(1, (cm - heights[h.from]) / span));
          draw(true);
        })
        .catch(report);
    }, MOVE_SETTLE_MS);
  };

  const driveBack = (h: Halt): void => {
    const left = state.pausedLeft;
    startMove(h.from, 1 - h.p, { phase: h.to, left: left >= 60 ? left : lengths[h.to] }, h.back);
  };

  /** Manual mode (moveDesk off): prompt user to adjust desk and confirm with OK. */
  const startConfirm = (to: Phase): void => {
    tickTimer = clear(tickTimer);
    confirmTimer = clear(confirmTimer);
    stopWarnAnim();
    stopShimmer();
    state.endsAt = null;
    state.pausedLeft = 0;
    state.confirm = { to, flow: 0 };
    draw(true);
    const interval = cfg.animated ? WARN_FRAME_MS : 1800;
    const stepConfirm = (): void => {
      confirmTimer = null;
      const cf = state.confirm;
      if (stopped || cf === null) return;
      cf.flow++;
      draw();
      confirmTimer = setTimeout(stepConfirm, interval);
    };
    confirmTimer = setTimeout(stepConfirm, interval);
  };

  /**
   * Before an automatic phase switch:
   * - Manual mode (moveDesk off): wait for the user to adjust the desk and press OK.
   * - ESPHome mode (moveDesk on): read desk height once; if already moved by hand, adopt it.
   */
  function checkAndSwitch(): void {
    if (stopped || switching) return;
    const target = other(state.phase);
    if (!cfg.moveDesk) {
      startConfirm(target);
      return;
    }
    switching = true;
    void readHeight()
      .then((cm) => {
        switching = false;
        if (stopped || state.screen !== "run" || state.move !== null || state.halt !== null) return;
        state.lastCm = cm;
        const deskNow: Phase = cm > cfg.standingAboveCm ? "stand" : "sit";
        state.deskPhase = deskNow;
        if (deskNow === target) {
          heights[target] = Math.round(cm * 10) / 10;
          startPhase(target, lengths[target]);
        } else {
          switchPhase();
        }
      })
      .catch(() => {
        switching = false;
        if (!stopped && state.screen === "run" && state.move === null && state.halt === null) switchPhase();
      });
  }

  // ------------------------------------------------------------ controls

  const togglePause = (): void => {
    if (state.endsAt !== null) {
      state.pausedLeft = Math.max(0, state.endsAt - nowSec());
      state.endsAt = null;
      tickTimer = clear(tickTimer);
      stopWarnAnim();
      stopShimmer();
      save(state);
      draw(true);
    } else {
      startPhase(state.phase, state.pausedLeft, state.runSec);
    }
  };

  const enableLock = (): void => {
    if (state.locked) return;
    state.locked = true;
    stopWarnAnim();
    if (cfg.animated) playLockAnim();
    else draw(true);
  };

  const disableLock = (): void => {
    if (!state.locked) return;
    const wasWaiting = state.lockWaiting;
    state.locked = false;
    state.lockWaiting = false;
    state.lockAnim = null;
    lockTimer = clear(lockTimer);
    if (wasWaiting) {
      checkAndSwitch();
    } else {
      ensureWarnAnim();
      draw(true);
    }
  };

  const shiftLeft = (deltaSec: number): void => {
    const now = nowSec();
    const left = state.lockWaiting ? 0 : state.endsAt !== null ? state.endsAt - now : state.pausedLeft;
    const nextLeft = Math.min(PHASE_MIN.max * 60, Math.max(60, left + deltaSec));
    const d = nextLeft - left;
    if (d === 0) return;
    if (state.lockWaiting) {
      state.lockWaiting = false;
      state.endsAt = now + nextLeft;
      state.runSec = Math.max(state.runSec, nextLeft);
      tickTimer = clear(tickTimer);
      tickTimer = setTimeout(tick, 1020 - (Date.now() % 1000));
    } else if (state.endsAt !== null) {
      state.endsAt += d;
      state.runSec = Math.max(state.runSec + d, nextLeft);
    } else {
      state.pausedLeft += d;
      state.runSec = Math.max(state.runSec + d, nextLeft);
    }
  };

  const adjustRunning = (delta: number): void => {
    shiftLeft(delta * 60);
    state.adjustingUntil = nowSec() + ADJUST_SEC;
    ensureWarnAnim();
    draw(true);
    saveSoon(false);
    pauseRedrawTimer = clear(pauseRedrawTimer);
    if (state.endsAt === null && !state.lockWaiting) {
      pauseRedrawTimer = setTimeout(() => {
        pauseRedrawTimer = null;
        draw(true);
      }, ADJUST_SEC * 1000 + 50);
    }
  };

  const adjustHome = (delta: number): void => {
    const f = state.homeFocus;
    lengths[f] = Math.min(PHASE_MIN.max * 60, Math.max(PHASE_MIN.min * 60, lengths[f] + delta * 60));
    draw(true);
    saveSoon(true);
  };

  const returnHome = (): void => {
    tickTimer = clear(tickTimer);
    moveTimer = clear(moveTimer);
    frameTimer = clear(frameTimer);
    haltTimer = clear(haltTimer);
    confirmTimer = clear(confirmTimer);
    lockTimer = clear(lockTimer);
    pauseRedrawTimer = clear(pauseRedrawTimer);
    stopWarnAnim();
    stopShimmer();
    state.move = null;
    state.halt = null;
    state.confirm = null;
    state.locked = false;
    state.lockWaiting = false;
    state.lockAnim = null;
    state.endsAt = null;
    state.screen = "home";
    state.homeFocus = state.deskPhase ?? state.phase;
    save(state);
    draw(true);
    if (cfg.moveDesk) {
      void readHeight()
        .then((cm) => {
          if (stopped || state.screen !== "home") return;
          state.lastCm = cm;
          state.deskPhase = cm > cfg.standingAboveCm ? "stand" : "sit";
          draw(true);
        })
        .catch(report);
    }
  };

  const startFreshFromHome = (): void => {
    if (saveTimer !== null) flushSave();
    const startAs = state.deskPhase ?? state.homeFocus;
    state.locked = false;
    state.lockWaiting = false;
    state.lockAnim = null;
    startPhase(startAs, lengths[startAs]);
  };

  // ------------------------------------------------------------ startup & quit

  void loadConfig()
    .then((c) => {
      cfg = c;
      lengths.sit = c.sitMin * 60;
      lengths.stand = c.standMin * 60;
    })
    .catch(report)
    .then(() => (cfg.moveDesk ? readHeight() : Promise.resolve(null)))
    .then((h) => {
      if (typeof h === "number") {
        state.lastCm = h;
        state.deskPhase = h > cfg.standingAboveCm ? "stand" : "sit";
        state.homeFocus = state.deskPhase;
      }
    })
    .catch((e) => {
      state.error = true;
      report(e);
    })
    .then(() => {
      if (stopped) return;
      started = true;
      draw(true);
    });

  const quit = (): void => {
    stopped = true;
    tickTimer = clear(tickTimer);
    moveTimer = clear(moveTimer);
    frameTimer = clear(frameTimer);
    haltTimer = clear(haltTimer);
    confirmTimer = clear(confirmTimer);
    lockTimer = clear(lockTimer);
    pauseRedrawTimer = clear(pauseRedrawTimer);
    stopWarnAnim();
    stopShimmer();
    if (saveTimer !== null) {
      flushSave();
    } else if (statsDirtySec > 0) {
      save(state);
    }
    setTimeout(unbind, 0);
  };

  const unbind = listen("input", (event) => {
    if (stopped || !started) return;

    if (state.screen === "home") {
      if (event.key === "encoder") {
        adjustHome(event.delta);
        return;
      }
      if (event.action !== "short") return;
      if (event.key === "ok") {
        state.homeFocus = other(state.homeFocus);
        draw(true);
      } else if (event.key === "start") {
        startFreshFromHome();
      } else if (event.key === "back") {
        quit();
      }
      return;
    }

    // Manual confirmation screen (moveDesk off, timer reached 00:00)
    if (state.confirm !== null) {
      if (event.key === "encoder") {
        // Turning the wheel snoozes the previous phase by +1 min per click.
        if (event.delta > 0) {
          const added = Math.min(PHASE_MIN.max * 60, event.delta * 60);
          startPhase(state.phase, added, Math.max(state.runSec, added));
          state.adjustingUntil = nowSec() + ADJUST_SEC;
          draw(true);
        }
        return;
      }
      if (event.action !== "short") return;
      if (event.key === "ok" || event.key === "start") {
        const next = state.confirm.to;
        startPhase(next, lengths[next]);
      } else if (event.key === "back") {
        returnHome();
      }
      return;
    }

    // Running screen
    if (event.key === "encoder") {
      if (state.move === null && state.halt === null) adjustRunning(event.delta);
      return;
    }

    // Long press on START toggles meeting lock (both enabling and disabling).
    if (event.key === "start" && event.action === "long" && state.move === null && state.halt === null) {
      if (state.locked) disableLock();
      else enableLock();
      return;
    }

    if (event.action !== "short") return;

    if (event.key === "start") {
      if (state.move !== null || state.halt !== null) return;
      if (state.locked) disableLock();
      else togglePause();
    } else if (event.key === "ok") {
      if (state.move !== null) haltMove(state.move);
      else if (state.halt !== null) driveBack(state.halt);
      else if (!cfg.moveDesk) startPhase(other(state.phase), lengths[other(state.phase)]);
      else switchPhase();
    } else if (event.key === "back") {
      returnHome();
    }
  });
}

main();
