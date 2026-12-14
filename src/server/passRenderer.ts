import { GlobalFonts, createCanvas, loadImage, type SKRSContext2D } from '@napi-rs/canvas';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import type { PassLayout } from './domain.ts';

const PASS_CACHE_DIR = path.resolve('/tmp', 'sso-events-passes');

let fontRegistered = false;
function ensureFontRegistered(): string {
  if (!fontRegistered) {
    const customTtf = path.resolve(process.cwd(), 'assets', 'fonts', 'Montserrat-Bold.ttf');
    const fontsourceWoff = path.resolve(
      process.cwd(),
      'node_modules',
      '@fontsource',
      'montserrat',
      'files',
      'montserrat-latin-700-normal.woff',
    );
    const fontsourceWoff2 = path.resolve(
      process.cwd(),
      'node_modules',
      '@fontsource',
      'montserrat',
      'files',
      'montserrat-latin-700-normal.woff2',
    );

    if (fs.existsSync(customTtf)) {
      GlobalFonts.registerFromPath(customTtf, 'MontserratBold');
    } else if (fs.existsSync(fontsourceWoff2)) {
      GlobalFonts.registerFromPath(fontsourceWoff2, 'MontserratBold');
    } else if (fs.existsSync(fontsourceWoff)) {
      GlobalFonts.registerFromPath(fontsourceWoff, 'MontserratBold');
    }
    fontRegistered = true;
  }
  return 'MontserratBold, Montserrat, sans-serif';
}

let cachedTemplateBuffer: Buffer | null = null;
let cachedTemplateHash: string | null = null;

function getBuiltInTemplateBuffer(): Buffer | null {
  if (cachedTemplateBuffer) return cachedTemplateBuffer;
  const templatePath = path.resolve(process.cwd(), 'assets', 'default-pass-template.png');
  if (fs.existsSync(templatePath)) {
    cachedTemplateBuffer = fs.readFileSync(templatePath);
    cachedTemplateHash = crypto.createHash('sha1').update(cachedTemplateBuffer).digest('hex').slice(0, 12);
    return cachedTemplateBuffer;
  }
  return null;
}

/**
 * Serves the built-in 1600x1600 SSO Hospitals pass artwork PNG when present,
 * or falls back to a procedural pass card whenever an event has no custom artwork.
 */
export function renderDefaultPassArtwork(eventName: string, venueName: string, dateLabel: string): Buffer {
  const builtIn = getBuiltInTemplateBuffer();
  if (builtIn) {
    return builtIn;
  }
  const fontFamily = ensureFontRegistered();
  const canvas = createCanvas(1600, 1600);
  const ctx = canvas.getContext('2d');

  // Deep royal purple background gradient
  const grad = ctx.createLinearGradient(0, 0, 1600, 1600);
  grad.addColorStop(0, '#3a0a71');
  grad.addColorStop(0.5, '#4e0e96');
  grad.addColorStop(1, '#26064c');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 1600, 1600);

  // Subtle top accent band using SSO logo colors
  const stripes = ['#4e0e96', '#0d6fa8', '#3eac47', '#ec5a06', '#ce0035'];
  const stripeW = 1600 / stripes.length;
  stripes.forEach((col, i) => {
    ctx.fillStyle = col;
    ctx.fillRect(i * stripeW, 0, stripeW + 1, 18);
  });

  // Main white pass card surface
  const cardX = 110;
  const cardY = 110;
  const cardW = 1380;
  const cardH = 1380;
  const radius = 48;

  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.roundRect(cardX, cardY, cardW, cardH, radius);
  ctx.fill();

  // Header band inside card
  ctx.fillStyle = '#f4efff';
  ctx.beginPath();
  ctx.roundRect(cardX, cardY, cardW, 380, [radius, radius, 0, 0]);
  ctx.fill();

  ctx.fillStyle = '#4e0e96';
  ctx.font = `700 34px ${fontFamily}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('SSO HOSPITALS  ·  OFFICIAL EVENT PASS', 800, 210);

  ctx.fillStyle = '#2e2145';
  ctx.font = `700 56px ${fontFamily}`;
  ctx.fillText(eventName.slice(0, 36), 800, 305);

  ctx.fillStyle = '#4a3a68';
  ctx.font = `700 30px ${fontFamily}`;
  ctx.fillText(`${dateLabel}  ·  ${venueName}`.slice(0, 56), 800, 395);

  // Clean white QR frame guide box
  ctx.strokeStyle = '#e0e4ea';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(500, 520, 600, 600, 24);
  ctx.stroke();

  // Footer note
  ctx.fillStyle = '#656c78';
  ctx.font = `700 26px ${fontFamily}`;
  ctx.fillText('PLEASE PRESENT THIS QR PASS AT THE REGISTRATION DESK', 800, 1435);

  return canvas.toBuffer('image/png');
}

function wrapLinesMaxTwo(ctx: SKRSContext2D, text: string, maxWidth: number): string[] | null {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];

  if (ctx.measureText(text).width <= maxWidth) {
    return [text];
  }

  // Try splitting into 2 balanced lines
  let bestSplit: [string, string] | null = null;
  let bestMaxWidth = Infinity;

  for (let i = 1; i < words.length; i++) {
    const line1 = words.slice(0, i).join(' ');
    const line2 = words.slice(i).join(' ');
    const w1 = ctx.measureText(line1).width;
    const w2 = ctx.measureText(line2).width;
    const widest = Math.max(w1, w2);
    if (w1 <= maxWidth && w2 <= maxWidth && widest < bestMaxWidth) {
      bestMaxWidth = widest;
      bestSplit = [line1, line2];
    }
  }

  return bestSplit;
}

function drawFittedText(
  ctx: SKRSContext2D,
  text: string,
  box: { x: number; y: number; width: number; height: number; fontSize: number; color: string; align: 'left' | 'center' | 'right' },
  fontFamily: string,
  maxLines: 1 | 2,
): void {
  let fontSize = Math.max(18, Math.min(180, box.fontSize));
  let lines: string[] = [text];

  while (fontSize >= 18) {
    ctx.font = `700 ${fontSize}px ${fontFamily}`;
    if (maxLines === 1) {
      if (ctx.measureText(text).width <= box.width && fontSize <= box.height) {
        lines = [text];
        break;
      }
    } else {
      const wrapped = wrapLinesMaxTwo(ctx, text, box.width);
      if (wrapped && wrapped.length * fontSize * 1.18 <= box.height) {
        lines = wrapped;
        break;
      }
    }
    fontSize -= 2;
  }

  ctx.font = `700 ${fontSize}px ${fontFamily}`;
  ctx.fillStyle = box.color || '#2e2145';
  ctx.textAlign = box.align || 'center';
  ctx.textBaseline = 'middle';

  const anchorX =
    box.align === 'left'
      ? box.x
      : box.align === 'right'
        ? box.x + box.width
        : box.x + box.width / 2;

  const lineHeight = fontSize * 1.18;
  const totalHeight = lines.length * lineHeight;
  const startY = box.y + (box.height - totalHeight) / 2 + lineHeight / 2;

  lines.forEach((line, idx) => {
    ctx.fillText(line, anchorX, startY + idx * lineHeight);
  });
}

export interface RenderPassParams {
  eventId: number;
  eventName: string;
  venueName: string;
  eventDateLabel: string;
  passId: string;
  guestName: string;
  artworkBuffer: Buffer | null;
  layout: PassLayout;
}

export function computePassCacheKey(params: RenderPassParams): string {
  getBuiltInTemplateBuffer();
  const artworkHash = params.artworkBuffer
    ? crypto.createHash('sha1').update(params.artworkBuffer).digest('hex').slice(0, 12)
    : cachedTemplateHash ||
      crypto.createHash('sha1').update(`${params.eventName}|${params.venueName}|${params.eventDateLabel}`).digest('hex').slice(0, 12);
  const layoutHash = crypto
    .createHash('sha1')
    .update(JSON.stringify(params.layout) + '|' + params.guestName)
    .digest('hex')
    .slice(0, 12);
  return `${params.eventId}_${params.passId}_${artworkHash}_${layoutHash}.png`;
}

export function getCachedPassPath(params: RenderPassParams): string {
  return path.join(PASS_CACHE_DIR, computePassCacheKey(params));
}

const MAX_MEMORY_PASS_CACHE = 400;
const MAX_DISK_PASS_FILES = 1200;
const memoryPassCache = new Map<string, Buffer>();
let diskFileCountEstimate = -1;

export function evictCachedPassesForEvent(eventId: number): void {
  const prefix = `${eventId}_`;
  for (const key of memoryPassCache.keys()) {
    if (key.startsWith(prefix)) {
      memoryPassCache.delete(key);
    }
  }
  try {
    if (!fs.existsSync(PASS_CACHE_DIR)) return;
    const entries = fs.readdirSync(PASS_CACHE_DIR);
    for (const f of entries) {
      if (f.startsWith(prefix)) {
        fs.unlinkSync(path.join(PASS_CACHE_DIR, f));
        if (diskFileCountEstimate > 0) diskFileCountEstimate--;
      }
    }
  } catch {
    // Non-fatal /tmp cleanup failure
  }
}

export async function renderOrLoadPassPng(params: RenderPassParams): Promise<Buffer> {
  const key = computePassCacheKey(params);
  const memHit = memoryPassCache.get(key);
  if (memHit) {
    // Refresh LRU order
    memoryPassCache.delete(key);
    memoryPassCache.set(key, memHit);
    return memHit;
  }

  fs.mkdirSync(PASS_CACHE_DIR, { recursive: true });
  const cachePath = path.join(PASS_CACHE_DIR, key);
  if (fs.existsSync(cachePath)) {
    const diskBuf = await fs.promises.readFile(cachePath);
    memoryPassCache.set(key, diskBuf);
    if (memoryPassCache.size > MAX_MEMORY_PASS_CACHE) {
      const oldestKey = memoryPassCache.keys().next().value;
      if (oldestKey) memoryPassCache.delete(oldestKey);
    }
    return diskBuf;
  }

  const buffer = await renderPassPngBuffer(params);
  memoryPassCache.set(key, buffer);
  if (memoryPassCache.size > MAX_MEMORY_PASS_CACHE) {
    const oldestKey = memoryPassCache.keys().next().value;
    if (oldestKey) memoryPassCache.delete(oldestKey);
  }

  try {
    if (diskFileCountEstimate < 0) {
      diskFileCountEstimate = fs.readdirSync(PASS_CACHE_DIR).length;
    }
    if (diskFileCountEstimate >= MAX_DISK_PASS_FILES) {
      const entries = fs.readdirSync(PASS_CACHE_DIR);
      const toRemove = entries.slice(0, Math.min(300, entries.length));
      for (const f of toRemove) {
        fs.unlinkSync(path.join(PASS_CACHE_DIR, f));
      }
      diskFileCountEstimate = Math.max(0, entries.length - toRemove.length);
    }
    await fs.promises.writeFile(cachePath, buffer);
    diskFileCountEstimate++;
  } catch {
    // Non-fatal if /tmp write fails; memory cache & on-demand render keep working
  }

  return buffer;
}

export async function renderPassPngBuffer(params: RenderPassParams): Promise<Buffer> {
  const fontFamily = ensureFontRegistered();
  const canvas = createCanvas(1600, 1600);
  const ctx = canvas.getContext('2d');

  // 1. Draw base artwork (uploaded or default SSO template)
  const artBuf =
    params.artworkBuffer && params.artworkBuffer.length > 0
      ? params.artworkBuffer
      : renderDefaultPassArtwork(params.eventName, params.venueName, params.eventDateLabel);

  const bgImg = await loadImage(artBuf);
  ctx.drawImage(bgImg, 0, 0, 1600, 1600);

  // 2. Draw crisp black-on-white QR code (error correction M, quiet zone)
  const { qrBox, nameBox, passIdBox } = params.layout;
  const qrSize = Math.max(120, Math.round(Math.min(qrBox.width, qrBox.height)));
  const qrPng = await QRCode.toBuffer(params.passId, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: qrSize,
    color: {
      dark: '#000000',
      light: '#ffffff',
    },
  });
  const qrImg = await loadImage(qrPng);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(qrBox.x, qrBox.y, qrBox.width, qrBox.height);
  const drawX = qrBox.x + (qrBox.width - qrSize) / 2;
  const drawY = qrBox.y + (qrBox.height - qrSize) / 2;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(qrImg, drawX, drawY, qrSize, qrSize);
  ctx.imageSmoothingEnabled = true;

  // 3. Draw guest name in Montserrat Bold (max 2 lines, auto-shrink, never cut off)
  drawFittedText(ctx, params.guestName, nameBox, fontFamily, 2);

  // 4. Draw Pass ID in Montserrat Bold (1 line)
  drawFittedText(ctx, params.passId, passIdBox, fontFamily, 1);

  return canvas.toBuffer('image/png');
}
