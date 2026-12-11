import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import { GitError, stripUserInfo } from "./error.js";
import { execGit } from "./exec.js";
import { validateBranchName, validateRef } from "./validate.js";

export const PUSH_TIMEOUT_MS = 120_000;

const REMOTE_NAME_REGEX = /^[A-Za-z0-9._-]+$/;
const SHA_40_REGEX = /^[0-9a-f]{40}$/;
const GIT_SSH_REGEX = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^:\s]+$/;

function hasControlCharacters(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if ((code >= 0 && code <= 31) || code === 127) {
      return true;
    }
  }
  return false;
}

export function validateRemoteUrl(url: string): void {
  if (typeof url !== "string" || !url) {
    throw new GitError("Invalid remote URL: URL cannot be empty");
  }
  if (url.startsWith("-")) {
    throw new GitError("Invalid remote URL: cannot start with '-'");
  }
  if (/\s/.test(url) || hasControlCharacters(url)) {
    throw new GitError("Invalid remote URL: cannot contain whitespace or control characters");
  }
  const lower = url.toLowerCase();
  if (lower.startsWith("file:") || lower.startsWith("ext:") || lower.startsWith("fd::")) {
    throw new GitError("Invalid remote URL: disallowed protocol");
  }
  if (lower.startsWith("http://")) {
    throw new GitError("Invalid remote URL: plain http:// is not allowed");
  }
  if (lower.startsWith("https://") || lower.startsWith("ssh://")) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new GitError("Invalid remote URL: malformed URL");
    }
    if (!parsed.hostname) {
      throw new GitError("Invalid remote URL: missing hostname");
    }
    return;
  }
  if (GIT_SSH_REGEX.test(url)) {
    return;
  }
  if (isAbsolute(url)) {
    return;
  }
  throw new GitError("Invalid remote URL: must be https://, ssh://, git@host:path, or an absolute local path");
}

function validateRemoteName(name: string): void {
  if (typeof name !== "string" || !name || name.startsWith("-") || name.startsWith(".") || !REMOTE_NAME_REGEX.test(name)) {
    throw new GitError(`Invalid remote name '${stripUserInfo(String(name ?? ""))}'`);
  }
}

export async function validateTagName(tag: string, dir?: string): Promise<void> {
  if (typeof tag !== "string" || !tag) {
    throw new GitError("Invalid tag name: tag cannot be empty");
  }
  if (tag.startsWith("-")) {
    throw new GitError(`Invalid tag name '${stripUserInfo(tag)}': cannot start with '-'`);
  }
  if (tag.startsWith("refs/")) {
    throw new GitError(`Invalid tag name '${stripUserInfo(tag)}': omit 'refs/' prefix`);
  }
  if (tag === "HEAD") {
    throw new GitError("Invalid tag name: 'HEAD' is not allowed");
  }
  if (/\s/.test(tag) || hasControlCharacters(tag) || tag.includes("..")) {
    throw new GitError(`Invalid tag name '${stripUserInfo(tag)}'`);
  }
  const cwd = dir && existsSync(dir) ? dir : tmpdir();
  try {
    await execGit(["check-ref-format", `refs/tags/${tag}`], { cwd });
  } catch (err) {
    const rawStderr = err instanceof GitError ? err.stderr : "";
    throw new GitError(`Invalid tag name '${stripUserInfo(tag)}'`, {
      exitCode: err instanceof GitError ? err.exitCode : 128,
      stderr: rawStderr,
    });
  }
}

/** Deletes a temporary Daedalus ref (strictly under `refs/daedalus/`). */
export async function deleteRef(dir: string, ref: string): Promise<void> {
  if (typeof ref !== "string" || !ref.startsWith("refs/daedalus/")) {
    throw new GitError("deleteRef only deletes refs under refs/daedalus/");
  }
  await validateRef(ref, dir);
  await execGit(["update-ref", "-d", ref], { cwd: dir });
}

/** Fetches `remoteRef` from `url` into `localRef` (must be under `refs/`). Never uses `+`. */
export async function fetchRefTo(
  dir: string,
  url: string,
  remoteRef: string,
  localRef: string,
): Promise<void> {
  validateRemoteUrl(url);
  if (typeof remoteRef !== "string" || !remoteRef || remoteRef.startsWith("+") || remoteRef.startsWith("-") || remoteRef.includes(":")) {
    throw new GitError(`Invalid remote ref '${stripUserInfo(String(remoteRef ?? ""))}'`);
  }
  if (typeof localRef !== "string" || !localRef || localRef.startsWith("+") || localRef.startsWith("-") || localRef.includes(":")) {
    throw new GitError(`Invalid local ref '${stripUserInfo(String(localRef ?? ""))}'`);
  }
  if (!localRef.startsWith("refs/")) {
    throw new GitError("localRef must start with 'refs/'");
  }
  await validateRef(remoteRef, dir);
  await validateRef(localRef, dir);

  if (localRef.startsWith("refs/daedalus/")) {
    await deleteRef(dir, localRef).catch(() => undefined);
  }

  await execGit(["fetch", "--no-tags", url, `${remoteRef}:${localRef}`], {
    cwd: dir,
    timeoutMs: PUSH_TIMEOUT_MS,
  });
}

/** Returns true if commit `a` is an ancestor of commit `b`. Fails closed on unknown refs. */
export async function isAncestor(dir: string, a: string, b: string): Promise<boolean> {
  await validateRef(a, dir);
  await validateRef(b, dir);
  try {
    await execGit(["merge-base", "--is-ancestor", a, b], { cwd: dir });
    return true;
  } catch (err) {
    if (err instanceof GitError && err.exitCode === 1 && err.stderr === "") {
      return false;
    }
    throw err;
  }
}

/** Returns true if `refs/tags/<tag>` exists locally. */
export async function localTagExists(dir: string, tag: string): Promise<boolean> {
  await validateTagName(tag, dir);
  try {
    await execGit(["show-ref", "--verify", "--quiet", `refs/tags/${tag}`], { cwd: dir });
    return true;
  } catch (err) {
    if (err instanceof GitError && err.exitCode === 1 && err.stderr === "") {
      return false;
    }
    throw err;
  }
}

/** Returns true if `refs/tags/<tag>` exists on `url` (via `git ls-remote --tags`). */
export async function remoteTagExists(dir: string, url: string, tag: string): Promise<boolean> {
  validateRemoteUrl(url);
  await validateTagName(tag, dir);
  const { stdout } = await execGit(
    ["ls-remote", "--tags", url, `refs/tags/${tag}`],
    { cwd: dir, timeoutMs: PUSH_TIMEOUT_MS },
  );
  const targetRef = `refs/tags/${tag}`;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tabIdx = trimmed.indexOf("\t");
    if (tabIdx !== -1 && trimmed.slice(tabIdx + 1) === targetRef) {
      return true;
    }
  }
  return false;
}

/** Creates an annotated tag `tag` at 40-hex commit `sha` with `message` (never signs or forces). */
export async function createAnnotatedTag(
  dir: string,
  tag: string,
  sha: string,
  message: string,
): Promise<void> {
  await validateTagName(tag, dir);
  if (typeof sha !== "string" || !SHA_40_REGEX.test(sha)) {
    throw new GitError(`Invalid commit SHA '${stripUserInfo(String(sha ?? ""))}'`);
  }
  if (typeof message !== "string" || message.trim().length === 0) {
    throw new GitError("Tag message cannot be empty");
  }
  if (hasControlCharacters(message.replace(/[\r\n\t]/g, ""))) {
    throw new GitError("Tag message cannot contain control characters");
  }
  try {
    await execGit(["rev-parse", "--verify", "--end-of-options", `${sha}^{commit}`], { cwd: dir });
  } catch {
    throw new GitError(`'${sha}' does not name a commit`);
  }
  await execGit(["tag", "-a", "-m", message, tag, sha], { cwd: dir });
}

/**
 * Verifies that `refs/tags/<tag>` exists locally as an annotated tag object
 * (`cat-file -t` is `"tag"`) whose peeled commit (`^{commit}`) equals `expectedSha`.
 */
export async function verifyAnnotatedTag(
  dir: string,
  tag: string,
  expectedSha: string,
): Promise<void> {
  await validateTagName(tag, dir);
  if (typeof expectedSha !== "string" || !SHA_40_REGEX.test(expectedSha)) {
    throw new GitError(`Invalid commit SHA '${stripUserInfo(String(expectedSha ?? ""))}'`);
  }
  const tagRef = `refs/tags/${tag}`;
  const { stdout: typeOut } = await execGit(["cat-file", "-t", tagRef], { cwd: dir });
  const objectType = typeOut.trim();
  if (objectType !== "tag") {
    throw new GitError(
      `Tag '${stripUserInfo(tag)}' is not an annotated tag (found '${objectType}')`,
    );
  }
  const { stdout: shaOut } = await execGit(
    ["rev-parse", "--verify", "--end-of-options", `${tagRef}^{commit}`],
    { cwd: dir },
  );
  const resolvedSha = shaOut.trim();
  if (resolvedSha !== expectedSha) {
    throw new GitError(
      `Tag '${stripUserInfo(tag)}' points to ${resolvedSha.slice(0, 8)} instead of ${expectedSha.slice(0, 8)}`,
    );
  }
}

export type PushRefsOptions = {
  atomic?: boolean;
  pushOptions?: string[];
  timeoutMs?: number;
};

export type PushRefsResult = {
  stdout: string;
  stderr: string;
};

async function validatePushOptions(
  dir: string,
  pushOptions: string[] | undefined,
): Promise<string[]> {
  if (!pushOptions || pushOptions.length === 0) return [];
  const validated: string[] = [];
  for (const opt of pushOptions) {
    if (typeof opt !== "string" || !opt || hasControlCharacters(opt) || /[\r\n]/.test(opt)) {
      throw new GitError("Invalid push option");
    }
    if (opt === "merge_request.create") {
      validated.push(opt);
    } else if (opt.startsWith("merge_request.target=")) {
      const target = opt.slice("merge_request.target=".length);
      if (!target || target.startsWith("-") || /\s/.test(target)) {
        throw new GitError(`Disallowed push option: '${opt}'`);
      }
      await validateBranchName(target, dir);
      validated.push(opt);
    } else if (opt.startsWith("merge_request.title=")) {
      const title = opt.slice("merge_request.title=".length);
      if (!title || title.trim().length === 0 || title.length > 256) {
        throw new GitError("Invalid merge_request.title push option");
      }
      validated.push(opt);
    } else {
      throw new GitError(`Disallowed push option: '${opt}'`);
    }
  }
  return validated;
}

/**
 * Push explicit refspecs to explicit URL `url`.
 * Refuses `+` refspecs, delete (`:dst`) refspecs, flag-like arguments (`--force*`, `--mirror`,
 * `--all`, `--tags`, `--delete`, `-*`), and push options outside the fixed MR allowlist.
 */
export async function pushRefs(
  dir: string,
  url: string,
  refspecs: string[],
  options?: PushRefsOptions,
): Promise<PushRefsResult> {
  validateRemoteUrl(url);
  if (!Array.isArray(refspecs) || refspecs.length === 0) {
    throw new GitError("At least one refspec is required");
  }

  for (const r of refspecs) {
    if (typeof r !== "string" || !r) {
      throw new GitError("Refspec cannot be empty");
    }
    if (r.startsWith("+")) {
      throw new GitError("Force refspecs starting with '+' are not allowed");
    }
    if (r.startsWith("-")) {
      throw new GitError(`Flag-like refspec '${stripUserInfo(r)}' is not allowed`);
    }
    if (/\s/.test(r) || hasControlCharacters(r)) {
      throw new GitError("Refspec cannot contain whitespace or control characters");
    }
    if (r.startsWith(":")) {
      throw new GitError("Delete refspecs starting with ':' are not allowed");
    }
    const parts = r.split(":");
    if (parts.length > 2) {
      throw new GitError(`Invalid refspec '${stripUserInfo(r)}'`);
    }
    if (parts.length === 2) {
      const src = parts[0] ?? "";
      const dst = parts[1] ?? "";
      if (!src || !dst) {
        throw new GitError(`Invalid refspec '${stripUserInfo(r)}'`);
      }
      if (src.startsWith("+") || src.startsWith("-") || dst.startsWith("+") || dst.startsWith("-")) {
        throw new GitError(`Invalid refspec '${stripUserInfo(r)}'`);
      }
      await validateRef(src, dir);
      await validateRef(dst, dir);
    } else {
      await validateRef(r, dir);
    }
  }

  const validatedPushOptions = await validatePushOptions(dir, options?.pushOptions);

  const args: string[] = ["push", "--porcelain"];
  if (options?.atomic) {
    args.push("--atomic");
  }
  for (const opt of validatedPushOptions) {
    args.push(`--push-option=${opt}`);
  }
  args.push(url, ...refspecs);

  return execGit(args, {
    cwd: dir,
    timeoutMs: options?.timeoutMs ?? PUSH_TIMEOUT_MS,
  });
}

export type RemoteUrlsResult = {
  url: string | null;
  urls: string[];
  pushUrls: string[];
};

/** Returns the configured fetch URL(s) and every configured `pushurl` for `name` (userinfo stripped). */
export async function remoteUrls(dir: string, name = "origin"): Promise<RemoteUrlsResult> {
  validateRemoteName(name);

  let urls: string[];
  try {
    const { stdout } = await execGit(["remote", "get-url", "--all", name], { cwd: dir });
    urls = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map(stripUserInfo);
  } catch (err) {
    if (
      err instanceof GitError &&
      (err.exitCode === 2 || err.exitCode === 128 || err.stderr.toLowerCase().includes("no such remote"))
    ) {
      urls = [];
    } else {
      throw err;
    }
  }

  let pushUrls: string[];
  try {
    const { stdout } = await execGit(["config", "--get-all", `remote.${name}.pushurl`], { cwd: dir });
    pushUrls = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map(stripUserInfo);
  } catch (err) {
    if (err instanceof GitError && err.exitCode === 1 && err.stderr === "") {
      pushUrls = [];
    } else {
      throw err;
    }
  }

  return {
    url: urls[0] ?? null,
    urls,
    pushUrls,
  };
}
