import type { CoreIntensity } from "@/lib/platform";
import { CORE_LOOKS, type CoreLook, type CoreState } from "@/lib/coreState";

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export function parseHex(hex: string): Rgb {
  const value = hex.replace("#", "");
  const full =
    value.length === 3
      ? value
          .split("")
          .map((ch) => ch + ch)
          .join("")
      : value;
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
}

export function mix(from: Rgb, to: Rgb, amount: number): Rgb {
  return {
    r: from.r + (to.r - from.r) * amount,
    g: from.g + (to.g - from.g) * amount,
    b: from.b + (to.b - from.b) * amount,
  };
}

export function rgba(color: Rgb, alpha: number): string {
  return `rgba(${Math.round(color.r)},${Math.round(color.g)},${Math.round(color.b)},${alpha})`;
}

interface Dial {
  speed: number;
  particles: number;
  pulse: number;
  gaps: number;
}

export interface Frame {
  state: CoreState;
  intensity: CoreIntensity;
  level: number;
  dt: number;
}

const TAU = Math.PI * 2;
const MAX_PARTICLES = 56;
const TICKS = 72;
const BARS = 48;

function seeded(index: number, salt: number): number {
  const x = Math.sin(index * 127.1 + salt * 311.7) * 43758.5453;
  return x - Math.floor(x);
}

function ease(current: number, target: number, dt: number, rate: number): number {
  return current + (target - current) * (1 - Math.exp(-dt * rate));
}

function dialOf(look: CoreLook): Dial {
  return {
    speed: look.speed,
    particles: look.particles,
    pulse: look.pulse,
    gaps: look.gaps,
  };
}

export interface CoreRenderer {
  resize(width: number, height: number, dpr: number): void;
  draw(frame: Frame): void;
  lastAmplitude(): number;
}

export function createRenderer(canvas: HTMLCanvasElement): CoreRenderer | null {
  const ctx = canvas.getContext("2d", { alpha: true });
  if (!ctx) return null;

  const dial: Dial = dialOf(CORE_LOOKS.idle);
  let hue = parseHex(CORE_LOOKS.idle.hue);
  let accent = parseHex(CORE_LOOKS.idle.accent);
  let size = 0;
  let angle = 0;
  let clock = 0;
  let smoothLevel = 0;

  const arc = (
    radius: number,
    from: number,
    length: number,
    width: number,
    alpha: number,
    c: Rgb,
  ) => {
    ctx.beginPath();
    ctx.arc(0, 0, radius, from, from + length);
    ctx.lineWidth = width;
    ctx.strokeStyle = rgba(c, alpha);
    ctx.stroke();
  };

  const brokenArcs = (
    radius: number,
    start: number,
    count: number,
    span: number,
    gaps: number,
    width: number,
    alpha: number,
    c: Rgb,
  ) => {
    const pieces = count * (1 + gaps);
    const slot = TAU / pieces;
    for (let index = 0; index < pieces; index += 1) {
      const jitter = gaps >= 3 ? (seeded(index, 4) - 0.5) * slot * 0.5 : 0;
      arc(radius, start + index * slot + jitter, slot * span, width, alpha, c);
    }
  };

  return {
    resize(width, height, dpr) {
      const w = Math.max(1, Math.round(width * dpr));
      const h = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      size = Math.min(w, h);
    },

    lastAmplitude: () => smoothLevel,

    draw(frame) {
      const look = CORE_LOOKS[frame.state];
      const live = frame.intensity !== "off";
      const dt = live ? Math.min(frame.dt, 100) / 1000 : 1;
      const rate = live ? 4 : 1000;
      const target = dialOf(look);
      dial.speed = ease(dial.speed, target.speed, dt, rate);
      dial.particles = ease(dial.particles, target.particles, dt, rate);
      dial.pulse = ease(dial.pulse, target.pulse, dt, rate);
      dial.gaps = target.gaps;
      hue = mix(hue, parseHex(look.hue), 1 - Math.exp(-dt * rate));
      accent = mix(accent, parseHex(look.accent), 1 - Math.exp(-dt * rate));
      const reduced = frame.intensity === "reduced";
      const speed = live ? dial.speed * (reduced ? 0.6 : 1) : 0;
      if (live) {
        angle += speed * dt;
        clock += dt;
      }
      smoothLevel = ease(smoothLevel, frame.level, dt, 14);

      const w = canvas.width;
      const h = canvas.height;
      const radius = size / 2;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.translate(w / 2, h / 2);
      ctx.lineCap = "round";
      const unit = radius / 1000;

      ctx.save();
      ctx.rotate(-angle * 0.12);
      ctx.beginPath();
      for (let index = 0; index < TICKS; index += 1) {
        const a = (index / TICKS) * TAU;
        const long = index % 6 === 0;
        const inner = radius * (long ? 0.9 : 0.93);
        const outer = radius * 0.96;
        const cos = Math.cos(a);
        const sin = Math.sin(a);
        ctx.moveTo(cos * inner, sin * inner);
        ctx.lineTo(cos * outer, sin * outer);
      }
      ctx.lineWidth = Math.max(1, unit * 3);
      ctx.strokeStyle = rgba(hue, 0.35);
      ctx.stroke();
      ctx.restore();

      const gaps = dial.gaps;
      const rings: Array<[number, number, number, number, number, number]> = [
        [0.82, 0.3, 3, 0.55, 0.62, 5],
        [0.7, -0.5, 2, 0.5, 0.8, 8],
        [0.58, 0.9, 4, 0.3, 0.9, 6],
      ];
      for (const [r, rate2, count, span, alpha, width] of rings) {
        ctx.save();
        ctx.rotate(angle * rate2 * 3);
        brokenArcs(
          radius * r,
          0,
          count,
          gaps > 0 ? span * (1 - gaps * 0.18) : span,
          gaps,
          Math.max(1.2, unit * width),
          alpha,
          r === 0.58 ? accent : hue,
        );
        ctx.restore();
      }

      ctx.beginPath();
      ctx.arc(0, 0, radius * 0.46, 0, TAU);
      ctx.lineWidth = Math.max(1, unit * 2);
      ctx.strokeStyle = rgba(hue, 0.3);
      ctx.stroke();

      const wantBars = !reduced && live && (frame.state === "listening" || smoothLevel > 0.02);
      if (wantBars) {
        ctx.beginPath();
        for (let index = 0; index < BARS; index += 1) {
          const a = (index / BARS) * TAU;
          const wobble = 0.5 + 0.5 * Math.sin(clock * 6 + seeded(index, 2) * TAU);
          const length = radius * (0.02 + smoothLevel * 0.2 * (0.35 + wobble * 0.65));
          const inner = radius * 0.5;
          ctx.moveTo(Math.cos(a) * inner, Math.sin(a) * inner);
          ctx.lineTo(Math.cos(a) * (inner + length), Math.sin(a) * (inner + length));
        }
        ctx.lineWidth = Math.max(1, unit * 4);
        ctx.strokeStyle = rgba(accent, 0.85);
        ctx.stroke();
      }

      if (live) {
        const count = Math.round(MAX_PARTICLES * dial.particles * (reduced ? 0.3 : 1));
        ctx.fillStyle = rgba(accent, 0.85);
        const dot = Math.max(1.5, unit * 5);
        for (let index = 0; index < count; index += 1) {
          const orbit = 0.3 + seeded(index, 1) * 0.62;
          const drift = (0.4 + seeded(index, 3)) * (index % 2 === 0 ? 1 : -1);
          const a = seeded(index, 5) * TAU + angle * drift * 1.4;
          const wobble = 1 + 0.03 * Math.sin(clock * 1.7 + index);
          ctx.fillRect(
            Math.cos(a) * radius * orbit * wobble - dot / 2,
            Math.sin(a) * radius * orbit * wobble - dot / 2,
            dot,
            dot,
          );
        }
      }

      const pulse = live ? Math.sin(clock * (1.6 + dial.speed)) : 0;
      const coreRadius = radius * (0.2 + dial.pulse * 0.025 * pulse + smoothLevel * 0.06);
      const fill = ctx.createRadialGradient(0, 0, 0, 0, 0, coreRadius);
      fill.addColorStop(0, rgba(mix(accent, { r: 255, g: 255, b: 255 }, 0.5), 0.95));
      fill.addColorStop(0.5, rgba(hue, 0.55));
      fill.addColorStop(1, rgba(hue, 0.05));
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.arc(0, 0, coreRadius, 0, TAU);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(0, 0, coreRadius * 1.02, 0, TAU);
      ctx.lineWidth = Math.max(1.2, unit * 3);
      ctx.strokeStyle = rgba(accent, 0.7);
      ctx.stroke();
    },
  };
}
