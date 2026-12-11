/**
 * Visual diff against the approved mock (T6.6, SPEC#Release gate, SPEC#Gate findings, ADR 0025).
 * Security-sensitive:
 * - Mock HTML is read ONLY from frozen SQLite (`approved_mocks`), never from the repo working tree,
 *   and is never rendered in Daedalus's own web UI.
 * - Mock screenshots are captured in an offline Chromium context with an abort-all route.
 * - App screenshots are captured in a fresh context (no owner cookies) with strict same-origin
 *   checks on the final URL and every redirect.
 * - Images are PNG-only, <= 20 MiB, stored under <dataDir>/visual/<project>/, and served via
 *   strict path-containment + symlink/magic-byte verification.
 * - Fails closed on missing/unreadable/invalid PNGs, tampered hashes, or stale run/sha decisions.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { and, desc, eq, isNull } from "drizzle-orm";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import type { Browser, Page, Request } from "playwright";
import type { DaedalusDb } from "@daedalus/db";
import {
  approvedMocks,
  gateFindings,
  projects,
  shapingState,
  tasks,
  uatSessions,
  visualReferences,
  visualResults,
  visualRuns,
  visualScreenLists,
} from "@daedalus/db";
import { execGit } from "@daedalus/git";
import { redact, scrubEnv } from "@daedalus/providers";
import {
  getActiveUatSession,
  getUatAppConfig,
  setActiveSessionVisualKill,
  type UatDeps,
} from "./uat.js";
import { assertSessionReplayFinished } from "./uat-scripts.js";

export const MAX_VISUAL_SCREENS = 50;
export const MAX_SCREEN_NAME_LENGTH = 60;
export const MAX_APP_PATH_LENGTH = 300;
export const MAX_ANCHOR_LENGTH = 100;
export const MAX_VISUAL_PNG_BYTES = 20 * 1024 * 1024;
export const MAX_VISUAL_PNG_DIMENSION = 16_384;
export const MAX_VISUAL_IMAGE_PIXELS = 32_000_000;
export const VISUAL_VIEWPORT = { width: 1280, height: 800 } as const;
export const VISUAL_MAX_HEIGHT = 8000;
export const VISUAL_CAPTURE_TIMEOUT_MS = 15_000;
export const PIXELMATCH_THRESHOLD = 0.1;
export const VISUAL_DIFF_RATIO_THRESHOLD = 0.005;
export const MAX_VISUAL_ERROR_CHARS = 2000;
export const MAX_VISUAL_NOTE_CHARS = 2000;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR_TYPE = Buffer.from("IHDR", "ascii");
const SCREEN_NAME_RE = /^[a-z0-9-]{1,60}$/;
const MOCK_ANCHOR_RE = /^#[A-Za-z0-9_-]{1,100}$/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u001f\u007f\s]/;

export class VisualError extends Error {
  override name = "VisualError";
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type VisualScreenInput = {
  name: string;
  appPath: string;
  mockAnchor?: string | null;
};

export type VisualScreen = {
  name: string;
  appPath: string;
  mockAnchor: string | null;
};

export type RawMockMarker = {
  name: string | null;
  appPath: string | null;
};

export type VisualCaptureItem = {
  screenName: string;
  png: Buffer | null;
  error?: string;
  finalUrl?: string;
  redirectUrls?: string[];
};

export type VisualMockCaptureResult = {
  screenSource: "markers" | "list" | "none";
  screens: VisualScreen[];
  captures: Map<string, VisualCaptureItem>;
};

export type VisualCapturer = {
  readMockMarkers?: (
    html: string,
    opts?: { onLaunch?: (close: () => Promise<void>) => void },
  ) => Promise<RawMockMarker[]>;
  captureMock: (
    html: string,
    fallbackScreens: VisualScreen[],
    opts?: { onLaunch?: (close: () => Promise<void>) => void },
  ) => Promise<VisualMockCaptureResult>;
  captureApp: (
    origin: string,
    screens: VisualScreen[],
    opts?: { onLaunch?: (close: () => Promise<void>) => void },
  ) => Promise<Map<string, VisualCaptureItem>>;
};

export type ComparePngResult = {
  status: "same" | "different";
  diffRatio: number;
  changedPixels: number;
  totalPixels: number;
  width: number;
  height: number;
  diffBuffer: Buffer;
};

export type ApprovedMockInfo = {
  sha256: string;
  source: "start-milestone" | "owner-confirmed";
  confirmedBy: string | null;
  confirmedAt: string;
};

export type PendingMockConfirmation = {
  sha256: string;
  htmlPreview: string;
  headSha: string;
};

export type VisualResultItem = typeof visualResults.$inferSelect & {
  referenceUrl: string | null;
  currentUrl: string | null;
  diffUrl: string | null;
  referenceSource: "mock" | "accepted" | null;
};

export type VisualGateData = {
  approvedMock: ApprovedMockInfo | null;
  pendingMockConfirmation: PendingMockConfirmation | null;
  screenSource: "markers" | "list" | "none";
  markersLocked: boolean;
  screenList: VisualScreen[];
  latestRun: typeof visualRuns.$inferSelect | null;
  latestRunOnHead: typeof visualRuns.$inferSelect | null;
  results: VisualResultItem[];
  gateLine: {
    status: "pass" | "fail";
    detail: string;
  };
};

export type AcceptVisualResultInput = {
  runId: number;
  currentSha256: string;
  note?: string;
  decidedBy?: string;
};

export type RejectVisualResultInput = {
  runId: number;
  currentSha256: string;
  note?: string;
  checkCommand?: string;
  decidedBy?: string;
};

export type ConfirmApprovedMockInput = {
  confirmedBy: string;
  sha256: string;
};

// ---------------------------------------------------------------------------
// In-memory active visual runs tracking (killed on Stop / shutdown)
// ---------------------------------------------------------------------------

type ActiveVisualRun = {
  runId: number;
  projectId: number;
  sessionId: string | null;
  cancelled: boolean;
  closeBrowsers: () => Promise<void>;
};

const activeVisualRuns = new Map<number, ActiveVisualRun>();

// ---------------------------------------------------------------------------
// Marker & Screen List Validation (Pure functions, fail closed)
// ---------------------------------------------------------------------------

function safeMarkerLabel(raw: unknown): string {
  if (typeof raw !== "string") return String(raw);
  return JSON.stringify(raw.slice(0, 80));
}

/** Validate a screen name (`a-z0-9-`, 1-60 chars). */
export function validateScreenName(raw: unknown): string {
  if (typeof raw !== "string" || !SCREEN_NAME_RE.test(raw)) {
    throw new VisualError(
      `Invalid screen name ${safeMarkerLabel(raw)}: must be 1-${MAX_SCREEN_NAME_LENGTH} lowercase characters [a-z0-9-].`,
      400,
    );
  }
  return raw;
}

/**
 * Validate an app path: starts with a single `/`, <= 300 chars, no scheme, no `//`,
 * no `\`, no whitespace or control chars; query string allowed.
 */
export function validateAppPath(raw: unknown, markerLabel?: string): string {
  const prefix = markerLabel ? `Invalid app path for screen ${markerLabel}` : "Invalid app path";
  if (typeof raw !== "string" || raw.length === 0) {
    throw new VisualError(`${prefix}: path is required.`, 400);
  }
  if (raw.length > MAX_APP_PATH_LENGTH) {
    throw new VisualError(`${prefix}: exceeds ${MAX_APP_PATH_LENGTH} characters.`, 400);
  }
  if (CONTROL_OR_WHITESPACE_RE.test(raw)) {
    throw new VisualError(`${prefix}: whitespace and control characters are not allowed.`, 400);
  }
  if (SCHEME_PREFIX_RE.test(raw)) {
    throw new VisualError(`${prefix}: URL schemes are not allowed.`, 400);
  }
  if (!raw.startsWith("/")) {
    throw new VisualError(`${prefix}: must start with '/'.`, 400);
  }
  if (raw.includes("//")) {
    throw new VisualError(`${prefix}: '//' is not allowed.`, 400);
  }
  if (raw.includes("\\")) {
    throw new VisualError(`${prefix}: '\\\\' is not allowed.`, 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw, "http://127.0.0.1:3000");
  } catch {
    throw new VisualError(`${prefix}: malformed path.`, 400);
  }
  if (
    parsed.origin !== "http://127.0.0.1:3000" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !parsed.pathname.startsWith("/") ||
    parsed.pathname.startsWith("//")
  ) {
    throw new VisualError(`${prefix}: path must stay on app origin.`, 400);
  }
  return raw;
}

/** Validate an optional mock anchor (`#id` or empty/null for whole page). */
export function validateMockAnchor(raw: unknown, markerLabel?: string): string | null {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  const prefix = markerLabel ? `Invalid mock anchor for screen ${markerLabel}` : "Invalid mock anchor";
  if (typeof raw !== "string" || !MOCK_ANCHOR_RE.test(raw)) {
    throw new VisualError(
      `${prefix}: must be empty or '#<id>' using [A-Za-z0-9_-] (max ${MAX_ANCHOR_LENGTH} chars).`,
      400,
    );
  }
  return raw;
}

/** Validate raw markers extracted from the frozen mock in an offline browser. */
export function validateMockMarkers(rawMarkers: RawMockMarker[]): VisualScreen[] {
  if (!Array.isArray(rawMarkers)) {
    throw new VisualError("Mock markers must be an array.", 400);
  }
  if (rawMarkers.length === 0) {
    return [];
  }
  if (rawMarkers.length > MAX_VISUAL_SCREENS) {
    throw new VisualError(
      `Mock defines ${rawMarkers.length} screens; max ${MAX_VISUAL_SCREENS} allowed.`,
      400,
    );
  }

  const seen = new Set<string>();
  const out: VisualScreen[] = [];

  for (const m of rawMarkers) {
    if (m.name === null || m.name === undefined || m.name === "") {
      throw new VisualError(
        `Invalid marker with data-app-path=${safeMarkerLabel(m.appPath)}: missing data-screen attribute.`,
        400,
      );
    }
    const name = validateScreenName(m.name);
    if (seen.has(name)) {
      throw new VisualError(`Duplicate data-screen marker "${name}" in mock.`, 400);
    }
    seen.add(name);
    const appPath = validateAppPath(m.appPath, `"${name}"`);
    out.push({ name, appPath, mockAnchor: null });
  }

  return out;
}

/** Validate an owner-typed fallback screen list (max 50, unique names, valid paths/anchors). */
export function validateScreenList(items: unknown): VisualScreen[] {
  if (!Array.isArray(items)) {
    throw new VisualError("screens must be an array.", 400);
  }
  if (items.length > MAX_VISUAL_SCREENS) {
    throw new VisualError(`At most ${MAX_VISUAL_SCREENS} screens are allowed.`, 400);
  }

  const seen = new Set<string>();
  const out: VisualScreen[] = [];

  for (let i = 0; i < items.length; i++) {
    const raw = items[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new VisualError(`Screen entry #${i + 1} must be an object.`, 400);
    }
    const obj = raw as Record<string, unknown>;
    const name = validateScreenName(obj.name);
    if (seen.has(name)) {
      throw new VisualError(`Duplicate screen name "${name}".`, 400);
    }
    seen.add(name);
    const appPath = validateAppPath(obj.appPath, `"${name}"`);
    const mockAnchor = validateMockAnchor(obj.mockAnchor, `"${name}"`);
    out.push({ name, appPath, mockAnchor });
  }

  return out;
}

/** Verify every URL in a navigation/redirect sequence stayed on `expectedOrigin`. */
export function checkAppNavigationOrigin(expectedOrigin: string, urls: string[]): void {
  const expected = new URL(expectedOrigin).origin;
  for (const rawUrl of urls) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new VisualError(`Invalid navigation URL during app capture: ${rawUrl}`, 400);
    }
    if (parsed.origin !== expected) {
      throw new VisualError(
        `App navigation redirected off origin (${parsed.origin} !== ${expected}).`,
        400,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// PNG Validation & Pixelmatch Comparison
// ---------------------------------------------------------------------------

/** Create a solid RGBA PNG buffer (helper for tests and e2e fakes). */
export function createSolidPng(
  width: number,
  height: number,
  rgba: [number, number, number, number],
): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    const idx = i * 4;
    png.data[idx] = rgba[0];
    png.data[idx + 1] = rgba[1];
    png.data[idx + 2] = rgba[2];
    png.data[idx + 3] = rgba[3];
  }
  return PNG.sync.write(png);
}

/** Validate a buffer is a readable PNG within size and dimension caps. */
export function parsePngBuffer(buf: Buffer, label = "PNG"): PNG {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw new VisualError(`${label} is empty.`, 400);
  }
  if (buf.length > MAX_VISUAL_PNG_BYTES) {
    throw new VisualError(`${label} exceeds 20 MiB limit.`, 400);
  }
  if (buf.length < PNG_MAGIC.length || !buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    throw new VisualError(`${label} is not a valid PNG image.`, 400);
  }
  if (
    buf.length < 24 ||
    buf.readUInt32BE(8) !== 13 ||
    !buf.subarray(12, 16).equals(PNG_IHDR_TYPE)
  ) {
    throw new VisualError(`${label} is not a valid PNG image.`, 400);
  }

  const ihdrWidth = buf.readUInt32BE(16);
  const ihdrHeight = buf.readUInt32BE(20);
  if (
    ihdrWidth === 0 ||
    ihdrHeight === 0 ||
    ihdrWidth > MAX_VISUAL_PNG_DIMENSION ||
    ihdrHeight > MAX_VISUAL_PNG_DIMENSION
  ) {
    throw new VisualError(`${label} has invalid dimensions.`, 400);
  }
  if (ihdrWidth * ihdrHeight > MAX_VISUAL_IMAGE_PIXELS) {
    throw new VisualError(`${label} exceeds maximum pixel limit.`, 400);
  }

  let decoded: PNG;
  try {
    decoded = PNG.sync.read(buf);
  } catch (err) {
    throw new VisualError(
      `${label} could not be decoded: ${err instanceof Error ? err.message : String(err)}`,
      400,
    );
  }

  if (
    !Number.isInteger(decoded.width) ||
    !Number.isInteger(decoded.height) ||
    decoded.width <= 0 ||
    decoded.height <= 0
  ) {
    throw new VisualError(`${label} has invalid dimensions.`, 400);
  }
  if (decoded.width * decoded.height > MAX_VISUAL_IMAGE_PIXELS) {
    throw new VisualError(`${label} exceeds maximum pixel limit.`, 400);
  }
  if (decoded.data.length !== decoded.width * decoded.height * 4) {
    throw new VisualError(`${label} RGBA data length mismatch.`, 400);
  }

  return decoded;
}

function clipPngDimensions(buf: Buffer, maxWidth: number, maxHeight: number): Buffer {
  const png = parsePngBuffer(buf, "Captured PNG");
  if (png.width <= maxWidth && png.height <= maxHeight) {
    return buf;
  }
  const width = Math.min(png.width, maxWidth);
  const height = Math.min(png.height, maxHeight);
  const out = new PNG({ width, height });
  PNG.bitblt(png, out, 0, 0, width, height, 0, 0);
  const clipped = PNG.sync.write(out);
  if (clipped.length > MAX_VISUAL_PNG_BYTES) {
    throw new VisualError("Clipped PNG exceeds 20 MiB limit.", 400);
  }
  return clipped;
}

function padRgbaToSize(src: PNG, width: number, height: number): Buffer {
  if (src.width === width && src.height === height) {
    return src.data;
  }
  const padded = Buffer.alloc(width * height * 4, 0);
  for (let y = 0; y < src.height; y++) {
    const srcStart = y * src.width * 4;
    const srcEnd = srcStart + src.width * 4;
    const dstStart = y * width * 4;
    src.data.copy(padded, dstStart, srcStart, srcEnd);
  }
  return padded;
}

/**
 * Compare reference and current PNGs using pixelmatch (threshold 0.1, anti-aliasing ignored)
 * after padding both images to the larger dimensions. Changed pixels > 0.5% => different.
 */
export function comparePngBuffers(refBuf: Buffer, curBuf: Buffer): ComparePngResult {
  const refPng = parsePngBuffer(refBuf, "Reference PNG");
  const curPng = parsePngBuffer(curBuf, "Current PNG");

  const width = Math.max(refPng.width, curPng.width);
  const height = Math.max(refPng.height, curPng.height);
  if (width * height > MAX_VISUAL_IMAGE_PIXELS) {
    throw new VisualError("Padded visual comparison exceeds maximum pixel limit.", 400);
  }

  const refData = padRgbaToSize(refPng, width, height);
  const curData = padRgbaToSize(curPng, width, height);
  const diffPng = new PNG({ width, height });

  let changedPixels = pixelmatch(refData, curData, diffPng.data, width, height, {
    threshold: PIXELMATCH_THRESHOLD,
    includeAA: false,
  });

  // Ensure any size-mismatch region counts as changed pixels even if the larger image
  // happened to contain transparent (0,0,0,0) pixels matching the pad color.
  if (refPng.width !== curPng.width || refPng.height !== curPng.height) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const inRef = x < refPng.width && y < refPng.height;
        const inCur = x < curPng.width && y < curPng.height;
        if (inRef !== inCur) {
          const idx = (y * width + x) * 4;
          const rA = refData[idx + 3] ?? 0;
          const cA = curData[idx + 3] ?? 0;
          if (rA === 0 && cA === 0) {
            changedPixels++;
            diffPng.data[idx] = 255;
            diffPng.data[idx + 1] = 0;
            diffPng.data[idx + 2] = 0;
            diffPng.data[idx + 3] = 255;
          }
        }
      }
    }
  }

  const totalPixels = width * height;
  const diffRatio = totalPixels > 0 ? changedPixels / totalPixels : 0;
  const status: "same" | "different" =
    diffRatio > VISUAL_DIFF_RATIO_THRESHOLD ? "different" : "same";

  const diffBuffer = PNG.sync.write(diffPng);
  if (diffBuffer.length > MAX_VISUAL_PNG_BYTES) {
    throw new VisualError("Diff PNG exceeds 20 MiB limit.", 400);
  }

  return {
    status,
    diffRatio,
    changedPixels,
    totalPixels,
    width,
    height,
    diffBuffer,
  };
}

// ---------------------------------------------------------------------------
// Default Playwright Capturer (ADR 0025)
// ---------------------------------------------------------------------------

function buildScrubbedLaunchEnv(): Record<string, string> {
  const scrubbed = scrubEnv(process.env);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(scrubbed)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

async function readMarkersInPage(page: Page): Promise<RawMockMarker[]> {
  return page.evaluate(() => {
    const byEl = new Map<Element, { name: string | null; appPath: string | null }>();
    for (const el of Array.from(document.querySelectorAll("[data-screen]"))) {
      byEl.set(el, {
        name: el.getAttribute("data-screen"),
        appPath: el.getAttribute("data-app-path"),
      });
    }
    for (const el of Array.from(document.querySelectorAll("[data-app-path]"))) {
      if (!byEl.has(el)) {
        byEl.set(el, {
          name: el.getAttribute("data-screen"),
          appPath: el.getAttribute("data-app-path"),
        });
      }
    }
    return Array.from(byEl.values());
  });
}

export type ElementClipRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/**
 * Compute a safe Playwright screenshot clip rectangle in document coordinates,
 * shrinking width/height when the origin is negative and capping to
 * `VISUAL_VIEWPORT.width` and `VISUAL_MAX_HEIGHT`. Returns null if the resulting
 * clip has width or height below 1 (or non-finite coordinates).
 */
export function computeElementClipRect(
  box: { x: number; y: number; width: number; height: number },
  scroll: { x: number; y: number },
): ElementClipRect | null {
  if (
    !Number.isFinite(box.x) ||
    !Number.isFinite(box.y) ||
    !Number.isFinite(box.width) ||
    !Number.isFinite(box.height) ||
    !Number.isFinite(scroll.x) ||
    !Number.isFinite(scroll.y)
  ) {
    return null;
  }

  const rawX = box.x + scroll.x;
  const rawY = box.y + scroll.y;
  const x = Math.max(0, rawX);
  const y = Math.max(0, rawY);
  const adjustedWidth = rawX < 0 ? box.width + rawX : box.width;
  const adjustedHeight = rawY < 0 ? box.height + rawY : box.height;
  const width = Math.min(adjustedWidth, VISUAL_VIEWPORT.width);
  const height = Math.min(adjustedHeight, VISUAL_MAX_HEIGHT);

  if (width < 1 || height < 1) {
    return null;
  }

  return { x, y, width, height };
}

async function captureClippedPageScreenshot(page: Page): Promise<Buffer> {
  const scrollHeight = await page.evaluate(() =>
    Math.max(
      document.documentElement?.scrollHeight ?? 0,
      document.body?.scrollHeight ?? 0,
      window.innerHeight,
    ),
  );
  const clipHeight = Math.max(1, Math.min(scrollHeight, VISUAL_MAX_HEIGHT));
  const rawPng = await page.screenshot({
    fullPage: true,
    clip: {
      x: 0,
      y: 0,
      width: VISUAL_VIEWPORT.width,
      height: clipHeight,
    },
    animations: "disabled",
    caret: "hide",
    timeout: VISUAL_CAPTURE_TIMEOUT_MS,
  });
  return clipPngDimensions(rawPng, VISUAL_VIEWPORT.width, VISUAL_MAX_HEIGHT);
}

async function captureClippedElementScreenshot(
  page: Page,
  box: { x: number; y: number; width: number; height: number },
): Promise<Buffer | null> {
  const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
  const clip = computeElementClipRect(box, scroll);
  if (!clip) {
    return null;
  }
  const rawPng = await page.screenshot({
    fullPage: true,
    clip,
    animations: "disabled",
    caret: "hide",
    timeout: VISUAL_CAPTURE_TIMEOUT_MS,
  });
  return clipPngDimensions(rawPng, VISUAL_VIEWPORT.width, VISUAL_MAX_HEIGHT);
}

export const defaultVisualCapturer: VisualCapturer = {
  async readMockMarkers(html, opts) {
    const { chromium } = await import("playwright");
    const browser: Browser = await chromium.launch({
      headless: true,
      env: buildScrubbedLaunchEnv(),
    });
    let closed = false;
    const closeBrowser = async () => {
      if (!closed) {
        closed = true;
        await browser.close().catch(() => undefined);
      }
    };
    opts?.onLaunch?.(closeBrowser);

    try {
      const context = await browser.newContext({
        offline: true,
        acceptDownloads: false,
        permissions: [],
        viewport: VISUAL_VIEWPORT,
        deviceScaleFactor: 1,
        reducedMotion: "reduce",
      });
      await context.route("**/*", (route) => route.abort());
      const page = await context.newPage();
      await page.setContent(html, { waitUntil: "load", timeout: VISUAL_CAPTURE_TIMEOUT_MS });
      return await readMarkersInPage(page);
    } finally {
      await closeBrowser();
    }
  },

  async captureMock(html, fallbackScreens, opts) {
    const { chromium } = await import("playwright");
    const browser: Browser = await chromium.launch({
      headless: true,
      env: buildScrubbedLaunchEnv(),
    });
    let closed = false;
    const closeBrowser = async () => {
      if (!closed) {
        closed = true;
        await browser.close().catch(() => undefined);
      }
    };
    opts?.onLaunch?.(closeBrowser);

    try {
      const context = await browser.newContext({
        offline: true,
        acceptDownloads: false,
        permissions: [],
        viewport: VISUAL_VIEWPORT,
        deviceScaleFactor: 1,
        reducedMotion: "reduce",
      });
      await context.route("**/*", (route) => route.abort());
      const page = await context.newPage();
      await page.setContent(html, { waitUntil: "load", timeout: VISUAL_CAPTURE_TIMEOUT_MS });

      const rawMarkers = await readMarkersInPage(page);
      const captures = new Map<string, VisualCaptureItem>();

      if (rawMarkers.length > 0) {
        const screens = validateMockMarkers(rawMarkers);
        for (const s of screens) {
          try {
            await page.evaluate((targetName) => {
              const win = window as unknown as {
                __daeVisOrig?: WeakMap<
                  Element,
                  {
                    display: string;
                    displayPrio: string;
                    visibility: string;
                    visibilityPrio: string;
                    hadHidden: boolean;
                  }
                >;
              };
              if (!win.__daeVisOrig) {
                win.__daeVisOrig = new WeakMap();
              }
              const origMap = win.__daeVisOrig;
              const els = Array.from(document.querySelectorAll("[data-screen]"));
              for (const el of els) {
                if (!(el instanceof HTMLElement)) continue;
                if (!origMap.has(el)) {
                  origMap.set(el, {
                    display: el.style.getPropertyValue("display"),
                    displayPrio: el.style.getPropertyPriority("display"),
                    visibility: el.style.getPropertyValue("visibility"),
                    visibilityPrio: el.style.getPropertyPriority("visibility"),
                    hadHidden: el.hasAttribute("hidden"),
                  });
                }
                const orig = origMap.get(el)!;
                if (orig.display) el.style.setProperty("display", orig.display, orig.displayPrio);
                else el.style.removeProperty("display");
                if (orig.visibility) {
                  el.style.setProperty("visibility", orig.visibility, orig.visibilityPrio);
                } else {
                  el.style.removeProperty("visibility");
                }
                if (orig.hadHidden) el.setAttribute("hidden", "");
                else el.removeAttribute("hidden");
              }
              for (const el of els) {
                if (!(el instanceof HTMLElement)) continue;
                if (el.getAttribute("data-screen") === targetName) {
                  el.removeAttribute("hidden");
                  el.style.setProperty("visibility", "visible", "important");
                  if (getComputedStyle(el).display === "none") {
                    el.style.setProperty("display", "block", "important");
                  }
                } else {
                  el.style.setProperty("display", "none", "important");
                }
              }
            }, s.name);

            const locator = page.locator(`[data-screen="${s.name}"]`).first();
            await locator
              .scrollIntoViewIfNeeded({ timeout: VISUAL_CAPTURE_TIMEOUT_MS })
              .catch(() => undefined);
            const box = await locator.boundingBox();
            if (!box || box.width < 1 || box.height < 1) {
              captures.set(s.name, {
                screenName: s.name,
                png: null,
                error: `Marked mock screen "${s.name}" is not visible or has zero size.`,
              });
              continue;
            }
            const clipped = await captureClippedElementScreenshot(page, box);
            if (!clipped) {
              captures.set(s.name, {
                screenName: s.name,
                png: null,
                error: `Marked mock screen "${s.name}" is not visible or has zero size.`,
              });
              continue;
            }
            captures.set(s.name, { screenName: s.name, png: clipped });
          } catch (err) {
            captures.set(s.name, {
              screenName: s.name,
              png: null,
              error: redact(err instanceof Error ? err.message : String(err)).slice(
                0,
                MAX_VISUAL_ERROR_CHARS,
              ),
            });
          }
        }
        return { screenSource: "markers", screens, captures };
      }

      if (fallbackScreens.length === 0) {
        return { screenSource: "none", screens: [], captures };
      }

      const screens = validateScreenList(fallbackScreens);
      for (const s of screens) {
        try {
          if (s.mockAnchor) {
            const targetId = s.mockAnchor.slice(1);
            const found = await page.evaluate((id) => {
              const el = document.getElementById(id);
              if (!el) return false;
              el.scrollIntoView({ behavior: "instant", block: "start" });
              return true;
            }, targetId);
            if (!found) {
              captures.set(s.name, {
                screenName: s.name,
                png: null,
                error: `Mock anchor "${s.mockAnchor}" not found for screen "${s.name}".`,
              });
              continue;
            }
          } else {
            await page.evaluate(() => window.scrollTo(0, 0));
          }
          const clipped = await captureClippedPageScreenshot(page);
          captures.set(s.name, { screenName: s.name, png: clipped });
        } catch (err) {
          captures.set(s.name, {
            screenName: s.name,
            png: null,
            error: redact(err instanceof Error ? err.message : String(err)).slice(
              0,
              MAX_VISUAL_ERROR_CHARS,
            ),
          });
        }
      }
      return { screenSource: "list", screens, captures };
    } finally {
      await closeBrowser();
    }
  },

  async captureApp(origin, screens, opts) {
    const expectedOrigin = new URL(origin).origin;
    const { chromium } = await import("playwright");
    const browser: Browser = await chromium.launch({
      headless: true,
      env: buildScrubbedLaunchEnv(),
    });
    let closed = false;
    const closeBrowser = async () => {
      if (!closed) {
        closed = true;
        await browser.close().catch(() => undefined);
      }
    };
    opts?.onLaunch?.(closeBrowser);

    const captures = new Map<string, VisualCaptureItem>();
    try {
      for (const s of screens) {
        const context = await browser.newContext({
          acceptDownloads: false,
          permissions: [],
          viewport: VISUAL_VIEWPORT,
          deviceScaleFactor: 1,
          reducedMotion: "reduce",
        });

        const redirectUrls: string[] = [];
        let offOriginError: string | null = null;
        try {
          const validPath = validateAppPath(s.appPath, `"${s.name}"`);
          const targetUrl = new URL(validPath, expectedOrigin);
          if (targetUrl.origin !== expectedOrigin) {
            throw new VisualError(`Screen "${s.name}" URL escaped app origin.`, 400);
          }

          const page = await context.newPage();

          await context.route("**/*", async (route) => {
            try {
              const req = route.request();
              if (req.frame() === page.mainFrame() && req.isNavigationRequest()) {
                const reqUrl = req.url();
                redirectUrls.push(reqUrl);
                let parsed: URL;
                try {
                  parsed = new URL(reqUrl);
                } catch {
                  offOriginError ??= `Invalid navigation URL: ${reqUrl}`;
                  await route.abort().catch(() => undefined);
                  return;
                }
                if (parsed.origin !== expectedOrigin) {
                  offOriginError ??= `Redirected off app origin to ${parsed.origin}`;
                  await route.abort().catch(() => undefined);
                  return;
                }

                const response = await route.fetch({ maxRedirects: 0 });
                const status = response.status();
                if (status >= 300 && status < 400) {
                  const location = response.headers()["location"];
                  if (!location || !location.trim()) {
                    offOriginError ??= `Redirect (${status}) missing Location header`;
                    await response.dispose().catch(() => undefined);
                    await route.abort().catch(() => undefined);
                    return;
                  }
                  let resolved: URL;
                  try {
                    resolved = new URL(location, reqUrl);
                  } catch {
                    offOriginError ??= `Invalid redirect Location: ${location}`;
                    await response.dispose().catch(() => undefined);
                    await route.abort().catch(() => undefined);
                    return;
                  }
                  redirectUrls.push(resolved.toString());
                  if (resolved.origin !== expectedOrigin) {
                    offOriginError ??= `Redirected off app origin to ${resolved.origin}`;
                    await response.dispose().catch(() => undefined);
                    await route.abort().catch(() => undefined);
                    return;
                  }
                }

                await route.fulfill({ response });
                return;
              }
              await route.continue();
            } catch (err) {
              offOriginError ??= `Navigation check failed: ${
                err instanceof Error ? err.message : String(err)
              }`;
              await route.abort().catch(() => undefined);
            }
          });

          const startedAt = Date.now();
          const response = await page.goto(targetUrl.toString(), {
            waitUntil: "load",
            timeout: VISUAL_CAPTURE_TIMEOUT_MS,
          });
          if (offOriginError) {
            throw new VisualError(offOriginError, 400);
          }
          if (!response) {
            throw new VisualError(`App navigation returned no response for ${validPath}.`, 400);
          }

          let reqCursor: Request | null = response.request();
          while (reqCursor) {
            const reqUrl = reqCursor.url();
            redirectUrls.push(reqUrl);
            reqCursor = reqCursor.redirectedFrom();
          }
          checkAppNavigationOrigin(expectedOrigin, redirectUrls);

          const remaining = Math.max(500, VISUAL_CAPTURE_TIMEOUT_MS - (Date.now() - startedAt));
          await page.waitForLoadState("networkidle", { timeout: remaining }).catch(() => undefined);
          if (offOriginError) {
            throw new VisualError(offOriginError, 400);
          }

          const finalUrl = page.url();
          checkAppNavigationOrigin(expectedOrigin, [finalUrl]);

          const clipped = await captureClippedPageScreenshot(page);
          captures.set(s.name, {
            screenName: s.name,
            png: clipped,
            finalUrl,
            redirectUrls,
          });
        } catch (err) {
          captures.set(s.name, {
            screenName: s.name,
            png: null,
            error: redact(
              offOriginError ?? (err instanceof Error ? err.message : String(err)),
            ).slice(0, MAX_VISUAL_ERROR_CHARS),
          });
        } finally {
          await context.close().catch(() => undefined);
        }
      }
    } finally {
      await closeBrowser();
    }

    return captures;
  },
};

// ---------------------------------------------------------------------------
// File Storage & Serving Helpers (fail closed)
// ---------------------------------------------------------------------------

function visualProjectDir(dataDir: string, projectId: number): string {
  return join(dataDir, "visual", String(projectId));
}

function ensureSafeVisualDir(dirPath: string, expectedParentReal?: string): string {
  mkdirSync(dirPath, { recursive: true });
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new VisualError("Visual storage directory is invalid.", 500);
  }
  const real = realpathSync(dirPath);
  if (expectedParentReal) {
    const rel = relative(expectedParentReal, real);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new VisualError("Visual storage directory escapes base folder.", 500);
    }
  }
  return real;
}

function writeVisualPngAtomic(
  baseDir: string,
  subDir: string,
  fileName: string,
  pngBuf: Buffer,
): string {
  parsePngBuffer(pngBuf, fileName);
  const realBase = ensureSafeVisualDir(baseDir);
  const fullSubDir = join(baseDir, subDir);
  ensureSafeVisualDir(fullSubDir, realBase);

  const targetPath = join(fullSubDir, fileName);
  if (existsSync(targetPath)) {
    const existingSt = lstatSync(targetPath);
    if (existingSt.isSymbolicLink() || !existingSt.isFile()) {
      throw new VisualError("Refusing to overwrite non-regular visual file.", 400);
    }
  }

  const tmpPath = join(fullSubDir, `.tmp-${fileName}-${randomBytes(6).toString("hex")}`);
  try {
    const fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
    try {
      let offset = 0;
      while (offset < pngBuf.length) {
        offset += writeSync(fd, pngBuf, offset, pngBuf.length - offset);
      }
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }

  return `${subDir}/${fileName}`;
}

function readSafeVisualPng(dataDir: string, projectId: number, relPath: string): Buffer {
  const parts = relPath.split("/").filter(Boolean);
  const resolved = resolveVisualFilePath({ db: null as unknown as DaedalusDb, dataDir }, projectId, parts, {
    skipDbCheck: true,
  });
  return readFileSync(resolved.path);
}

/**
 * Validate and resolve a PNG file inside `<dataDir>/visual/<projectId>/` for serving.
 * Refuses `..`, symlinks, non-PNG extensions, oversized files, and non-PNG magic bytes.
 */
export function resolveVisualFilePath(
  deps: { db: DaedalusDb; dataDir: string },
  projectId: number,
  nameParts: string[],
  opts?: { skipDbCheck?: boolean },
): { path: string; contentType: string } {
  if (!opts?.skipDbCheck) {
    const proj = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!proj) {
      throw new VisualError(`Project ${projectId} not found.`, 404);
    }
  }

  if (!Array.isArray(nameParts) || nameParts.length !== 2) {
    throw new VisualError("Invalid visual file path.", 400);
  }

  for (const segment of nameParts) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("\0") ||
      segment.includes("\\") ||
      segment.includes("/")
    ) {
      throw new VisualError("Invalid visual file path segment.", 400);
    }
  }

  const [dirSeg, fileSeg] = nameParts as [string, string];
  if (dirSeg !== "references" && !/^[1-9]\d{0,9}$/.test(dirSeg)) {
    throw new VisualError("Invalid visual directory segment.", 400);
  }
  if (!/^[A-Za-z0-9_.-]+\.png$/.test(fileSeg)) {
    throw new VisualError("Only PNG files may be served from the visual files route.", 400);
  }

  const baseDir = visualProjectDir(deps.dataDir, projectId);
  if (!existsSync(baseDir)) {
    throw new VisualError("Visual file not found.", 404);
  }

  let realBase: string;
  try {
    const baseSt = lstatSync(baseDir);
    if (baseSt.isSymbolicLink() || !baseSt.isDirectory()) {
      throw new VisualError("Visual directory is invalid.", 403);
    }
    realBase = realpathSync(baseDir);
  } catch (err) {
    if (err instanceof VisualError) throw err;
    throw new VisualError("Visual file not found.", 404);
  }

  const subDirPath = join(baseDir, dirSeg);
  if (!existsSync(subDirPath)) {
    throw new VisualError("Visual file not found.", 404);
  }
  try {
    const subSt = lstatSync(subDirPath);
    if (subSt.isSymbolicLink() || !subSt.isDirectory()) {
      throw new VisualError("Invalid visual subdirectory.", 403);
    }
    const realSub = realpathSync(subDirPath);
    const subRel = relative(realBase, realSub);
    if (subRel.startsWith("..") || isAbsolute(subRel)) {
      throw new VisualError("Path traversal refused.", 403);
    }
  } catch (err) {
    if (err instanceof VisualError) throw err;
    throw new VisualError("Visual file not found.", 404);
  }

  const filePath = join(subDirPath, fileSeg);
  if (!existsSync(filePath)) {
    throw new VisualError("Visual file not found.", 404);
  }

  try {
    const fileSt = lstatSync(filePath);
    if (fileSt.isSymbolicLink() || !fileSt.isFile()) {
      throw new VisualError("Visual file must be a regular file.", 403);
    }
    if (fileSt.size <= 0 || fileSt.size > MAX_VISUAL_PNG_BYTES) {
      throw new VisualError("Visual PNG file size out of range.", 400);
    }
    const realFile = realpathSync(filePath);
    const rel = relative(realBase, realFile);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new VisualError("Path traversal refused.", 403);
    }

    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const header = Buffer.alloc(PNG_MAGIC.length);
      const bytesRead = readSync(fd, header, 0, PNG_MAGIC.length, 0);
      if (bytesRead < PNG_MAGIC.length || !header.equals(PNG_MAGIC)) {
        throw new VisualError("Visual file is not a valid PNG.", 400);
      }
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (err instanceof VisualError) throw err;
    throw new VisualError("Visual file not found.", 404);
  }

  return {
    path: filePath,
    contentType: "image/png",
  };
}

function buildVisualFileUrl(projectId: number, relPath: string | null): string | null {
  if (!relPath) return null;
  const clean = relPath.replace(/^\/+/, "");
  return `/api/projects/${projectId}/release/visual/files/${clean}`;
}

// ---------------------------------------------------------------------------
// Finding Upsert / Resolution Helpers
// ---------------------------------------------------------------------------

function upsertVisualFinding(
  db: DaedalusDb,
  params: {
    projectId: number;
    releaseVersion: string;
    fingerprint: string;
    severity: "critical" | "high" | "moderate" | "low";
    title: string;
    detail: string;
    location: string;
    blocking: boolean;
  },
): typeof gateFindings.$inferSelect {
  const existing = db
    .select()
    .from(gateFindings)
    .where(
      and(
        eq(gateFindings.projectId, params.projectId),
        eq(gateFindings.releaseVersion, params.releaseVersion),
        eq(gateFindings.fingerprint, params.fingerprint),
      ),
    )
    .get();

  const safeTitle = redact(params.title).slice(0, 200);
  const safeDetail = redact(params.detail).slice(0, MAX_VISUAL_ERROR_CHARS);

  if (existing) {
    db.update(gateFindings)
      .set({
        state: "open",
        title: safeTitle,
        detail: safeDetail,
        location: params.location,
        severity: params.severity,
        blocking: params.blocking,
      })
      .where(eq(gateFindings.id, existing.id))
      .run();
    return db.select().from(gateFindings).where(eq(gateFindings.id, existing.id)).get()!;
  }

  const [inserted] = db
    .insert(gateFindings)
    .values({
      projectId: params.projectId,
      releaseVersion: params.releaseVersion,
      check: "visual",
      fingerprint: params.fingerprint,
      severity: params.severity,
      title: safeTitle,
      detail: safeDetail,
      location: params.location,
      blocking: params.blocking,
      state: "open",
    })
    .returning()
    .all();

  return inserted!;
}

function resolveVisualFindingIfOpen(
  db: DaedalusDb,
  projectId: number,
  releaseVersion: string,
  fingerprint: string,
): void {
  const existing = db
    .select()
    .from(gateFindings)
    .where(
      and(
        eq(gateFindings.projectId, projectId),
        eq(gateFindings.releaseVersion, releaseVersion),
        eq(gateFindings.fingerprint, fingerprint),
        eq(gateFindings.state, "open"),
      ),
    )
    .get();

  if (existing) {
    db.update(gateFindings)
      .set({ state: "resolved" })
      .where(eq(gateFindings.id, existing.id))
      .run();
  }
}

// ---------------------------------------------------------------------------
// Approved Mock Helpers (Legacy Confirmation & Frozen Copy)
// ---------------------------------------------------------------------------

async function resolveBranchHeadSha(
  projectPath: string,
  branch: string,
  execGitFn: typeof execGit = execGit,
): Promise<string | null> {
  if (!branch || !existsSync(projectPath)) return null;
  try {
    const res = await execGitFn(
      ["rev-parse", "--verify", "--end-of-options", `${branch}^{commit}`],
      { cwd: projectPath },
    );
    return res.stdout.trim() || null;
  } catch {
    return null;
  }
}

async function readHeadMockHtml(
  projectPath: string,
  headSha: string,
  execGitFn: typeof execGit = execGit,
): Promise<{ html: string; sha256: string } | null> {
  if (!headSha || !existsSync(projectPath)) return null;
  try {
    const res = await execGitFn(["show", "--end-of-options", `${headSha}:docs/mock.html`], {
      cwd: projectPath,
      maxBuffer: 2 * 1024 * 1024,
    });
    const html = res.stdout;
    if (!html || html.trim().length === 0) return null;
    const sha256 = createHash("sha256").update(html, "utf8").digest("hex");
    return { html, sha256 };
  } catch {
    return null;
  }
}

/**
 * Confirm the release head's docs/mock.html as the approved mock for a milestone
 * started before mock freezing existed (ADR 0025). Refused if a copy already exists.
 */
export async function confirmApprovedMock(
  deps: UatDeps,
  projectId: number,
  input: ConfirmApprovedMockInput,
): Promise<ApprovedMockInfo> {
  const project = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new VisualError(`Project ${projectId} not found.`, 404);
  }

  const shaping = deps.db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();

  const releaseVersion = shaping?.activeMilestoneVersion;
  const releaseBranch = shaping?.activeMilestoneBranch;
  if (!releaseVersion || !releaseBranch) {
    throw new VisualError("No active milestone release found for this project.", 409);
  }

  const existingCopy = deps.db
    .select()
    .from(approvedMocks)
    .where(
      and(
        eq(approvedMocks.projectId, projectId),
        eq(approvedMocks.releaseVersion, releaseVersion),
      ),
    )
    .get();

  if (existingCopy) {
    throw new VisualError("Approved mock is already frozen for this release.", 409);
  }

  const confirmedBy = (input.confirmedBy ?? "").trim();
  if (confirmedBy.length < 1 || confirmedBy.length > 200) {
    throw new VisualError("confirmedBy must be between 1 and 200 characters.", 400);
  }

  const expectedSha = typeof input.sha256 === "string" ? input.sha256.trim() : "";
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
    throw new VisualError("sha256 must be a 64-character lowercase hex digest.", 400);
  }

  const gitCmd = deps.execGit ?? execGit;
  const headSha = await resolveBranchHeadSha(project.localPath, releaseBranch, gitCmd);
  if (!headSha) {
    throw new VisualError(`Could not resolve head for release branch ${releaseBranch}.`, 400);
  }

  const headMock = await readHeadMockHtml(project.localPath, headSha, gitCmd);
  if (!headMock) {
    throw new VisualError("docs/mock.html was not found on the release head.", 404);
  }

  if (expectedSha !== headMock.sha256) {
    throw new VisualError("Release head docs/mock.html changed; reload and confirm again.", 409);
  }

  const now = new Date().toISOString();
  try {
    const [inserted] = deps.db
      .insert(approvedMocks)
      .values({
        projectId,
        releaseVersion,
        html: headMock.html,
        sha256: headMock.sha256,
        source: "owner-confirmed",
        confirmedBy: redact(confirmedBy),
        confirmedAt: now,
        createdAt: now,
      })
      .returning()
      .all();

    return {
      sha256: inserted!.sha256,
      source: inserted!.source as "owner-confirmed",
      confirmedBy: inserted!.confirmedBy,
      confirmedAt: inserted!.confirmedAt,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("UNIQUE constraint failed") ||
      (err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE"
    ) {
      throw new VisualError("Approved mock is already frozen for this release.", 409);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Owner-Typed Fallback Screen List (ADR 0025)
// ---------------------------------------------------------------------------

async function detectMockMarkersWithCapturer(
  capturer: VisualCapturer,
  html: string,
): Promise<RawMockMarker[]> {
  if (capturer.readMockMarkers) {
    return capturer.readMockMarkers(html);
  }
  const res = await capturer.captureMock(html, []);
  if (res.screenSource === "markers") {
    return res.screens.map((s) => ({ name: s.name, appPath: s.appPath }));
  }
  return [];
}

/**
 * Save the owner-typed fallback screen list for the active release.
 * Refused (409) when the frozen mock already defines `data-screen` markers.
 */
export async function setVisualScreenList(
  deps: UatDeps,
  projectId: number,
  screensInput: unknown,
): Promise<VisualScreen[]> {
  const project = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new VisualError(`Project ${projectId} not found.`, 404);
  }

  const shaping = deps.db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();
  const releaseVersion = shaping?.activeMilestoneVersion;
  if (!releaseVersion) {
    throw new VisualError("No active milestone release found for this project.", 409);
  }

  const validated = validateScreenList(screensInput);

  const frozenMock = deps.db
    .select()
    .from(approvedMocks)
    .where(
      and(
        eq(approvedMocks.projectId, projectId),
        eq(approvedMocks.releaseVersion, releaseVersion),
      ),
    )
    .get();

  if (frozenMock) {
    const capturer = deps.visualCapturer ?? defaultVisualCapturer;
    const markers = await detectMockMarkersWithCapturer(capturer, frozenMock.html);
    if (markers.length > 0) {
      throw new VisualError(
        "Frozen mock defines data-screen markers; markers take precedence and fallback list cannot be edited.",
        409,
      );
    }
  }

  const now = new Date().toISOString();
  deps.db.transaction((tx) => {
    tx.delete(visualScreenLists)
      .where(
        and(
          eq(visualScreenLists.projectId, projectId),
          eq(visualScreenLists.releaseVersion, releaseVersion),
        ),
      )
      .run();

    for (let i = 0; i < validated.length; i++) {
      const s = validated[i]!;
      tx.insert(visualScreenLists)
        .values({
          projectId,
          releaseVersion,
          position: i + 1,
          name: s.name,
          appPath: s.appPath,
          mockAnchor: s.mockAnchor,
          createdAt: now,
        })
        .run();
    }
  });

  return validated;
}

export function getVisualScreenList(
  db: DaedalusDb,
  projectId: number,
  releaseVersion: string,
): VisualScreen[] {
  return db
    .select()
    .from(visualScreenLists)
    .where(
      and(
        eq(visualScreenLists.projectId, projectId),
        eq(visualScreenLists.releaseVersion, releaseVersion),
      ),
    )
    .orderBy(visualScreenLists.position)
    .all()
    .map((r) => ({
      name: r.name,
      appPath: r.appPath,
      mockAnchor: r.mockAnchor ?? null,
    }));
}

// ---------------------------------------------------------------------------
// Visual Diff Execution (After UAT Replay & On "Run again")
// ---------------------------------------------------------------------------

async function executeVisualDiff(
  deps: UatDeps,
  opts: {
    projectId: number;
    sessionId: string;
    releaseVersion: string;
    headSha: string;
    appUrl: string;
    approvedMock: typeof approvedMocks.$inferSelect;
    onKillRegister?: (kill: () => void) => void;
    isCancelled?: () => boolean;
  },
): Promise<{ runId: number; promise: Promise<typeof visualRuns.$inferSelect> }> {
  // Synchronously reserve project + insert running row before any await
  const existingRunning = deps.db
    .select()
    .from(visualRuns)
    .where(and(eq(visualRuns.projectId, opts.projectId), eq(visualRuns.status, "running")))
    .get();

  if (existingRunning || activeVisualRuns.has(opts.projectId)) {
    throw new VisualError("A visual diff run is already running for this project.", 409);
  }

  const startedAt = new Date().toISOString();
  let runRow: typeof visualRuns.$inferSelect;
  try {
    const [inserted] = deps.db
      .insert(visualRuns)
      .values({
        projectId: opts.projectId,
        sessionId: opts.sessionId,
        releaseVersion: opts.releaseVersion,
        headSha: opts.headSha,
        mockSha256: opts.approvedMock.sha256,
        screenSource: "none",
        status: "running",
        startedAt,
      })
      .returning()
      .all();
    runRow = inserted!;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("UNIQUE constraint failed") ||
      (err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE"
    ) {
      throw new VisualError("A visual diff run is already running for this project.", 409);
    }
    throw err;
  }

  const runId = runRow.id;
  const browserClosers = new Set<() => Promise<void>>();
  const activeRec: ActiveVisualRun = {
    runId,
    projectId: opts.projectId,
    sessionId: opts.sessionId,
    cancelled: false,
    closeBrowsers: async () => {
      for (const closeFn of Array.from(browserClosers)) {
        await closeFn().catch(() => undefined);
      }
      browserClosers.clear();
    },
  };
  activeVisualRuns.set(opts.projectId, activeRec);

  const cancelRun = () => {
    activeRec.cancelled = true;
    void activeRec.closeBrowsers();
  };
  opts.onKillRegister?.(cancelRun);

  const capturer = deps.visualCapturer ?? defaultVisualCapturer;
  const appOrigin = new URL(opts.appUrl).origin;
  const baseDir = visualProjectDir(deps.dataDir, opts.projectId);
  const runSubdir = String(runId);

  const promise = (async (): Promise<typeof visualRuns.$inferSelect> => {
    try {
      const fallbackList = getVisualScreenList(deps.db, opts.projectId, opts.releaseVersion);

      const mockRes = await capturer.captureMock(opts.approvedMock.html, fallbackList, {
        onLaunch: (closeFn) => {
          browserClosers.add(closeFn);
          if (activeRec.cancelled || opts.isCancelled?.()) {
            void closeFn();
          }
        },
      });

      if (activeRec.cancelled || opts.isCancelled?.()) {
        throw new VisualError("Visual diff run stopped because the UAT session stopped.", 400);
      }

      const screenSource = mockRes.screenSource;
      const screens = mockRes.screens;

      deps.db
        .update(visualRuns)
        .set({ screenSource })
        .where(eq(visualRuns.id, runId))
        .run();

      // Case: no screens at all -> non-blocking finding, run completes done
      if (screens.length === 0) {
        upsertVisualFinding(deps.db, {
          projectId: opts.projectId,
          releaseVersion: opts.releaseVersion,
          fingerprint: "visual:no-screens",
          severity: "low",
          title: "No visual screens configured",
          detail:
            "The approved mock has no data-screen markers and no fallback screen list was configured.",
          location: "docs/mock.html",
          blocking: false,
        });

        const finishedAt = new Date().toISOString();
        deps.db
          .update(visualRuns)
          .set({ status: "done", screenSource: "none", finishedAt })
          .where(eq(visualRuns.id, runId))
          .run();

        return deps.db.select().from(visualRuns).where(eq(visualRuns.id, runId)).get()!;
      }

      // Screens exist -> resolve any open "no-screens" finding
      resolveVisualFindingIfOpen(
        deps.db,
        opts.projectId,
        opts.releaseVersion,
        "visual:no-screens",
      );

      // Capture app screenshots
      const appCaptures = await capturer.captureApp(appOrigin, screens, {
        onLaunch: (closeFn) => {
          browserClosers.add(closeFn);
          if (activeRec.cancelled || opts.isCancelled?.()) {
            void closeFn();
          }
        },
      });

      if (activeRec.cancelled || opts.isCancelled?.()) {
        throw new VisualError("Visual diff run stopped because the UAT session stopped.", 400);
      }

      const now = new Date().toISOString();

      for (const s of screens) {
        const mockItem = mockRes.captures.get(s.name);
        const appItem = appCaptures.get(s.name);

        let screenError: string | null = null;
        let refRow = deps.db
          .select()
          .from(visualReferences)
          .where(
            and(
              eq(visualReferences.projectId, opts.projectId),
              eq(visualReferences.screenName, s.name),
            ),
          )
          .get();

        // Check if reference needs initialization or reset due to frozen mock sha256 change
        const needsMockRef = !refRow || refRow.mockSha256 !== opts.approvedMock.sha256;
        if (needsMockRef) {
          if (!mockItem || !mockItem.png) {
            screenError =
              mockItem?.error ?? `Failed to capture mock screenshot for screen "${s.name}".`;
          } else {
            try {
              parsePngBuffer(mockItem.png, `Mock PNG (${s.name})`);
              const mockPngSha = createHash("sha256").update(mockItem.png).digest("hex");
              const refRelPath = writeVisualPngAtomic(
                baseDir,
                "references",
                `${s.name}-${mockPngSha.slice(0, 16)}.png`,
                mockItem.png,
              );

              if (refRow) {
                deps.db
                  .update(visualReferences)
                  .set({
                    pngSha256: mockPngSha,
                    path: refRelPath,
                    source: "mock",
                    releaseVersion: opts.releaseVersion,
                    mockSha256: opts.approvedMock.sha256,
                    decidedBy: null,
                    decidedAt: null,
                    note: null,
                    updatedAt: now,
                  })
                  .where(eq(visualReferences.id, refRow.id))
                  .run();
                refRow = deps.db
                  .select()
                  .from(visualReferences)
                  .where(eq(visualReferences.id, refRow.id))
                  .get()!;
              } else {
                const [insertedRef] = deps.db
                  .insert(visualReferences)
                  .values({
                    projectId: opts.projectId,
                    screenName: s.name,
                    pngSha256: mockPngSha,
                    path: refRelPath,
                    source: "mock",
                    releaseVersion: opts.releaseVersion,
                    mockSha256: opts.approvedMock.sha256,
                    createdAt: now,
                    updatedAt: now,
                  })
                  .returning()
                  .all();
                refRow = insertedRef!;
              }
            } catch (err) {
              screenError = redact(
                err instanceof Error ? err.message : String(err),
              ).slice(0, MAX_VISUAL_ERROR_CHARS);
            }
          }
        }

        // Verify app capture + origin
        let appPngBuf: Buffer | null = null;
        if (!screenError) {
          if (!appItem) {
            screenError = `App screenshot missing for screen "${s.name}".`;
          } else if (appItem.error) {
            screenError = appItem.error;
          } else if (!appItem.png) {
            screenError = `App screenshot was empty for screen "${s.name}".`;
          } else {
            try {
              if (appItem.redirectUrls && appItem.redirectUrls.length > 0) {
                checkAppNavigationOrigin(appOrigin, appItem.redirectUrls);
              }
              if (appItem.finalUrl) {
                checkAppNavigationOrigin(appOrigin, [appItem.finalUrl]);
              }
              parsePngBuffer(appItem.png, `App PNG (${s.name})`);
              appPngBuf = appItem.png;
            } catch (err) {
              screenError = redact(
                err instanceof Error ? err.message : String(err),
              ).slice(0, MAX_VISUAL_ERROR_CHARS);
            }
          }
        }

        // Load reference PNG bytes from disk (fail closed if missing/tampered)
        let refPngBuf: Buffer | null = null;
        if (!screenError && refRow) {
          try {
            refPngBuf = readSafeVisualPng(deps.dataDir, opts.projectId, refRow.path);
            const actualRefSha = createHash("sha256").update(refPngBuf).digest("hex");
            if (actualRefSha !== refRow.pngSha256) {
              throw new VisualError(
                `Reference PNG sha256 mismatch for screen "${s.name}".`,
                500,
              );
            }
            parsePngBuffer(refPngBuf, `Reference PNG (${s.name})`);
          } catch (err) {
            screenError = redact(
              err instanceof Error ? err.message : String(err),
            ).slice(0, MAX_VISUAL_ERROR_CHARS);
          }
        }

        if (screenError || !appPngBuf || !refPngBuf || !refRow) {
          const safeErr = redact(
            screenError ?? `Visual diff could not produce a valid comparison for "${s.name}".`,
          ).slice(0, MAX_VISUAL_ERROR_CHARS);

          deps.db
            .insert(visualResults)
            .values({
              runId,
              projectId: opts.projectId,
              screenName: s.name,
              appPath: s.appPath,
              status: "error",
              referencePath: refRow?.path ?? null,
              error: safeErr,
              createdAt: now,
            })
            .run();

          upsertVisualFinding(deps.db, {
            projectId: opts.projectId,
            releaseVersion: opts.releaseVersion,
            fingerprint: `visual:error:${s.name}`,
            severity: "critical",
            title: `Visual diff error on screen "${s.name}"`,
            detail: safeErr,
            location: s.appPath,
            blocking: true,
          });
          continue;
        }

        // Compare PNGs and write current + diff files
        let cmp: ComparePngResult;
        let currentRelPath: string;
        let diffRelPath: string;
        let currentSha256: string;
        try {
          cmp = comparePngBuffers(refPngBuf, appPngBuf);
          currentSha256 = createHash("sha256").update(appPngBuf).digest("hex");
          currentRelPath = writeVisualPngAtomic(
            baseDir,
            runSubdir,
            `current-${s.name}.png`,
            appPngBuf,
          );
          diffRelPath = writeVisualPngAtomic(
            baseDir,
            runSubdir,
            `diff-${s.name}.png`,
            cmp.diffBuffer,
          );
        } catch (err) {
          const safeErr = redact(
            err instanceof Error ? err.message : String(err),
          ).slice(0, MAX_VISUAL_ERROR_CHARS);
          deps.db
            .insert(visualResults)
            .values({
              runId,
              projectId: opts.projectId,
              screenName: s.name,
              appPath: s.appPath,
              status: "error",
              referencePath: refRow.path,
              error: safeErr,
              createdAt: now,
            })
            .run();

          upsertVisualFinding(deps.db, {
            projectId: opts.projectId,
            releaseVersion: opts.releaseVersion,
            fingerprint: `visual:error:${s.name}`,
            severity: "critical",
            title: `Visual diff error on screen "${s.name}"`,
            detail: safeErr,
            location: s.appPath,
            blocking: true,
          });
          continue;
        }

        // Screen succeeded (same or different): resolve any prior error finding for this screen
        resolveVisualFindingIfOpen(
          deps.db,
          opts.projectId,
          opts.releaseVersion,
          `visual:error:${s.name}`,
        );

        // If screen is now "same", resolve any open rejected difference finding for this screen
        if (cmp.status === "same") {
          resolveVisualFindingIfOpen(
            deps.db,
            opts.projectId,
            opts.releaseVersion,
            `visual:diff:${s.name}`,
          );
        }

        deps.db
          .insert(visualResults)
          .values({
            runId,
            projectId: opts.projectId,
            screenName: s.name,
            appPath: s.appPath,
            status: cmp.status,
            diffRatio: cmp.diffRatio,
            referencePath: refRow.path,
            currentPath: currentRelPath,
            diffPath: diffRelPath,
            currentSha256,
            error: null,
            createdAt: now,
          })
          .run();
      }

      const finishedAt = new Date().toISOString();
      deps.db
        .update(visualRuns)
        .set({ status: "done", finishedAt })
        .where(eq(visualRuns.id, runId))
        .run();

      return deps.db.select().from(visualRuns).where(eq(visualRuns.id, runId)).get()!;
    } catch (err) {
      const finishedAt = new Date().toISOString();
      const rawMsg =
        activeRec.cancelled || opts.isCancelled?.()
          ? "session stopped"
          : err instanceof Error
            ? err.message
            : String(err);
      const safeErr = redact(rawMsg).slice(0, MAX_VISUAL_ERROR_CHARS);

      deps.db
        .update(visualRuns)
        .set({ status: "error", error: safeErr, finishedAt })
        .where(eq(visualRuns.id, runId))
        .run();

      return deps.db.select().from(visualRuns).where(eq(visualRuns.id, runId)).get()!;
    } finally {
      activeVisualRuns.delete(opts.projectId);
      setActiveSessionVisualKill(opts.projectId, undefined);
      await activeRec.closeBrowsers();
    }
  })();

  return { runId, promise };
}

/**
 * Automatically run visual diff inside UAT session startup after replay finishes
 * (only when an approved mock copy exists for the active release).
 */
export async function runSessionVisualDiff(
  deps: UatDeps,
  opts: {
    projectId: number;
    sessionId: string;
    releaseVersion: string;
    headSha: string;
    appUrl: string;
    onKillRegister: (kill: () => void) => void;
    isCancelled: () => boolean;
  },
): Promise<typeof visualRuns.$inferSelect | null> {
  const frozenMock = deps.db
    .select()
    .from(approvedMocks)
    .where(
      and(
        eq(approvedMocks.projectId, opts.projectId),
        eq(approvedMocks.releaseVersion, opts.releaseVersion),
      ),
    )
    .get();

  if (!frozenMock) {
    // Milestone started before T6.6: owner must confirm the approved mock before the first visual run.
    return null;
  }

  const { promise } = await executeVisualDiff(deps, {
    projectId: opts.projectId,
    sessionId: opts.sessionId,
    releaseVersion: opts.releaseVersion,
    headSha: opts.headSha,
    appUrl: opts.appUrl,
    approvedMock: frozenMock,
    onKillRegister: opts.onKillRegister,
    isCancelled: opts.isCancelled,
  });

  return promise;
}

/**
 * Trigger a visual diff run ("Run again") from an active running UAT session.
 * Returns immediately with `{ runId, promise }`.
 */
export async function startVisualRun(
  deps: UatDeps,
  projectId: number,
): Promise<{ runId: number; promise: Promise<typeof visualRuns.$inferSelect> }> {
  const project = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new VisualError(`Project ${projectId} not found.`, 404);
  }

  const activeSession = getActiveUatSession(projectId);
  const dbSession = deps.db
    .select()
    .from(uatSessions)
    .where(and(eq(uatSessions.projectId, projectId), eq(uatSessions.status, "running")))
    .get();

  if (
    !activeSession ||
    activeSession.status !== "running" ||
    !dbSession ||
    dbSession.id !== activeSession.sessionId
  ) {
    throw new VisualError(
      "A running UAT session is required to run visual diff.",
      409,
    );
  }

  assertSessionReplayFinished(deps.db, projectId);

  const config = getUatAppConfig(deps.db, projectId);
  if (!config) {
    throw new VisualError("UAT app config not set.", 409);
  }

  const shaping = deps.db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();
  const releaseVersion = shaping?.activeMilestoneVersion ?? dbSession.releaseVersion;
  const releaseBranch = shaping?.activeMilestoneBranch;

  const frozenMock = deps.db
    .select()
    .from(approvedMocks)
    .where(
      and(
        eq(approvedMocks.projectId, projectId),
        eq(approvedMocks.releaseVersion, releaseVersion),
      ),
    )
    .get();

  if (!frozenMock) {
    throw new VisualError(
      "No approved mock frozen for this release. Confirm the release head's mock first.",
      409,
    );
  }

  let headSha = dbSession.headSha;
  if (releaseBranch) {
    const resolved = await resolveBranchHeadSha(
      project.localPath,
      releaseBranch,
      deps.execGit ?? execGit,
    );
    if (resolved) {
      if (resolved !== dbSession.headSha) {
        throw new VisualError(
          "The release branch moved since this UAT session started; restart the UAT session.",
          409,
        );
      }
      headSha = resolved;
    }
  }

  return executeVisualDiff(deps, {
    projectId,
    sessionId: dbSession.id,
    releaseVersion,
    headSha,
    appUrl: config.appUrl,
    approvedMock: frozenMock,
    onKillRegister: (killFn) => setActiveSessionVisualKill(projectId, killFn),
    isCancelled: () => Boolean(activeSession.cancelled),
  });
}

// ---------------------------------------------------------------------------
// Accept / Reject Decisions (ADR 0025, stale runId/sha256 -> 409)
// ---------------------------------------------------------------------------

async function validateVisualDecisionPreconditions(
  deps: UatDeps,
  projectId: number,
  resultId: number,
  input: { runId: number; currentSha256: string },
) {
  const project = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new VisualError(`Project ${projectId} not found.`, 404);
  }

  const result = deps.db
    .select()
    .from(visualResults)
    .where(and(eq(visualResults.id, resultId), eq(visualResults.projectId, projectId)))
    .get();
  if (!result) {
    throw new VisualError(`Visual result ${resultId} not found.`, 404);
  }

  const run = deps.db.select().from(visualRuns).where(eq(visualRuns.id, result.runId)).get();
  if (!run) {
    throw new VisualError("Visual run not found.", 404);
  }

  if (!Number.isInteger(input.runId) || input.runId !== result.runId) {
    throw new VisualError("Stale visual run id; reload and decide on the latest run.", 409);
  }

  const shaping = deps.db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();
  const releaseVersion = shaping?.activeMilestoneVersion;
  const releaseBranch = shaping?.activeMilestoneBranch;
  if (!releaseVersion || run.releaseVersion !== releaseVersion) {
    throw new VisualError("Visual result does not belong to the active release.", 409);
  }

  const currentHeadSha = releaseBranch
    ? await resolveBranchHeadSha(project.localPath, releaseBranch, deps.execGit ?? execGit)
    : null;
  if (!currentHeadSha || currentHeadSha !== run.headSha) {
    throw new VisualError(
      "The release head changed since this visual run; run visual diff again.",
      409,
    );
  }

  const newerRun = deps.db
    .select()
    .from(visualRuns)
    .where(
      and(
        eq(visualRuns.projectId, projectId),
        eq(visualRuns.releaseVersion, releaseVersion),
      ),
    )
    .orderBy(desc(visualRuns.id))
    .get();

  if (newerRun && newerRun.id !== run.id) {
    throw new VisualError("A newer visual run exists; reload and decide on the latest run.", 409);
  }

  if (run.status !== "done") {
    throw new VisualError("Visual run is not finished.", 409);
  }

  if (result.status !== "different") {
    throw new VisualError(
      `Only 'different' visual results can be accepted or rejected (status is '${result.status}').`,
      409,
    );
  }

  if (result.decision) {
    throw new VisualError("This difference was already decided.", 409);
  }

  const expectedSha = (input.currentSha256 ?? "").trim();
  if (!expectedSha || !result.currentSha256 || expectedSha !== result.currentSha256) {
    throw new VisualError(
      "Screenshot sha256 mismatch; reload and verify the current image.",
      409,
    );
  }

  if (!result.currentPath) {
    throw new VisualError("Current screenshot path is missing.", 409);
  }

  const pngBytes = readSafeVisualPng(deps.dataDir, projectId, result.currentPath);
  parsePngBuffer(pngBytes, `Current PNG (${result.screenName})`);
  const diskSha = createHash("sha256").update(pngBytes).digest("hex");
  if (diskSha !== result.currentSha256) {
    throw new VisualError("Current PNG on disk does not match stored sha256.", 409);
  }

  return { project, result, run, releaseVersion, pngBytes };
}

/**
 * Accept a visual difference: copy the current PNG into the project's reference folder
 * and update `visual_references` (`source = "accepted"`). Fails with 409 on stale run/sha.
 */
export async function acceptVisualResult(
  deps: UatDeps,
  projectId: number,
  resultId: number,
  input: AcceptVisualResultInput,
): Promise<{
  result: VisualResultItem;
  reference: typeof visualReferences.$inferSelect;
}> {
  const { result, run, releaseVersion, pngBytes } = await validateVisualDecisionPreconditions(
    deps,
    projectId,
    resultId,
    input,
  );

  let noteToSave: string | null = null;
  if (input.note !== undefined && input.note !== null) {
    const trimmed = input.note.trim();
    if (trimmed.length > MAX_VISUAL_NOTE_CHARS) {
      throw new VisualError(`Note must be at most ${MAX_VISUAL_NOTE_CHARS} characters.`, 400);
    }
    noteToSave = trimmed.length > 0 ? redact(trimmed) : null;
  }

  const decidedBy = (input.decidedBy ?? "Owner").trim() || "Owner";
  if (decidedBy.length > 200) {
    throw new VisualError("decidedBy must be at most 200 characters.", 400);
  }

  const baseDir = visualProjectDir(deps.dataDir, projectId);
  const refRelPath = writeVisualPngAtomic(
    baseDir,
    "references",
    `${result.screenName}-${result.currentSha256!.slice(0, 16)}.png`,
    pngBytes,
  );
  const now = new Date().toISOString();

  const reference = deps.db.transaction((tx) => {
    const existingRef = tx
      .select()
      .from(visualReferences)
      .where(
        and(
          eq(visualReferences.projectId, projectId),
          eq(visualReferences.screenName, result.screenName),
        ),
      )
      .get();

    let savedRef: typeof visualReferences.$inferSelect;
    if (existingRef) {
      tx.update(visualReferences)
        .set({
          pngSha256: result.currentSha256!,
          path: refRelPath,
          source: "accepted",
          releaseVersion,
          mockSha256: run.mockSha256,
          decidedBy: redact(decidedBy),
          decidedAt: now,
          note: noteToSave,
          updatedAt: now,
        })
        .where(eq(visualReferences.id, existingRef.id))
        .run();
      savedRef = tx
        .select()
        .from(visualReferences)
        .where(eq(visualReferences.id, existingRef.id))
        .get()!;
    } else {
      const [insertedRef] = tx
        .insert(visualReferences)
        .values({
          projectId,
          screenName: result.screenName,
          pngSha256: result.currentSha256!,
          path: refRelPath,
          source: "accepted",
          releaseVersion,
          mockSha256: run.mockSha256,
          decidedBy: redact(decidedBy),
          decidedAt: now,
          note: noteToSave,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .all();
      savedRef = insertedRef!;
    }

    tx.update(visualResults)
      .set({
        decision: "accepted",
        decisionNote: noteToSave,
        decidedBy: redact(decidedBy),
        decidedAt: now,
      })
      .where(eq(visualResults.id, result.id))
      .run();

    tx.update(gateFindings)
      .set({ state: "resolved" })
      .where(
        and(
          eq(gateFindings.projectId, projectId),
          eq(gateFindings.releaseVersion, releaseVersion),
          eq(gateFindings.fingerprint, `visual:diff:${result.screenName}`),
          eq(gateFindings.state, "open"),
          isNull(gateFindings.fixTaskId),
        ),
      )
      .run();

    return savedRef;
  });

  const updatedResult = deps.db
    .select()
    .from(visualResults)
    .where(eq(visualResults.id, result.id))
    .get()!;

  return {
    result: enrichVisualResult(projectId, updatedResult, reference.source as "accepted"),
    reference,
  };
}

/**
 * Reject a visual difference: creates or reopens one deduped blocking gate finding
 * (`check = "visual"`, resolvable only by `fix-task`). If `checkCommand` is supplied,
 * creates the frozen `FIX-<n>` task in the same transaction.
 */
export async function rejectVisualResult(
  deps: UatDeps,
  projectId: number,
  resultId: number,
  input: RejectVisualResultInput,
): Promise<{
  result: VisualResultItem;
  finding: typeof gateFindings.$inferSelect;
  task?: typeof tasks.$inferSelect;
}> {
  const { result, releaseVersion } = await validateVisualDecisionPreconditions(
    deps,
    projectId,
    resultId,
    input,
  );

  let noteToSave: string | null = null;
  if (input.note !== undefined && input.note !== null) {
    const trimmed = input.note.trim();
    if (trimmed.length > MAX_VISUAL_NOTE_CHARS) {
      throw new VisualError(`Note must be at most ${MAX_VISUAL_NOTE_CHARS} characters.`, 400);
    }
    noteToSave = trimmed.length > 0 ? redact(trimmed) : null;
  }

  let checkCommandToCreate: string | null = null;
  if (input.checkCommand !== undefined && input.checkCommand !== null) {
    const trimmedCmd = input.checkCommand.trim();
    if (trimmedCmd.length > 500) {
      throw new VisualError("checkCommand must be at most 500 characters.", 400);
    }
    if (trimmedCmd.length > 0) {
      checkCommandToCreate = trimmedCmd;
    }
  }

  const decidedBy = (input.decidedBy ?? "Owner").trim() || "Owner";
  if (decidedBy.length > 200) {
    throw new VisualError("decidedBy must be at most 200 characters.", 400);
  }

  const shaping = deps.db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();
  const activeMilestone =
    shaping?.activeMilestoneCode ?? shaping?.activeMilestoneVersion ?? "M1";

  const now = new Date().toISOString();
  const pct = ((result.diffRatio ?? 0) * 100).toFixed(2);
  const detailLines = [`Screen "${result.screenName}" (${result.appPath}) differed by ${pct}%.`];
  if (noteToSave) {
    detailLines.push(`Note: ${noteToSave}`);
  }
  const safeDetail = redact(detailLines.join("\n")).slice(0, MAX_VISUAL_ERROR_CHARS);
  const safeTitle = redact(`Visual difference rejected on screen "${result.screenName}"`).slice(
    0,
    200,
  );
  const fingerprint = `visual:diff:${result.screenName}`;

  const out = deps.db.transaction((tx) => {
    const existingFinding = tx
      .select()
      .from(gateFindings)
      .where(
        and(
          eq(gateFindings.projectId, projectId),
          eq(gateFindings.releaseVersion, releaseVersion),
          eq(gateFindings.fingerprint, fingerprint),
        ),
      )
      .get();

    let findingRow: typeof gateFindings.$inferSelect;
    if (existingFinding) {
      tx.update(gateFindings)
        .set({
          state: "open",
          title: safeTitle,
          detail: safeDetail,
          location: result.appPath,
          severity: "high",
          blocking: true,
        })
        .where(eq(gateFindings.id, existingFinding.id))
        .run();
      findingRow = tx
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.id, existingFinding.id))
        .get()!;
    } else {
      const [insertedFinding] = tx
        .insert(gateFindings)
        .values({
          projectId,
          releaseVersion,
          check: "visual",
          fingerprint,
          severity: "high",
          title: safeTitle,
          detail: safeDetail,
          location: result.appPath,
          blocking: true,
          state: "open",
        })
        .returning()
        .all();
      findingRow = insertedFinding!;
    }

    let createdTask: typeof tasks.$inferSelect | undefined;
    if (checkCommandToCreate && !findingRow.fixTaskId) {
      const existingTasks = tx
        .select()
        .from(tasks)
        .where(eq(tasks.projectId, projectId))
        .all();
      const usedNums = new Set<number>();
      for (const t of existingTasks) {
        const m = /^FIX-(\d+)$/i.exec(t.code);
        if (m?.[1]) usedNums.add(parseInt(m[1], 10));
      }
      let nextN = 1;
      while (usedNums.has(nextN)) nextN++;
      const taskCode = `FIX-${nextN}`;
      const rawTaskTitle = `Fix: ${safeTitle}`;
      const taskTitle = rawTaskTitle.length > 120 ? rawTaskTitle.slice(0, 120) : rawTaskTitle;
      const taskDescription = redact(
        [
          `Finding: ${safeTitle}`,
          "Check: visual",
          `Location: ${result.appPath}`,
          `Detail: ${safeDetail}`,
        ].join("\n"),
      );

      const [newTask] = tx
        .insert(tasks)
        .values({
          projectId,
          code: taskCode,
          title: taskTitle,
          tag: "claude",
          description: taskDescription,
          checkCommand: checkCommandToCreate,
          milestoneCode: activeMilestone,
          status: "queued",
          frozenAt: now,
          createdAt: now,
        })
        .returning()
        .all();
      createdTask = newTask!;

      tx.update(gateFindings)
        .set({
          outcome: "fix-task",
          fixTaskId: createdTask.id,
          decidedAt: now,
        })
        .where(eq(gateFindings.id, findingRow.id))
        .run();

      findingRow = tx
        .select()
        .from(gateFindings)
        .where(eq(gateFindings.id, findingRow.id))
        .get()!;
    }

    tx.update(visualResults)
      .set({
        decision: "rejected",
        decisionNote: noteToSave,
        decidedBy: redact(decidedBy),
        decidedAt: now,
        findingId: findingRow.id,
        fixTaskId: createdTask?.id ?? findingRow.fixTaskId ?? null,
      })
      .where(eq(visualResults.id, result.id))
      .run();

    const updatedResult = tx
      .select()
      .from(visualResults)
      .where(eq(visualResults.id, result.id))
      .get()!;

    return { updatedResult, findingRow, createdTask };
  });

  const refRow = deps.db
    .select()
    .from(visualReferences)
    .where(
      and(
        eq(visualReferences.projectId, projectId),
        eq(visualReferences.screenName, result.screenName),
      ),
    )
    .get();

  return {
    result: enrichVisualResult(
      projectId,
      out.updatedResult,
      (refRow?.source as "mock" | "accepted" | undefined) ?? null,
    ),
    finding: out.findingRow,
    ...(out.createdTask ? { task: out.createdTask } : {}),
  };
}

// ---------------------------------------------------------------------------
// State Query & Gate Line
// ---------------------------------------------------------------------------

function enrichVisualResult(
  projectId: number,
  row: typeof visualResults.$inferSelect,
  referenceSource: "mock" | "accepted" | null,
): VisualResultItem {
  return {
    ...row,
    referenceUrl: buildVisualFileUrl(projectId, row.referencePath),
    currentUrl: buildVisualFileUrl(projectId, row.currentPath),
    diffUrl: buildVisualFileUrl(projectId, row.diffPath),
    referenceSource,
  };
}

export async function getVisualState(
  deps: { db: DaedalusDb; dataDir: string; execGit?: typeof execGit },
  projectId: number,
): Promise<VisualGateData> {
  const project = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    throw new VisualError(`Project ${projectId} not found.`, 404);
  }

  const shaping = deps.db
    .select()
    .from(shapingState)
    .where(eq(shapingState.projectId, projectId))
    .get();

  const releaseVersion = shaping?.activeMilestoneVersion ?? null;
  const releaseBranch = shaping?.activeMilestoneBranch ?? null;

  if (!releaseVersion) {
    return {
      approvedMock: null,
      pendingMockConfirmation: null,
      screenSource: "none",
      markersLocked: false,
      screenList: [],
      latestRun: null,
      latestRunOnHead: null,
      results: [],
      gateLine: { status: "fail", detail: "No active release milestone" },
    };
  }

  const gitCmd = deps.execGit ?? execGit;
  const currentHeadSha = releaseBranch
    ? await resolveBranchHeadSha(project.localPath, releaseBranch, gitCmd)
    : null;

  const frozenMock = deps.db
    .select()
    .from(approvedMocks)
    .where(
      and(
        eq(approvedMocks.projectId, projectId),
        eq(approvedMocks.releaseVersion, releaseVersion),
      ),
    )
    .get();

  const approvedMockInfo: ApprovedMockInfo | null = frozenMock
    ? {
        sha256: frozenMock.sha256,
        source: frozenMock.source as "start-milestone" | "owner-confirmed",
        confirmedBy: frozenMock.confirmedBy,
        confirmedAt: frozenMock.confirmedAt,
      }
    : null;

  let pendingMockConfirmation: PendingMockConfirmation | null = null;
  if (!frozenMock && currentHeadSha) {
    const headMock = await readHeadMockHtml(project.localPath, currentHeadSha, gitCmd);
    if (headMock) {
      pendingMockConfirmation = {
        sha256: headMock.sha256,
        htmlPreview: headMock.html,
        headSha: currentHeadSha,
      };
    }
  }

  const screenList = getVisualScreenList(deps.db, projectId, releaseVersion);

  const runsList = deps.db
    .select()
    .from(visualRuns)
    .where(
      and(
        eq(visualRuns.projectId, projectId),
        eq(visualRuns.releaseVersion, releaseVersion),
      ),
    )
    .orderBy(desc(visualRuns.id))
    .all();

  const latestRun = runsList[0] ?? null;
  const latestRunOnHead = currentHeadSha
    ? runsList.find((r) => r.headSha === currentHeadSha) ?? null
    : null;
  const displayRun = latestRunOnHead ?? latestRun;

  const rawResults = displayRun
    ? deps.db
        .select()
        .from(visualResults)
        .where(eq(visualResults.runId, displayRun.id))
        .orderBy(visualResults.id)
        .all()
    : [];

  const refs = deps.db
    .select()
    .from(visualReferences)
    .where(eq(visualReferences.projectId, projectId))
    .all();
  const refSourceByScreen = new Map(
    refs.map((r) => [r.screenName, r.source as "mock" | "accepted"]),
  );

  const enrichedResults = rawResults.map((r) =>
    enrichVisualResult(projectId, r, refSourceByScreen.get(r.screenName) ?? null),
  );

  const screenSource: "markers" | "list" | "none" = displayRun
    ? (displayRun.screenSource as "markers" | "list" | "none")
    : screenList.length > 0
      ? "list"
      : "none";
  const markersLocked = screenSource === "markers";

  const visualFindings = deps.db
    .select()
    .from(gateFindings)
    .where(
      and(
        eq(gateFindings.projectId, projectId),
        eq(gateFindings.releaseVersion, releaseVersion),
        eq(gateFindings.check, "visual"),
      ),
    )
    .all();
  const openFindings = visualFindings.filter((f) => f.state === "open");

  let gateStatus: "pass" | "fail" = "fail";
  let gateDetail: string;

  if (!currentHeadSha) {
    gateDetail = "Release branch head unknown";
  } else if (!frozenMock) {
    gateDetail = "Approved mock not confirmed for this release";
  } else if (latestRun?.status === "running") {
    gateDetail = "Visual diff is running";
  } else if (!latestRunOnHead) {
    gateDetail = "Visual diff has not run on current head";
  } else if (latestRunOnHead.mockSha256 !== frozenMock.sha256) {
    gateDetail = "Visual diff has not run against the current approved mock";
  } else if (latestRunOnHead.status === "error") {
    gateDetail = latestRunOnHead.error ?? "Latest visual diff run errored";
  } else {
    const headResults =
      displayRun?.id === latestRunOnHead.id
        ? enrichedResults
        : deps.db
            .select()
            .from(visualResults)
            .where(eq(visualResults.runId, latestRunOnHead.id))
            .all()
            .map((r) =>
              enrichVisualResult(projectId, r, refSourceByScreen.get(r.screenName) ?? null),
            );

    const openBlocking = openFindings.filter((f) => f.blocking);
    const undecidedNonBlocking = openFindings.filter(
      (f) => !f.blocking && (!f.outcome || !f.outcome.trim()),
    );
    const errorResults = headResults.filter((r) => r.status === "error");
    const undecidedDiffs = headResults.filter((r) => r.status === "different" && !r.decision);
    const rejectedDiffs = headResults.filter(
      (r) => r.status === "different" && r.decision === "rejected",
    );

    if (errorResults.length > 0) {
      gateDetail = `${errorResults.length} screen(s) errored during visual diff`;
    } else if (openBlocking.length > 0 || rejectedDiffs.length > 0) {
      gateDetail = `${Math.max(openBlocking.length, rejectedDiffs.length)} blocking visual finding(s) open`;
    } else if (undecidedDiffs.length > 0) {
      gateDetail = `${undecidedDiffs.length} screen difference(s) need decision`;
    } else if (undecidedNonBlocking.length > 0) {
      gateDetail = "No-screens visual finding needs decision";
    } else {
      gateStatus = "pass";
      gateDetail =
        headResults.length === 0
          ? "No screens (decision recorded)"
          : `All ${headResults.length} screen(s) verified`;
    }
  }

  return {
    approvedMock: approvedMockInfo,
    pendingMockConfirmation,
    screenSource,
    markersLocked,
    screenList,
    latestRun,
    latestRunOnHead,
    results: enrichedResults,
    gateLine: {
      status: gateStatus,
      detail: gateDetail,
    },
  };
}

// ---------------------------------------------------------------------------
// Stop / Shutdown / Startup Hooks (matching uat-scripts.ts)
// ---------------------------------------------------------------------------

export function cleanupVisualOnSessionStop(
  db: DaedalusDb,
  projectId: number,
  sessionId?: string,
): void {
  const active = activeVisualRuns.get(projectId);
  if (active) {
    active.cancelled = true;
    void active.closeBrowsers();
    activeVisualRuns.delete(projectId);
  }

  const now = new Date().toISOString();
  db.update(visualRuns)
    .set({
      status: "error",
      error: "session stopped",
      finishedAt: now,
    })
    .where(
      sessionId
        ? and(
            eq(visualRuns.projectId, projectId),
            eq(visualRuns.sessionId, sessionId),
            eq(visualRuns.status, "running"),
          )
        : and(eq(visualRuns.projectId, projectId), eq(visualRuns.status, "running")),
    )
    .run();
}

export async function stopAllVisualRuns(db: DaedalusDb): Promise<void> {
  const closers: Promise<void>[] = [];
  for (const [, active] of activeVisualRuns) {
    active.cancelled = true;
    closers.push(active.closeBrowsers().catch(() => undefined));
  }
  activeVisualRuns.clear();
  await Promise.allSettled(closers);

  const now = new Date().toISOString();
  db.update(visualRuns)
    .set({
      status: "error",
      error: "server stopped",
      finishedAt: now,
    })
    .where(eq(visualRuns.status, "running"))
    .run();
}

export function recoverVisualRunsOnStartup(db: DaedalusDb): void {
  const now = new Date().toISOString();
  db.update(visualRuns)
    .set({
      status: "error",
      error: "server restarted",
      finishedAt: now,
    })
    .where(eq(visualRuns.status, "running"))
    .run();
}
