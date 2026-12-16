import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { chromium, type Page } from "playwright";
import { PNG } from "pngjs";
import {
  approvedMocks,
  gateFindings,
  gateRuns,
  openDb,
  projects,
  providers,
  shapingState,
  tasks,
  visualRuns,
  type DaedalusDb,
} from "@daedalus/db";
import { shipChecklist } from "@daedalus/core/profiles";
import {
  acceptVisualResult,
  approveMockDoc,
  approvePlanDoc,
  approveSpecDoc,
  beginMockSession,
  beginPlanSession,
  beginSpecInterview,
  buildMockPrompt,
  checkAppNavigationOrigin,
  comparePngBuffers,
  computeElementClipRect,
  confirmApprovedMock,
  createSolidPng,
  decideFinding,
  defaultVisualCapturer,
  getReleaseGate,
  getUatState,
  getVisualState,
  markUatItem,
  parsePngBuffer,
  recoverUatSessionsOnStartup,
  rejectVisualResult,
  resolveVisualFilePath,
  saveIntakeDoc,
  setChecklistItem,
  setUatAppConfig,
  setVisualScreenList,
  startMilestoneRelease,
  startUatSession,
  startVisualRun,
  stopAllUatSessions,
  stopUatSession,
  validateAppPath,
  validateMockAnchor,
  validateMockMarkers,
  validateScreenList,
  validateScreenName,
  VISUAL_MAX_HEIGHT,
  VISUAL_VIEWPORT,
  VisualError,
  type UatBrowserLauncher,
  type UatDeps,
  type UatPortProbe,
  type UatProcessRunner,
  type UatUrlProbe,
  type VisualCaptureItem,
  type VisualCapturer,
} from "../src/index.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function createBandPng(
  width: number,
  height: number,
  baseRgba: [number, number, number, number],
  bandRows: number,
  bandRgba: [number, number, number, number],
): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    const color = y < bandRows ? bandRgba : baseRgba;
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      png.data[idx] = color[0];
      png.data[idx + 1] = color[1];
      png.data[idx + 2] = color[2];
      png.data[idx + 3] = color[3];
    }
  }
  return PNG.sync.write(png);
}

function makeMockVisualCapturer(opts: {
  markers?: Array<{ name: string; appPath: string }>;
  mockPngByScreen?: Record<string, Buffer | { error: string }>;
  appPngByScreen?: Record<
    string,
    Buffer | { error: string; finalUrl?: string; redirectUrls?: string[] }
  >;
}): VisualCapturer {
  const defaultMockPng = createSolidPng(40, 40, [0, 100, 200, 255]);
  const defaultAppPng = createSolidPng(40, 40, [0, 100, 200, 255]);

  return {
    readMockMarkers: async () =>
      (opts.markers ?? []).map((m) => ({ name: m.name, appPath: m.appPath })),
    captureMock: async (_html, fallbackScreens) => {
      const markers = opts.markers ?? [];
      const usingMarkers = markers.length > 0;
      const screens = usingMarkers
        ? markers.map((m) => ({ name: m.name, appPath: m.appPath, mockAnchor: null }))
        : fallbackScreens;
      const screenSource = usingMarkers
        ? ("markers" as const)
        : screens.length > 0
          ? ("list" as const)
          : ("none" as const);
      const captures = new Map<string, VisualCaptureItem>();
      for (const s of screens) {
        const override = opts.mockPngByScreen?.[s.name];
        if (override && !Buffer.isBuffer(override)) {
          captures.set(s.name, { screenName: s.name, png: null, error: override.error });
        } else {
          captures.set(s.name, {
            screenName: s.name,
            png: override ?? defaultMockPng,
          });
        }
      }
      return { screenSource, screens, captures };
    },
    captureApp: async (_origin, screens) => {
      const captures = new Map<string, VisualCaptureItem>();
      for (const s of screens) {
        const override = opts.appPngByScreen?.[s.name];
        if (override && !Buffer.isBuffer(override)) {
          captures.set(s.name, {
            screenName: s.name,
            png: null,
            error: override.error,
            finalUrl: override.finalUrl,
            redirectUrls: override.redirectUrls,
          });
        } else {
          captures.set(s.name, {
            screenName: s.name,
            png: override ?? defaultAppPng,
          });
        }
      }
      return captures;
    },
  };
}

function makeFakeDeps(
  db: DaedalusDb,
  dataDir: string,
  visualCapturer?: VisualCapturer,
  overrides?: {
    processRunner?: UatProcessRunner;
    browserLauncher?: UatBrowserLauncher;
  },
): UatDeps {
  const processRunner: UatProcessRunner =
    overrides?.processRunner ?? (async () => ({ pid: 22222, kill: () => {} }));
  const urlProbe: UatUrlProbe = async () => true;
  const portProbe: UatPortProbe = async () => false;
  const browserLauncher: UatBrowserLauncher =
    overrides?.browserLauncher ??
    (async () => ({
      browser: { close: async () => {} },
      context: {
        close: async () => {},
        tracing: { stop: async () => {} },
        newPage: async () =>
          ({ goto: async () => null, screenshot: async () => Buffer.from("") }) as unknown as Page,
      },
      page: {
        goto: async () => null,
        screenshot: async () => Buffer.from(""),
      } as unknown as Page,
    }));

  return {
    db,
    dataDir,
    processRunner,
    urlProbe,
    portProbe,
    browserLauncher,
    visualCapturer,
  };
}

describe("Visual diff against approved mock (T6.6, ADR 0025)", () => {
  let testDir: string;
  let dataDir: string;
  let repoDir: string;
  let db: DaedalusDb;
  let projectRow: typeof projects.$inferSelect;

  const samplePlan = [
    "# Plan — VisualProj",
    "",
    "## M1 — v1.0 Visual Release",
    "",
    "Done when: UI matches approved mock.",
    "",
    "- [ ] **T1.1 Build UI** `[claude]` — [[SPEC#Overview]]",
    "  Build UI.",
    "  check: `echo ok`",
    "",
  ].join("\n");

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "daedalus-visual-test-"));
    dataDir = join(testDir, "data");
    mkdirSync(dataDir, { recursive: true });
    db = openDb(join(dataDir, "test.db"));

    repoDir = join(testDir, "repo");
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "--initial-branch=main");
    git(repoDir, "config", "user.name", "Visual Tester");
    git(repoDir, "config", "user.email", "visual@example.com");

    writeFileSync(join(repoDir, "README.md"), "# Visual Project\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "initial commit");

    const [proj] = db
      .insert(projects)
      .values({
        name: "VisualProj",
        localPath: repoDir,
        profile: "personal",
        defaultBranch: "main",
        geminiAllowed: true,
      })
      .returning()
      .all();
    projectRow = proj!;

    db.insert(providers)
      .values({
        name: "claude",
        kind: "cli",
        launchCommand: "echo",
        roles: ["coder"],
        allowedProfiles: ["work", "client", "personal"],
      })
      .run();
  });

  afterEach(async () => {
    await stopAllUatSessions(db, dataDir);
    try {
      db.$client.close();
    } catch {
      // ignore
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  function setupShapingAndApproveMock(mockHtml: string): void {
    const docsDir = join(repoDir, "docs");
    mkdirSync(docsDir, { recursive: true });
    saveIntakeDoc(
      db,
      projectRow.id,
      repoDir,
      { fields: { problem: "Visual UI", users: "Owner", constraints: "Web" } },
      projectRow,
    );
    beginSpecInterview(db, projectRow.id, repoDir, projectRow);
    writeFileSync(
      join(docsDir, "SPEC.md"),
      "# Spec\n\n## Overview\nUI pages.\n\n## Verify\n- UI renders cleanly.\n",
      "utf8",
    );
    approveSpecDoc(db, projectRow.id, repoDir, undefined, projectRow);
    beginMockSession(db, projectRow.id, repoDir, "claude", projectRow);
    writeFileSync(join(docsDir, "mock.html"), mockHtml, "utf8");
    approveMockDoc(
      db,
      projectRow.id,
      repoDir,
      { artifactUrl: "https://example.com/mock", approvedBy: "Owner" },
      projectRow,
    );
    beginPlanSession(db, projectRow.id, repoDir, projectRow);
    writeFileSync(join(docsDir, "PLAN.md"), samplePlan, "utf8");
    approvePlanDoc(db, projectRow.id, repoDir, undefined, projectRow);
  }

  function seedVerifyStageCleanGate(headSha: string, defaultSha: string, version = "v1.0"): void {
    db.update(tasks)
      .set({ status: "done" })
      .where(eq(tasks.projectId, projectRow.id))
      .run();
    db.update(shapingState)
      .set({ activeMilestoneVerifyStartedAt: new Date().toISOString() })
      .where(eq(shapingState.projectId, projectRow.id))
      .run();
    db.insert(gateRuns)
      .values({
        projectId: projectRow.id,
        releaseVersion: version,
        headSha,
        defaultSha,
        status: "done",
        checks: {
          secrets: { status: "pass" },
          dependencies: { status: "pass" },
          securityTests: { status: "pass" },
          checklist: { status: "pass" },
        },
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      })
      .run();
  }

  async function seedReadyToShipPrerequisites(headSha: string, defaultSha: string, version = "v1.0") {
    seedVerifyStageCleanGate(headSha, defaultSha, version);
    for (const item of shipChecklist(projectRow.profile)) {
      await setChecklistItem(db, projectRow.id, item.id, true);
    }
    setUatAppConfig(db, projectRow.id, {
      startCommand: "pnpm dev",
      appUrl: "http://127.0.0.1:5173",
    });
    const uatState = await getUatState({ db, dataDir }, projectRow.id);
    for (const item of uatState.items) {
      await markUatItem({ db, dataDir }, projectRow.id, item.id, {
        result: "pass",
        headSha,
      });
    }
  }

  it("buildMockPrompt keeps existing instructions and adds data-screen / data-app-path rules", () => {
    const prompt = buildMockPrompt("VisualProj", "# Spec\n## Overview\n- Pages");
    expect(prompt).toContain("[Mock build] Project: VisualProj");
    expect(prompt).toContain("docs/mock.html");
    expect(prompt).toContain("## Overview");
    expect(prompt).toContain("data-screen");
    expect(prompt).toContain("data-app-path");
  });

  it("approveMockDoc stores mockApprovedSha256; startMilestoneRelease freezes approved_mocks when matching and refuses 409 if changed", async () => {
    const mockHtml =
      '<!DOCTYPE html><html><body><div data-screen="home" data-app-path="/">Home</div></body></html>';
    setupShapingAndApproveMock(mockHtml);

    const shapingBefore = db
      .select()
      .from(shapingState)
      .where(eq(shapingState.projectId, projectRow.id))
      .get();
    expect(shapingBefore?.mockApprovedSha256).toBe(sha256(mockHtml));

    // Modify docs/mock.html after approval -> refused with 409
    writeFileSync(
      join(repoDir, "docs", "mock.html"),
      '<!DOCTYPE html><html><body><div data-screen="home" data-app-path="/">Tampered</div></body></html>',
      "utf8",
    );
    await expect(
      startMilestoneRelease(
        db,
        projectRow.id,
        repoDir,
        { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
        projectRow,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: "mock.html changed since you approved it",
    });

    // No approvedMocks row created when aborted
    expect(db.select().from(approvedMocks).all().length).toBe(0);

    // Restore original approved docs/mock.html -> succeeds and copies HTML + sha256
    writeFileSync(join(repoDir, "docs", "mock.html"), mockHtml, "utf8");
    const started = await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );
    expect(started.ok).toBe(true);

    const frozenMock = db
      .select()
      .from(approvedMocks)
      .where(and(eq(approvedMocks.projectId, projectRow.id), eq(approvedMocks.releaseVersion, "v1.0")))
      .get();
    expect(frozenMock).toBeDefined();
    expect(frozenMock?.html).toBe(mockHtml);
    expect(frozenMock?.sha256).toBe(sha256(mockHtml));
    expect(frozenMock?.source).toBe("start-milestone");
  });

  it("refuses startMilestoneRelease when mockApprovedSha256 is NULL and allows it after re-approval via approveMockDoc", async () => {
    const mockHtml =
      '<!DOCTYPE html><html><body><div data-screen="home" data-app-path="/">Home</div></body></html>';
    setupShapingAndApproveMock(mockHtml);

    // Simulate pre-migration-0012 mock approval (mockApprovedSha256 = NULL)
    db.update(shapingState)
      .set({ mockApprovedSha256: null })
      .where(eq(shapingState.projectId, projectRow.id))
      .run();

    await expect(
      startMilestoneRelease(
        db,
        projectRow.id,
        repoDir,
        { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
        projectRow,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message:
        "Approve the mock again: it was approved before Daedalus recorded which version you approved.",
    });

    // Re-approve mock via approveMockDoc -> sets mockApprovedSha256 and allows Start milestone
    approveMockDoc(
      db,
      projectRow.id,
      repoDir,
      { artifactUrl: "https://example.com/mock", approvedBy: "Owner" },
      projectRow,
    );
    const started = await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );
    expect(started.ok).toBe(true);
  });

  it("confirmApprovedMock works once on release head mock.html when no copy exists, refuses if copy exists or head sha changed", async () => {
    const headMock =
      '<!DOCTYPE html><html><body><div data-screen="dash" data-app-path="/">Dash</div></body></html>';
    git(repoDir, "checkout", "-b", "daedalus/release-v1.0", "main");
    mkdirSync(join(repoDir, "docs"), { recursive: true });
    writeFileSync(join(repoDir, "docs", "mock.html"), headMock, "utf8");
    git(repoDir, "add", "docs/mock.html");
    git(repoDir, "commit", "-m", "add head mock");
    git(repoDir, "checkout", "main");

    db.insert(shapingState)
      .values({
        projectId: projectRow.id,
        activeMilestoneVersion: "v1.0",
        activeMilestoneCode: "M1",
        activeMilestoneBranch: "daedalus/release-v1.0",
        activeMilestoneFrozen: true,
        activeMilestoneVerifyStartedAt: new Date().toISOString(),
      })
      .run();

    // Mismatched sha256 -> 409
    await expect(
      confirmApprovedMock(
        { db, dataDir },
        projectRow.id,
        { confirmedBy: "Carls", sha256: "0".repeat(64) },
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Valid confirmation succeeds
    const confirmed = await confirmApprovedMock(
      { db, dataDir },
      projectRow.id,
      { confirmedBy: "Carls", sha256: sha256(headMock) },
    );
    expect(confirmed.source).toBe("owner-confirmed");
    expect(confirmed.sha256).toBe(sha256(headMock));
    expect(confirmed.confirmedBy).toBe("Carls");

    // Second call refused with 409
    await expect(
      confirmApprovedMock(
        { db, dataDir },
        projectRow.id,
        { confirmedBy: "Carls", sha256: sha256(headMock) },
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("confirmApprovedMock refuses missing or malformed sha256 with 400", async () => {
    const headMock =
      '<!DOCTYPE html><html><body><div data-screen="dash" data-app-path="/">Dash</div></body></html>';
    git(repoDir, "checkout", "-b", "daedalus/release-v1.0", "main");
    mkdirSync(join(repoDir, "docs"), { recursive: true });
    writeFileSync(join(repoDir, "docs", "mock.html"), headMock, "utf8");
    git(repoDir, "add", "docs/mock.html");
    git(repoDir, "commit", "-m", "add head mock");
    git(repoDir, "checkout", "main");

    db.insert(shapingState)
      .values({
        projectId: projectRow.id,
        activeMilestoneVersion: "v1.0",
        activeMilestoneCode: "M1",
        activeMilestoneBranch: "daedalus/release-v1.0",
        activeMilestoneFrozen: true,
        activeMilestoneVerifyStartedAt: new Date().toISOString(),
      })
      .run();

    await expect(
      confirmApprovedMock(
        { db, dataDir },
        projectRow.id,
        { confirmedBy: "Carls", sha256: "" },
      ),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      confirmApprovedMock(
        { db, dataDir },
        projectRow.id,
        { confirmedBy: "Carls", sha256: "not-a-sha256" },
      ),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      confirmApprovedMock(
        { db, dataDir },
        projectRow.id,
        { confirmedBy: "Carls", sha256: "A".repeat(64) },
      ),
    ).rejects.toMatchObject({ status: 400 });

    expect(db.select().from(approvedMocks).all().length).toBe(0);
  });

  it("pure validation rejects malformed screen names, appPaths, mockAnchors, missing data-screen, duplicates, and >50 screens", () => {
    expect(validateScreenName("home-1")).toBe("home-1");
    expect(() => validateScreenName("")).toThrow(VisualError);
    expect(() => validateScreenName("Upper")).toThrow(VisualError);
    expect(() => validateScreenName("bad_name")).toThrow(VisualError);
    expect(() => validateScreenName("a".repeat(61))).toThrow(VisualError);

    expect(validateAppPath("/settings?tab=security")).toBe("/settings?tab=security");
    expect(() => validateAppPath("settings")).toThrow(VisualError);
    expect(() => validateAppPath("https://evil.com/a")).toThrow(VisualError);
    expect(() => validateAppPath("javascript:alert(1)")).toThrow(VisualError);
    expect(() => validateAppPath("//evil.com/a")).toThrow(VisualError);
    expect(() => validateAppPath("/a\\b")).toThrow(VisualError);
    expect(() => validateAppPath("/bad path")).toThrow(VisualError);
    expect(() => validateAppPath("/bad\npath")).toThrow(VisualError);
    expect(() => validateAppPath(`/${"a".repeat(300)}`)).toThrow(VisualError);

    expect(validateMockAnchor("")).toBeNull();
    expect(validateMockAnchor("#login-panel")).toBe("#login-panel");
    expect(() => validateMockAnchor("login")).toThrow(VisualError);
    expect(() => validateMockAnchor("#bad space")).toThrow(VisualError);

    expect(() =>
      validateMockMarkers([{ name: null, appPath: "/" }]),
    ).toThrow(VisualError);
    expect(() =>
      validateMockMarkers([
        { name: "home", appPath: "/" },
        { name: "home", appPath: "/home" },
      ]),
    ).toThrow(VisualError);

    const fiftyOne = Array.from({ length: 51 }, (_, i) => ({
      name: `screen-${i}`,
      appPath: `/s-${i}`,
    }));
    expect(() => validateScreenList(fiftyOne)).toThrow(VisualError);
    expect(() =>
      validateScreenList([
        { name: "dup", appPath: "/a" },
        { name: "dup", appPath: "/b" },
      ]),
    ).toThrow(VisualError);
  });

  it("markers win over owner-typed fallback list; setVisualScreenList refuses 409 when frozen mock has markers; fallback list works when mock has no markers", async () => {
    const markedMock =
      '<html><body><div data-screen="home" data-app-path="/">Home</div></body></html>';
    setupShapingAndApproveMock(markedMock);
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );

    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = git(repoDir, "rev-parse", "main");
    await seedReadyToShipPrerequisites(headSha, defaultSha);

    const capturerWithMarkers = makeMockVisualCapturer({
      markers: [{ name: "home", appPath: "/" }],
    });

    // Updating fallback list is refused when frozen mock has markers
    await expect(
      setVisualScreenList(
        makeFakeDeps(db, dataDir, capturerWithMarkers),
        projectRow.id,
        [{ name: "manual", appPath: "/manual", mockAnchor: "#sec" }],
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Now test fallback list when frozen mock has NO markers
    const unmarkedMock = '<html><body><section id="sec">Plain</section></body></html>';
    db.update(approvedMocks)
      .set({ html: unmarkedMock, sha256: sha256(unmarkedMock) })
      .where(eq(approvedMocks.projectId, projectRow.id))
      .run();

    const capturerNoMarkers = makeMockVisualCapturer({ markers: [] });
    const savedList = await setVisualScreenList(
      makeFakeDeps(db, dataDir, capturerNoMarkers),
      projectRow.id,
      [{ name: "manual", appPath: "/manual", mockAnchor: "#sec" }],
    );
    expect(savedList).toEqual([{ name: "manual", appPath: "/manual", mockAnchor: "#sec" }]);

    const deps = makeFakeDeps(db, dataDir, capturerNoMarkers);
    await startUatSession(deps, projectRow.id);
    const state = await getVisualState(deps, projectRow.id);
    expect(state.screenSource).toBe("list");
    expect(state.results.length).toBe(1);
    expect(state.results[0]?.screenName).toBe("manual");
    expect(state.results[0]?.status).toBe("same");
  });

  it("comparePngBuffers handles identical images, noise below 0.5%, changed areas >0.5%, different sizes (padded & different), and invalid/oversized PNGs", () => {
    const base = createSolidPng(100, 100, [30, 60, 90, 255]);
    const sameRes = comparePngBuffers(base, base);
    expect(sameRes.status).toBe("same");
    expect(sameRes.diffRatio).toBe(0);

    // 1 changed pixel in 100x100 = 0.01% (< 0.5%) -> same
    const noisy = PNG.sync.read(base);
    noisy.data[0] = 255;
    noisy.data[1] = 255;
    noisy.data[2] = 255;
    const minorBuf = PNG.sync.write(noisy);
    const minorRes = comparePngBuffers(base, minorBuf);
    expect(minorRes.status).toBe("same");
    expect(minorRes.diffRatio).toBeLessThanOrEqual(0.005);

    // 10 rows changed in 100x100 = 10% (> 0.5%) -> different
    const changed = createBandPng(100, 100, [30, 60, 90, 255], 10, [240, 20, 20, 255]);
    const diffRes = comparePngBuffers(base, changed);
    expect(diffRes.status).toBe("different");
    expect(diffRes.diffRatio).toBeGreaterThan(0.005);
    expect(diffRes.diffBuffer.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    // Different dimensions (e.g. transparent padding region) -> padded to max and marked different
    const smallTransparent = createSolidPng(100, 80, [0, 0, 0, 0]);
    const tallTransparent = createSolidPng(100, 120, [0, 0, 0, 0]);
    const sizeRes = comparePngBuffers(smallTransparent, tallTransparent);
    expect(sizeRes.width).toBe(100);
    expect(sizeRes.height).toBe(120);
    expect(sizeRes.status).toBe("different");

    // Non-PNG bytes rejected
    expect(() => comparePngBuffers(Buffer.from("not-a-png"), base)).toThrow(VisualError);
  });

  it("references start from mock, reset when approved_mocks.sha256 changes, accept copies to references/ and passes on rerun, reject logs deduped blocking finding (fix-task only), and Ship gate enforces visual decisions", async () => {
    const mockHtml =
      '<html><body><div data-screen="home" data-app-path="/">H</div><div data-screen="billing" data-app-path="/billing">B</div></body></html>';
    setupShapingAndApproveMock(mockHtml);
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );
    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = git(repoDir, "rev-parse", "main");
    await seedReadyToShipPrerequisites(headSha, defaultSha);

    const mockPng = createSolidPng(40, 40, [10, 80, 200, 255]);
    const appNewPng = createSolidPng(40, 40, [220, 40, 40, 255]);

    const depsDiff = makeFakeDeps(
      db,
      dataDir,
      makeMockVisualCapturer({
        markers: [
          { name: "home", appPath: "/" },
          { name: "billing", appPath: "/billing" },
        ],
        mockPngByScreen: { home: mockPng, billing: mockPng },
        appPngByScreen: { home: appNewPng, billing: appNewPng },
      }),
    );

    await startUatSession(depsDiff, projectRow.id);

    const s1 = await getVisualState(depsDiff, projectRow.id);
    expect(s1.results.length).toBe(2);
    expect(s1.results[0]?.status).toBe("different");
    expect(s1.results[0]?.referenceSource).toBe("mock");
    expect(s1.gateLine.status).toBe("fail");

    // Ship blocked by undecided diffs
    const gateUndecided = await getReleaseGate(db, projectRow, { dataDir });
    expect(gateUndecided.status).toBe("blocked");

    const homeResult = s1.results.find((r) => r.screenName === "home")!;
    const billingResult = s1.results.find((r) => r.screenName === "billing")!;

    // Accept home -> copies PNG into references/<screen>.png and sets referenceSource = accepted
    const accepted = await acceptVisualResult(depsDiff, projectRow.id, homeResult.id, {
      runId: homeResult.runId,
      currentSha256: homeResult.currentSha256!,
      note: "New brand header approved",
      decidedBy: "Owner",
    });
    expect(accepted.reference.source).toBe("accepted");
    expect(accepted.reference.path).toMatch(/^references\/home-[0-9a-f]{16}\.png$/);
    expect(existsSync(join(dataDir, "visual", String(projectRow.id), accepted.reference.path))).toBe(
      true,
    );

    // Reject billing -> creates one blocking finding with check = "visual"
    const rej1 = await rejectVisualResult(depsDiff, projectRow.id, billingResult.id, {
      runId: billingResult.runId,
      currentSha256: billingResult.currentSha256!,
      note: "Billing table broken",
      decidedBy: "Owner",
    });
    expect(rej1.finding.check).toBe("visual");
    expect(rej1.finding.blocking).toBe(true);

    // Blocking finding accepts ONLY fix-task (accept/defer refused with 400)
    await expect(
      decideFinding(db, projectRow.id, rej1.finding.id, {
        outcome: "accept",
        reason: "Trying to waive a visual bug",
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      decideFinding(db, projectRow.id, rej1.finding.id, {
        outcome: "defer",
        reason: "Trying to defer a visual bug",
      }),
    ).rejects.toMatchObject({ status: 400 });

    // Run again on same app screenshots -> home is now SAME (against accepted ref), billing still DIFFERENT
    const run2 = await startVisualRun(depsDiff, projectRow.id);
    await run2.promise;

    const s2 = await getVisualState(depsDiff, projectRow.id);
    const homeR2 = s2.results.find((r) => r.screenName === "home")!;
    const billingR2 = s2.results.find((r) => r.screenName === "billing")!;
    expect(homeR2.status).toBe("same");
    expect(billingR2.status).toBe("different");

    // Reject billing again on run 2 -> STILL only ONE deduped visual:diff:billing finding
    await rejectVisualResult(depsDiff, projectRow.id, billingR2.id, {
      runId: billingR2.runId,
      currentSha256: billingR2.currentSha256!,
      note: "Still broken",
      checkCommand: "pnpm test:billing",
    });
    const billingFindings = db
      .select()
      .from(gateFindings)
      .where(
        and(
          eq(gateFindings.projectId, projectRow.id),
          eq(gateFindings.fingerprint, "visual:diff:billing"),
        ),
      )
      .all();
    expect(billingFindings.length).toBe(1);
    expect(billingFindings[0]?.fixTaskId).toBeTruthy();

    // Even with a fix-task created, open blocking finding still blocks Ship
    const gateBlockedWithFix = await getReleaseGate(db, projectRow, { dataDir });
    expect(gateBlockedWithFix.status).toBe("blocked");

    // Once billing app matches mock -> next run marks billing SAME and resolves the finding -> Ship passes!
    await stopUatSession(depsDiff, projectRow.id);
    const depsBillingFixed = makeFakeDeps(
      db,
      dataDir,
      makeMockVisualCapturer({
        markers: [
          { name: "home", appPath: "/" },
          { name: "billing", appPath: "/billing" },
        ],
        mockPngByScreen: { home: mockPng, billing: mockPng },
        appPngByScreen: { home: appNewPng, billing: mockPng },
      }),
    );
    await startUatSession(depsBillingFixed, projectRow.id);
    const gateBlockedQueued = await getReleaseGate(db, projectRow, { dataDir });
    expect(gateBlockedQueued.status).toBe("blocked");
    expect(gateBlockedQueued.blockedReason).toContain("FIX-1");

    // Mark the fix task done so the gate can pass once the visual diff is resolved.
    db.update(tasks).set({ status: "done" }).where(eq(tasks.id, billingFindings[0]!.fixTaskId!)).run();
    const gatePass = await getReleaseGate(db, projectRow, { dataDir });
    expect(gatePass.status).toBe("pass");

    // Change approved_mocks.sha256 -> accepted home reference is invalidated and reset from new mock!
    const updatedMockHtml =
      '<html><body><div data-screen="home" data-app-path="/">H2</div><div data-screen="billing" data-app-path="/billing">B</div></body></html>';
    db.update(approvedMocks)
      .set({ html: updatedMockHtml, sha256: sha256(updatedMockHtml) })
      .where(eq(approvedMocks.projectId, projectRow.id))
      .run();

    const run3 = await startVisualRun(depsBillingFixed, projectRow.id);
    await run3.promise;
    const s3 = await getVisualState(depsBillingFixed, projectRow.id);
    const homeR3 = s3.results.find((r) => r.screenName === "home")!;
    expect(homeR3.status).toBe("different");
    expect(homeR3.referenceSource).toBe("mock");
  });

  it("error screen adds blocking finding and blocks Ship; no screens adds non-blocking finding (needs-decision until decided)", async () => {
    const emptyMock = "<html><body><div>No markers</div></body></html>";
    setupShapingAndApproveMock(emptyMock);
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );
    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = git(repoDir, "rev-parse", "main");
    await seedReadyToShipPrerequisites(headSha, defaultSha);

    // 1. No screens -> non-blocking finding, gate = needs-decision, deciding accept allows Ship
    const depsEmpty = makeFakeDeps(db, dataDir, makeMockVisualCapturer({ markers: [] }));
    await startUatSession(depsEmpty, projectRow.id);

    const noScreensFindings = db
      .select()
      .from(gateFindings)
      .where(
        and(
          eq(gateFindings.projectId, projectRow.id),
          eq(gateFindings.fingerprint, "visual:no-screens"),
        ),
      )
      .all();
    expect(noScreensFindings.length).toBe(1);
    expect(noScreensFindings[0]?.blocking).toBe(false);

    const gateNeedsDecision = await getReleaseGate(db, projectRow, { dataDir });
    expect(gateNeedsDecision.status).toBe("needs-decision");

    await decideFinding(db, projectRow.id, noScreensFindings[0]!.id, {
      outcome: "accept",
      reason: "Headless API release has no UI screens",
    });
    const gateAfterNoScreenAccept = await getReleaseGate(db, projectRow, { dataDir });
    expect(gateAfterNoScreenAccept.status).toBe("pass");

    // 2. Error screen -> blocking finding and Ship blocked
    await stopUatSession(depsEmpty, projectRow.id);
    const errMock = '<html><body><div data-screen="broken" data-app-path="/broken">X</div></body></html>';
    db.update(approvedMocks)
      .set({ html: errMock, sha256: sha256(errMock) })
      .where(eq(approvedMocks.projectId, projectRow.id))
      .run();

    const depsErr = makeFakeDeps(
      db,
      dataDir,
      makeMockVisualCapturer({
        markers: [{ name: "broken", appPath: "/broken" }],
        appPngByScreen: { broken: { error: "Redirected off origin to https://evil.com" } },
      }),
    );
    await startUatSession(depsErr, projectRow.id);

    const sErr = await getVisualState(depsErr, projectRow.id);
    expect(sErr.results[0]?.status).toBe("error");
    const errFinding = db
      .select()
      .from(gateFindings)
      .where(
        and(
          eq(gateFindings.projectId, projectRow.id),
          eq(gateFindings.fingerprint, "visual:error:broken"),
        ),
      )
      .get();
    expect(errFinding?.blocking).toBe(true);

    const gateBlocked = await getReleaseGate(db, projectRow, { dataDir });
    expect(gateBlocked.status).toBe("blocked");
  });

  it("refuses acceptVisualResult and rejectVisualResult with 409 on stale runId, stale currentSha256, newer run, or moved release head", async () => {
    const mockHtml = '<html><body><div data-screen="home" data-app-path="/">H</div></body></html>';
    setupShapingAndApproveMock(mockHtml);
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );
    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = git(repoDir, "rev-parse", "main");
    await seedReadyToShipPrerequisites(headSha, defaultSha);

    const deps = makeFakeDeps(
      db,
      dataDir,
      makeMockVisualCapturer({
        markers: [{ name: "home", appPath: "/" }],
        mockPngByScreen: { home: createSolidPng(30, 30, [10, 20, 30, 255]) },
        appPngByScreen: { home: createSolidPng(30, 30, [200, 20, 30, 255]) },
      }),
    );
    await startUatSession(deps, projectRow.id);
    const s1 = await getVisualState(deps, projectRow.id);
    const res1 = s1.results[0]!;

    // Stale runId -> 409
    await expect(
      acceptVisualResult(deps, projectRow.id, res1.id, {
        runId: res1.runId + 999,
        currentSha256: res1.currentSha256!,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Stale currentSha256 -> 409
    await expect(
      rejectVisualResult(deps, projectRow.id, res1.id, {
        runId: res1.runId,
        currentSha256: "f".repeat(64),
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Start a newer run -> old result refused 409
    const run2 = await startVisualRun(deps, projectRow.id);
    await run2.promise;
    await expect(
      acceptVisualResult(deps, projectRow.id, res1.id, {
        runId: res1.runId,
        currentSha256: res1.currentSha256!,
      }),
    ).rejects.toMatchObject({ status: 409 });

    const s2 = await getVisualState(deps, projectRow.id);
    const res2 = s2.results[0]!;

    // Commit to release branch (head moves) -> res2 refused 409
    git(repoDir, "checkout", "daedalus/release-v1.0");
    writeFileSync(join(repoDir, "new-change.txt"), "changed\n");
    git(repoDir, "add", "new-change.txt");
    git(repoDir, "commit", "-m", "move head");
    git(repoDir, "checkout", "main");

    await expect(
      acceptVisualResult(deps, projectRow.id, res2.id, {
        runId: res2.runId,
        currentSha256: res2.currentSha256!,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("checkAppNavigationOrigin refuses any off-origin navigation/redirect", () => {
    expect(() =>
      checkAppNavigationOrigin("http://127.0.0.1:5173", [
        "http://127.0.0.1:5173/login",
        "http://127.0.0.1:5173/home",
      ]),
    ).not.toThrow();

    expect(() =>
      checkAppNavigationOrigin("http://127.0.0.1:5173", [
        "http://127.0.0.1:5173/sso",
        "https://evil.example.com/phish",
      ]),
    ).toThrow(VisualError);
  });

  it("resolveVisualFilePath refuses .. traversal, symlinks, non-PNG extensions, and non-PNG magic bytes", () => {
    const projectVisualDir = join(dataDir, "visual", String(projectRow.id));
    const refsDir = join(projectVisualDir, "references");
    mkdirSync(refsDir, { recursive: true });

    const validPng = createSolidPng(10, 10, [1, 2, 3, 255]);
    writeFileSync(join(refsDir, "home.png"), validPng);
    writeFileSync(join(refsDir, "fake.png"), "<html><script>alert(1)</script></html>");
    writeFileSync(join(refsDir, "note.txt"), "plain text");

    const outsidePng = join(testDir, "outside.png");
    writeFileSync(outsidePng, validPng);
    symlinkSync(outsidePng, join(refsDir, "sym.png"));

    const outsideDir = join(testDir, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "secret.png"), validPng);
    symlinkSync(outsideDir, join(projectVisualDir, "99"));

    // Valid PNG resolves cleanly
    const resolved = resolveVisualFilePath({ db, dataDir }, projectRow.id, [
      "references",
      "home.png",
    ]);
    expect(resolved.contentType).toBe("image/png");

    // Traversal refused (400)
    expect(() =>
      resolveVisualFilePath({ db, dataDir }, projectRow.id, ["..", "secret.png"]),
    ).toThrow(VisualError);

    // Non-PNG extension refused (400)
    expect(() =>
      resolveVisualFilePath({ db, dataDir }, projectRow.id, ["references", "note.txt"]),
    ).toThrow(VisualError);

    // Symlink file refused (403/404)
    expect(() =>
      resolveVisualFilePath({ db, dataDir }, projectRow.id, ["references", "sym.png"]),
    ).toThrow(VisualError);

    // Symlink directory refused (403)
    expect(() =>
      resolveVisualFilePath({ db, dataDir }, projectRow.id, ["99", "secret.png"]),
    ).toThrow(VisualError);

    // Non-PNG magic bytes disguised as .png refused (400)
    expect(() =>
      resolveVisualFilePath({ db, dataDir }, projectRow.id, ["references", "fake.png"]),
    ).toThrow(VisualError);
  });

  it("running visual diff is cancelled/cleaned on stopUatSession, stopAllUatSessions, and recoverUatSessionsOnStartup", async () => {
    const mockHtml = '<html><body><div data-screen="home" data-app-path="/">H</div></body></html>';
    setupShapingAndApproveMock(mockHtml);
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );
    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = git(repoDir, "rev-parse", "main");
    await seedReadyToShipPrerequisites(headSha, defaultSha);

    let mockBrowserClosed = false;
    let releaseHangingCapture!: () => void;
    const hangingPromise = new Promise<void>((resolve) => {
      releaseHangingCapture = resolve;
    });

    const slowCapturer: VisualCapturer = {
      readMockMarkers: async () => [{ name: "home", appPath: "/" }],
      captureMock: async (_html, _fallback, opts) => {
        opts?.onLaunch?.(async () => {
          mockBrowserClosed = true;
          releaseHangingCapture();
        });
        await hangingPromise;
        return {
          screenSource: "markers",
          screens: [{ name: "home", appPath: "/", mockAnchor: null }],
          captures: new Map(),
        };
      },
      captureApp: async () => new Map(),
    };

    const fastDeps = makeFakeDeps(
      db,
      dataDir,
      makeMockVisualCapturer({ markers: [{ name: "home", appPath: "/" }] }),
    );
    await startUatSession(fastDeps, projectRow.id);
    const [sessionRun] = db.select().from(visualRuns).all();
    expect(sessionRun?.status).toBe("done");

    const slowDeps = makeFakeDeps(db, dataDir, slowCapturer);
    const { runId, promise } = await startVisualRun(slowDeps, projectRow.id);
    // Stop session immediately while visual run is in progress
    await stopUatSession(slowDeps, projectRow.id);
    await promise;

    expect(mockBrowserClosed).toBe(true);
    const stoppedRun = db.select().from(visualRuns).where(eq(visualRuns.id, runId)).get();
    expect(stoppedRun?.status).toBe("error");
    expect(stoppedRun?.error).toContain("session stopped");

    // Also test stopAllUatSessions on an orphaned running visual_runs row
    const [orphanedStopAll] = db
      .insert(visualRuns)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        headSha,
        mockSha256: sha256(mockHtml),
        screenSource: "markers",
        status: "running",
      })
      .returning()
      .all();
    await stopAllUatSessions(db, dataDir);
    const stoppedByAll = db
      .select()
      .from(visualRuns)
      .where(eq(visualRuns.id, orphanedStopAll!.id))
      .get();
    expect(stoppedByAll?.status).toBe("error");
    expect(stoppedByAll?.error).toBe("server stopped");
    const sessionRunAfterStopAll = db
      .select()
      .from(visualRuns)
      .where(eq(visualRuns.id, sessionRun!.id))
      .get();
    expect(sessionRunAfterStopAll?.status).toBe("done");

    // Also test recoverUatSessionsOnStartup marks running visual_runs as error ("server restarted")
    const [orphaned] = db
      .insert(visualRuns)
      .values({
        projectId: projectRow.id,
        releaseVersion: "v1.0",
        headSha,
        mockSha256: sha256(mockHtml),
        screenSource: "markers",
        status: "running",
      })
      .returning()
      .all();
    recoverUatSessionsOnStartup(db, dataDir);
    const recovered = db.select().from(visualRuns).where(eq(visualRuns.id, orphaned!.id)).get();
    expect(recovered?.status).toBe("error");
    expect(recovered?.error).toBe("server restarted");
  });

  it("real Playwright capture: offline mock blocks fetch and external <img> requests (0 server hits); captureApp blocks redirect off origin", async (ctx) => {
    let exe = "";
    try {
      exe = chromium.executablePath();
    } catch {
      // Chromium binary not installed
    }
    if (!exe || !existsSync(exe)) {
      console.warn(
        "Skipping real Chromium visual capture test: Playwright Chromium binary is not installed.",
      );
      ctx.skip();
      return;
    }

    const hits: string[] = [];
    const foreignHits: string[] = [];

    let foreignPort = 0;
    const foreignServer = createServer((req, res) => {
      foreignHits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<h1>Foreign Origin</h1>");
    });

    const appServer = createServer((req, res) => {
      const urlPath = req.url ?? "/";
      hits.push(urlPath);
      if (urlPath === "/redirect-away") {
        res.writeHead(302, { Location: `http://127.0.0.1:${foreignPort}/steal` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!DOCTYPE html><html><body><h1>Live App Home</h1></body></html>");
    });

    await new Promise<void>((resolve) => foreignServer.listen(0, "127.0.0.1", resolve));
    foreignPort = (foreignServer.address() as AddressInfo).port;

    await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", resolve));
    const appPort = (appServer.address() as AddressInfo).port;

    try {
      const appOrigin = `http://127.0.0.1:${appPort}`;
      const mockHtmlWithExfil = `<!DOCTYPE html>
<html>
  <body>
    <div data-screen="home" data-app-path="/">
      <h1>Mock Home</h1>
      <img src="${appOrigin}/hit?from=img" alt="x" />
    </div>
    <script>
      fetch("${appOrigin}/hit?from=fetch").catch(() => {});
    </script>
  </body>
</html>`;

      // 1. Offline mock capture MUST block both <img> and fetch() to the local server
      const mockResult = await defaultVisualCapturer.captureMock(mockHtmlWithExfil, []);
      expect(mockResult.screenSource).toBe("markers");
      expect(mockResult.screens).toEqual([{ name: "home", appPath: "/", mockAnchor: null }]);
      const mockItem = mockResult.captures.get("home");
      expect(mockItem?.png).toBeInstanceOf(Buffer);
      expect(mockItem?.png?.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      expect(hits.filter((u) => u.startsWith("/hit"))).toEqual([]);

      // 2. App capture succeeds on same origin, and marks redirect off origin as error without fetching foreign origin
      const appCaptures = await defaultVisualCapturer.captureApp(appOrigin, [
        { name: "home", appPath: "/", mockAnchor: null },
        { name: "escape", appPath: "/redirect-away", mockAnchor: null },
      ]);
      const homeCap = appCaptures.get("home");
      expect(homeCap?.png).toBeInstanceOf(Buffer);
      expect(homeCap?.png?.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );

      const escapeCap = appCaptures.get("escape");
      expect(escapeCap?.png).toBeNull();
      expect(escapeCap?.error).toBeTruthy();
      expect(foreignHits).toEqual([]);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => appServer.close(() => resolve())),
        new Promise<void>((resolve) => foreignServer.close(() => resolve())),
      ]);
    }
  });

  it("refuses acceptVisualResult and rejectVisualResult with 409 when activeMilestoneBranch is missing", async () => {
    const mockHtml = '<html><body><div data-screen="home" data-app-path="/">H</div></body></html>';
    setupShapingAndApproveMock(mockHtml);
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );
    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = git(repoDir, "rev-parse", "main");
    await seedReadyToShipPrerequisites(headSha, defaultSha);

    const deps = makeFakeDeps(
      db,
      dataDir,
      makeMockVisualCapturer({
        markers: [{ name: "home", appPath: "/" }],
        mockPngByScreen: { home: createSolidPng(30, 30, [10, 20, 30, 255]) },
        appPngByScreen: { home: createSolidPng(30, 30, [200, 20, 30, 255]) },
      }),
    );
    await startUatSession(deps, projectRow.id);
    const state = await getVisualState(deps, projectRow.id);
    const res1 = state.results[0]!;

    db.update(shapingState)
      .set({ activeMilestoneBranch: null })
      .where(eq(shapingState.projectId, projectRow.id))
      .run();

    await expect(
      acceptVisualResult(deps, projectRow.id, res1.id, {
        runId: res1.runId,
        currentSha256: res1.currentSha256!,
      }),
    ).rejects.toMatchObject({ status: 409 });

    await expect(
      rejectVisualResult(deps, projectRow.id, res1.id, {
        runId: res1.runId,
        currentSha256: res1.currentSha256!,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("refuses deciding a visual result twice; acceptVisualResult does not resolve a finding that has a fix task", async () => {
    const mockHtml = [
      "<html><body>",
      '<div data-screen="home" data-app-path="/">H</div>',
      '<div data-screen="about" data-app-path="/about">A</div>',
      "</body></html>",
    ].join("");
    setupShapingAndApproveMock(mockHtml);
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );
    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = git(repoDir, "rev-parse", "main");
    await seedReadyToShipPrerequisites(headSha, defaultSha);

    const deps = makeFakeDeps(
      db,
      dataDir,
      makeMockVisualCapturer({
        markers: [
          { name: "home", appPath: "/" },
          { name: "about", appPath: "/about" },
        ],
        mockPngByScreen: {
          home: createSolidPng(30, 30, [10, 20, 30, 255]),
          about: createSolidPng(30, 30, [10, 20, 30, 255]),
        },
        appPngByScreen: {
          home: createSolidPng(30, 30, [200, 20, 30, 255]),
          about: createSolidPng(30, 30, [200, 20, 30, 255]),
        },
      }),
    );
    await startUatSession(deps, projectRow.id);
    const s1 = await getVisualState(deps, projectRow.id);
    const home1 = s1.results.find((r) => r.screenName === "home")!;
    const about1 = s1.results.find((r) => r.screenName === "about")!;

    // Reject home with a fix task, reject about without a fix task
    const rejectedHome = await rejectVisualResult(deps, projectRow.id, home1.id, {
      runId: home1.runId,
      currentSha256: home1.currentSha256!,
      note: "broken layout",
      checkCommand: "pnpm test",
    });
    expect(rejectedHome.task).toBeDefined();
    expect(rejectedHome.finding.fixTaskId).toBe(rejectedHome.task!.id);

    const rejectedAbout = await rejectVisualResult(deps, projectRow.id, about1.id, {
      runId: about1.runId,
      currentSha256: about1.currentSha256!,
      note: "check spacing",
    });
    expect(rejectedAbout.finding.fixTaskId).toBeNull();

    // Deciding the same result again (accept or reject) is refused with 409
    await expect(
      acceptVisualResult(deps, projectRow.id, home1.id, {
        runId: home1.runId,
        currentSha256: home1.currentSha256!,
      }),
    ).rejects.toMatchObject({ status: 409, message: "This difference was already decided." });

    await expect(
      rejectVisualResult(deps, projectRow.id, home1.id, {
        runId: home1.runId,
        currentSha256: home1.currentSha256!,
      }),
    ).rejects.toMatchObject({ status: 409, message: "This difference was already decided." });

    // Trigger a second run on the same head
    const run2 = await startVisualRun(deps, projectRow.id);
    await run2.promise;
    const s2 = await getVisualState(deps, projectRow.id);
    const home2 = s2.results.find((r) => r.screenName === "home")!;
    const about2 = s2.results.find((r) => r.screenName === "about")!;

    // Accepting home2 must NOT resolve visual:diff:home because it has a fixTaskId
    await acceptVisualResult(deps, projectRow.id, home2.id, {
      runId: home2.runId,
      currentSha256: home2.currentSha256!,
    });
    const homeFindingAfter = db
      .select()
      .from(gateFindings)
      .where(eq(gateFindings.id, rejectedHome.finding.id))
      .get();
    expect(homeFindingAfter?.state).toBe("open");

    // Accepting about2 DOES resolve visual:diff:about because it has no fixTaskId
    await acceptVisualResult(deps, projectRow.id, about2.id, {
      runId: about2.runId,
      currentSha256: about2.currentSha256!,
    });
    const aboutFindingAfter = db
      .select()
      .from(gateFindings)
      .where(eq(gateFindings.id, rejectedAbout.finding.id))
      .get();
    expect(aboutFindingAfter?.state).toBe("resolved");
  });

  it("getVisualState fails gate when latestRunOnHead.mockSha256 differs from approved_mocks.sha256", async () => {
    const mockHtml = '<html><body><div data-screen="home" data-app-path="/">H</div></body></html>';
    setupShapingAndApproveMock(mockHtml);
    await startMilestoneRelease(
      db,
      projectRow.id,
      repoDir,
      { version: "v1.0", milestoneCode: "M1", defaultBranch: "main" },
      projectRow,
    );
    const headSha = git(repoDir, "rev-parse", "daedalus/release-v1.0");
    const defaultSha = git(repoDir, "rev-parse", "main");
    await seedReadyToShipPrerequisites(headSha, defaultSha);

    const matchingPng = createSolidPng(30, 30, [10, 20, 30, 255]);
    const deps = makeFakeDeps(
      db,
      dataDir,
      makeMockVisualCapturer({
        markers: [{ name: "home", appPath: "/" }],
        mockPngByScreen: { home: matchingPng },
        appPngByScreen: { home: matchingPng },
      }),
    );
    await startUatSession(deps, projectRow.id);

    const beforeState = await getVisualState(deps, projectRow.id);
    expect(beforeState.gateLine.status).toBe("pass");

    // Simulate an accepted CR updating approved_mocks.sha256 after the run
    const updatedMockHtml =
      '<html><body><div data-screen="home" data-app-path="/">Updated</div></body></html>';
    db.update(approvedMocks)
      .set({ html: updatedMockHtml, sha256: sha256(updatedMockHtml) })
      .where(
        and(
          eq(approvedMocks.projectId, projectRow.id),
          eq(approvedMocks.releaseVersion, "v1.0"),
        ),
      )
      .run();

    const afterState = await getVisualState(deps, projectRow.id);
    expect(afterState.gateLine.status).toBe("fail");
    expect(afterState.gateLine.detail).toBe(
      "Visual diff has not run against the current approved mock",
    );

    const gate = await getReleaseGate(db, projectRow, { dataDir });
    expect(gate.status).toBe("blocked");
  });

  it("parsePngBuffer refuses a small hand-built PNG whose IHDR declares 100000 x 100000 without decoding it", () => {
    const validSmall = createSolidPng(1, 1, [0, 0, 0, 255]);
    const bomb = Buffer.from(validSmall);
    bomb.writeUInt32BE(100_000, 16);
    bomb.writeUInt32BE(100_000, 20);

    const readSpy = vi.spyOn(PNG.sync, "read");
    try {
      const started = Date.now();
      expect(() => parsePngBuffer(bomb, "Bomb PNG")).toThrowError(VisualError);
      try {
        parsePngBuffer(bomb, "Bomb PNG");
      } catch (err) {
        expect(err).toBeInstanceOf(VisualError);
        expect((err as VisualError).status).toBe(400);
        expect((err as VisualError).message).toBe("Bomb PNG has invalid dimensions.");
      }
      expect(Date.now() - started).toBeLessThan(1000);
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
    }
  });

  it("parsePngBuffer refuses an IHDR with width 0 and a buffer whose first chunk is not IHDR", () => {
    const validSmall = createSolidPng(1, 1, [0, 0, 0, 255]);

    const zeroWidth = Buffer.from(validSmall);
    zeroWidth.writeUInt32BE(0, 16);
    expect(() => parsePngBuffer(zeroWidth, "Zero PNG")).toThrowError(
      new VisualError("Zero PNG has invalid dimensions.", 400),
    );

    const wrongChunk = Buffer.from(validSmall);
    wrongChunk.write("tEXt", 12, "ascii");
    expect(() => parsePngBuffer(wrongChunk, "Non-IHDR PNG")).toThrowError(
      new VisualError("Non-IHDR PNG is not a valid PNG image.", 400),
    );
  });

  it("real Playwright capture: a 50000px tall marked mock screen is clipped to VISUAL_MAX_HEIGHT without timing out", async (ctx) => {
    let exe = "";
    try {
      exe = chromium.executablePath();
    } catch {
      // Chromium binary not installed
    }
    if (!exe || !existsSync(exe)) {
      console.warn(
        "Skipping real Chromium tall-screen visual capture test: Playwright Chromium binary is not installed.",
      );
      ctx.skip();
      return;
    }

    const tallHtml = [
      "<!DOCTYPE html><html><body style='margin:0'>",
      '<div data-screen="tall" data-app-path="/" style="width:1280px;height:50000px;background:linear-gradient(#112233,#445566)">Tall</div>',
      "</body></html>",
    ].join("");

    const res = await defaultVisualCapturer.captureMock(tallHtml, []);
    const cap = res.captures.get("tall");
    expect(cap).toBeDefined();
    expect(cap?.error).toBeUndefined();
    expect(cap?.png).toBeInstanceOf(Buffer);
    const decoded = parsePngBuffer(cap!.png!, "Tall capture");
    expect(decoded.height).toBe(VISUAL_MAX_HEIGHT);
  });

  it("computeElementClipRect caps width to VISUAL_VIEWPORT.width, shrinks width/height on negative origin, and returns null below 1px", () => {
    expect(
      computeElementClipRect({ x: 0, y: 0, width: 100_000, height: 50_000 }, { x: 0, y: 0 }),
    ).toEqual({
      x: 0,
      y: 0,
      width: VISUAL_VIEWPORT.width,
      height: VISUAL_MAX_HEIGHT,
    });

    // Negative box.x + scroll.x shrinks width by the negative offset before capping
    expect(
      computeElementClipRect({ x: -100, y: 20, width: 500, height: 100 }, { x: 0, y: 0 }),
    ).toEqual({
      x: 0,
      y: 20,
      width: 400,
      height: 100,
    });
    expect(
      computeElementClipRect({ x: -100, y: 20, width: 2000, height: 100 }, { x: 0, y: 0 }),
    ).toEqual({
      x: 0,
      y: 20,
      width: VISUAL_VIEWPORT.width,
      height: 100,
    });

    // Negative box.y + scroll.y shrinks height by the negative offset before capping
    expect(
      computeElementClipRect({ x: 10, y: -40, width: 300, height: 100 }, { x: 0, y: 0 }),
    ).toEqual({
      x: 10,
      y: 0,
      width: 300,
      height: 60,
    });

    // Clip width or height below 1 fails closed (returns null)
    expect(
      computeElementClipRect({ x: -200, y: 0, width: 150, height: 100 }, { x: 0, y: 0 }),
    ).toBeNull();
    expect(
      computeElementClipRect({ x: -100, y: 0, width: 100.5, height: 100 }, { x: 0, y: 0 }),
    ).toBeNull();
    expect(
      computeElementClipRect({ x: 0, y: -200, width: 100, height: 150 }, { x: 0, y: 0 }),
    ).toBeNull();
    expect(
      computeElementClipRect({ x: 0, y: 0, width: 0.5, height: 100 }, { x: 0, y: 0 }),
    ).toBeNull();
    expect(
      computeElementClipRect({ x: 0, y: 0, width: 100, height: 0.5 }, { x: 0, y: 0 }),
    ).toBeNull();
    expect(
      computeElementClipRect({ x: Number.NaN, y: 0, width: 100, height: 100 }, { x: 0, y: 0 }),
    ).toBeNull();
  });

  it("real Playwright capture: a 50000px wide marked mock screen is clipped to VISUAL_VIEWPORT.width without timing out", async (ctx) => {
    let exe = "";
    try {
      exe = chromium.executablePath();
    } catch {
      // Chromium binary not installed
    }
    if (!exe || !existsSync(exe)) {
      console.warn(
        "Skipping real Chromium wide-screen visual capture test: Playwright Chromium binary is not installed.",
      );
      ctx.skip();
      return;
    }

    const started = Date.now();
    const wideHtml = [
      "<!DOCTYPE html><html><body style='margin:0'>",
      '<div data-screen="wide" data-app-path="/" style="width:50000px;height:100px;background:linear-gradient(to right,#112233,#445566)">Wide</div>',
      "</body></html>",
    ].join("");

    const res = await defaultVisualCapturer.captureMock(wideHtml, []);
    expect(Date.now() - started).toBeLessThan(10_000);
    const cap = res.captures.get("wide");
    expect(cap).toBeDefined();
    expect(cap?.error).toBeUndefined();
    expect(cap?.png).toBeInstanceOf(Buffer);
    const decoded = parsePngBuffer(cap!.png!, "Wide capture");
    expect(decoded.width).toBeLessThanOrEqual(VISUAL_VIEWPORT.width);
    expect(decoded.width).toBe(VISUAL_VIEWPORT.width);
    expect(decoded.height).toBe(100);
  });

  it("real Playwright capture: negative-x marked mock screen shrinks clip width and completely off-left screen errors", async (ctx) => {
    let exe = "";
    try {
      exe = chromium.executablePath();
    } catch {
      // Chromium binary not installed
    }
    if (!exe || !existsSync(exe)) {
      console.warn(
        "Skipping real Chromium negative-x visual capture test: Playwright Chromium binary is not installed.",
      );
      ctx.skip();
      return;
    }

    const html = [
      "<!DOCTYPE html><html><body style='margin:0'>",
      '<div data-screen="partial" data-app-path="/" style="margin-left:-100px;width:300px;height:80px;background:#112233">Partial</div>',
      '<div data-screen="offscreen" data-app-path="/off" style="margin-left:-300px;width:200px;height:80px;background:#445566">Off</div>',
      "</body></html>",
    ].join("");

    const res = await defaultVisualCapturer.captureMock(html, []);

    const partial = res.captures.get("partial");
    expect(partial?.error).toBeUndefined();
    expect(partial?.png).toBeInstanceOf(Buffer);
    const decodedPartial = parsePngBuffer(partial!.png!, "Partial capture");
    expect(decodedPartial.width).toBe(200);
    expect(decodedPartial.height).toBe(80);

    const offscreen = res.captures.get("offscreen");
    expect(offscreen?.png).toBeNull();
    expect(offscreen?.error).toBe('Marked mock screen "offscreen" is not visible or has zero size.');
  });
});
