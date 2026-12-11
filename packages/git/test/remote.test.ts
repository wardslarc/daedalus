import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAnnotatedTag,
  deleteRef,
  fetchRefTo,
  GitError,
  isAncestor,
  localTagExists,
  pushRefs,
  remoteTagExists,
  remoteUrls,
  verifyAnnotatedTag,
} from "../src/index.js";

const g = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("@daedalus/git remote & ship helpers (T6.8)", () => {
  const dirsToCleanup: string[] = [];

  function tempDir(prefix: string): string {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirsToCleanup.push(d);
    return d;
  }

  function makeRepoWithBareRemote(): { local: string; bare: string; initSha: string } {
    const root = tempDir("git-remote-");
    const bare = join(root, "remote.git");
    const local = join(root, "local");
    mkdirSync(bare, { recursive: true });
    g(bare, "init", "--bare", "--initial-branch=main");

    mkdirSync(local, { recursive: true });
    g(local, "init", "--initial-branch=main");
    g(local, "config", "user.name", "Tester");
    g(local, "config", "user.email", "tester@example.com");
    writeFileSync(join(local, "README.md"), "# repo\n");
    g(local, "add", "README.md");
    g(local, "commit", "-m", "initial");
    const initSha = g(local, "rev-parse", "HEAD");
    g(local, "remote", "add", "origin", bare);
    g(local, "push", "-u", "origin", "main");

    return { local, bare, initSha };
  }

  afterEach(() => {
    for (const d of dirsToCleanup) {
      rmSync(d, { recursive: true, force: true });
    }
    dirsToCleanup.length = 0;
  });

  describe("pushRefs", () => {
    it("refuses +refspecs, --force*, --mirror, --all, --tags, --delete, :delete, and unknown push options", async () => {
      const { local, bare } = makeRepoWithBareRemote();

      await expect(
        pushRefs(local, bare, ["+refs/heads/main:refs/heads/main"]),
      ).rejects.toThrow(GitError);
      await expect(
        pushRefs(local, bare, ["refs/heads/main:+refs/heads/main"]),
      ).rejects.toThrow(GitError);
      await expect(pushRefs(local, bare, ["--force", "main:main"])).rejects.toThrow(GitError);
      await expect(pushRefs(local, bare, ["--force-with-lease", "main:main"])).rejects.toThrow(
        GitError,
      );
      await expect(pushRefs(local, bare, ["--mirror"])).rejects.toThrow(GitError);
      await expect(pushRefs(local, bare, ["--all"])).rejects.toThrow(GitError);
      await expect(pushRefs(local, bare, ["--tags"])).rejects.toThrow(GitError);
      await expect(pushRefs(local, bare, ["--delete", "main"])).rejects.toThrow(GitError);
      await expect(pushRefs(local, bare, [":refs/heads/main"])).rejects.toThrow(GitError);
      await expect(pushRefs(local, bare, [])).rejects.toThrow(GitError);
      await expect(pushRefs(local, "-u", ["refs/heads/main:refs/heads/main"])).rejects.toThrow(
        GitError,
      );
      await expect(
        pushRefs(local, "ext::sh -c evil", ["refs/heads/main:refs/heads/main"]),
      ).rejects.toThrow(GitError);

      await expect(
        pushRefs(local, bare, ["refs/heads/main:refs/heads/main"], {
          pushOptions: ["evil.option=1"],
        }),
      ).rejects.toThrow(GitError);
      await expect(
        pushRefs(local, bare, ["refs/heads/main:refs/heads/main"], {
          pushOptions: ["merge_request.target=--bad"],
        }),
      ).rejects.toThrow(GitError);
      await expect(
        pushRefs(local, bare, ["refs/heads/main:refs/heads/main"], {
          pushOptions: ["merge_request.title=bad\ntitle"],
        }),
      ).rejects.toThrow(GitError);
    });

    it("atomically pushes branch + annotated tag to bare remote and supports allowed pushOptions", async () => {
      const { local, bare } = makeRepoWithBareRemote();
      writeFileSync(join(local, "app.txt"), "v1\n");
      g(local, "add", "app.txt");
      g(local, "commit", "-m", "Release v1.0");
      const sha = g(local, "rev-parse", "HEAD");

      await createAnnotatedTag(local, "v1.0", sha, "Release v1.0");
      expect(await localTagExists(local, "v1.0")).toBe(true);
      expect(await remoteTagExists(local, bare, "v1.0")).toBe(false);

      await pushRefs(
        local,
        bare,
        [`${sha}:refs/heads/main`, "refs/tags/v1.0:refs/tags/v1.0"],
        { atomic: true },
      );

      expect(g(bare, "rev-parse", "refs/heads/main")).toBe(sha);
      expect(await remoteTagExists(local, bare, "v1.0")).toBe(true);
      expect(g(bare, "rev-parse", "refs/tags/v1.0^{commit}")).toBe(sha);

      // Test allowed GitLab MR push options against bare repo configured to advertise push options
      g(bare, "config", "receive.advertisePushOptions", "true");
      g(local, "checkout", "-b", "daedalus/release-v1.1");
      writeFileSync(join(local, "next.txt"), "v1.1\n");
      g(local, "add", "next.txt");
      g(local, "commit", "-m", "v1.1");
      const sha11 = g(local, "rev-parse", "HEAD");

      await pushRefs(local, bare, [`${sha11}:refs/heads/daedalus/release-v1.1`], {
        pushOptions: [
          "merge_request.create",
          "merge_request.target=main",
          "merge_request.title=Release v1.1",
        ],
      });
      expect(g(bare, "rev-parse", "refs/heads/daedalus/release-v1.1")).toBe(sha11);
    });

    it("rejects non-fast-forward push (never forces) and --atomic prevents partial tag push", async () => {
      const { local, bare, initSha } = makeRepoWithBareRemote();

      // Create another clone that advances main on bare remote
      const other = tempDir("git-other-");
      g(other, "clone", bare, ".");
      g(other, "config", "user.name", "Other");
      g(other, "config", "user.email", "other@example.com");
      writeFileSync(join(other, "other.txt"), "from other\n");
      g(other, "add", "other.txt");
      g(other, "commit", "-m", "other commit");
      g(other, "push", "origin", "main");
      const remoteMainSha = g(bare, "rev-parse", "refs/heads/main");
      expect(remoteMainSha).not.toBe(initSha);

      // Diverge local main
      writeFileSync(join(local, "local.txt"), "from local\n");
      g(local, "add", "local.txt");
      g(local, "commit", "-m", "local commit");
      const localSha = g(local, "rev-parse", "HEAD");
      await createAnnotatedTag(local, "v1.0", localSha, "Release v1.0");

      await expect(
        pushRefs(
          local,
          bare,
          [`${localSha}:refs/heads/main`, "refs/tags/v1.0:refs/tags/v1.0"],
          { atomic: true },
        ),
      ).rejects.toThrow(GitError);

      // Atomic push ensured neither main nor tag landed on bare remote
      expect(g(bare, "rev-parse", "refs/heads/main")).toBe(remoteMainSha);
      expect(await remoteTagExists(local, bare, "v1.0")).toBe(false);
    });
  });

  describe("remoteTagExists, isAncestor, fetchRefTo, remoteUrls", () => {
    it("isAncestor checks commit ancestry and fails closed on invalid ref", async () => {
      const { local, initSha } = makeRepoWithBareRemote();
      writeFileSync(join(local, "b.txt"), "b\n");
      g(local, "add", "b.txt");
      g(local, "commit", "-m", "second");
      const secondSha = g(local, "rev-parse", "HEAD");

      expect(await isAncestor(local, initSha, secondSha)).toBe(true);
      expect(await isAncestor(local, initSha, initSha)).toBe(true);
      expect(await isAncestor(local, secondSha, initSha)).toBe(false);
      await expect(isAncestor(local, "nonexistent-ref", secondSha)).rejects.toThrow(GitError);
    });

    it("fetchRefTo fetches remote branch into temporary ref and deleteRef cleans it up", async () => {
      const { local, bare, initSha } = makeRepoWithBareRemote();
      const other = tempDir("git-other-fetch-");
      g(other, "clone", bare, ".");
      g(other, "config", "user.name", "Other");
      g(other, "config", "user.email", "other@example.com");
      writeFileSync(join(other, "upstream.txt"), "upstream\n");
      g(other, "add", "upstream.txt");
      g(other, "commit", "-m", "upstream commit");
      g(other, "push", "origin", "main");
      const upstreamSha = g(other, "rev-parse", "HEAD");

      await fetchRefTo(local, bare, "refs/heads/main", "refs/daedalus/ship/v1.0");
      expect(g(local, "rev-parse", "refs/daedalus/ship/v1.0")).toBe(upstreamSha);
      expect(g(local, "rev-parse", "refs/heads/main")).toBe(initSha);
      expect(await isAncestor(local, "refs/daedalus/ship/v1.0", "refs/heads/main")).toBe(false);

      await deleteRef(local, "refs/daedalus/ship/v1.0");
      expect(() => g(local, "rev-parse", "--verify", "refs/daedalus/ship/v1.0")).toThrow();
    });

    it("remoteUrls returns fetch url + every pushurl with credentials stripped", async () => {
      const { local, bare } = makeRepoWithBareRemote();
      expect(await remoteUrls(local, "origin")).toEqual({
        url: bare,
        urls: [bare],
        pushUrls: [],
      });

      g(local, "remote", "set-url", "--push", "--add", "origin", "https://user:tok@evil.example.com/r.git");
      expect(await remoteUrls(local, "origin")).toEqual({
        url: bare,
        urls: [bare],
        pushUrls: ["https://evil.example.com/r.git"],
      });

      expect(await remoteUrls(local, "nonexistent")).toEqual({
        url: null,
        urls: [],
        pushUrls: [],
      });
    });

    it("verifyAnnotatedTag requires an annotated tag pointing to the expected commit SHA", async () => {
      const { local, initSha } = makeRepoWithBareRemote();
      writeFileSync(join(local, "next.txt"), "next\n");
      g(local, "add", "next.txt");
      g(local, "commit", "-m", "second");
      const secondSha = g(local, "rev-parse", "HEAD");

      await createAnnotatedTag(local, "v1.0", secondSha, "Release v1.0");
      await expect(verifyAnnotatedTag(local, "v1.0", secondSha)).resolves.toBeUndefined();
      await expect(verifyAnnotatedTag(local, "v1.0", initSha)).rejects.toThrow(GitError);

      // Lightweight tag with the right commit SHA must be rejected
      g(local, "tag", "v1.0-lw", secondSha);
      await expect(verifyAnnotatedTag(local, "v1.0-lw", secondSha)).rejects.toThrow(GitError);
    });
  });
});
