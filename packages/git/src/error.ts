/** Strips username and password/token from http/https URLs. */
export function stripUserInfo(text: string): string {
  if (!text) return "";
  return text.replace(/(https?:\/\/)[^/@\s]+@/g, "$1");
}

export class GitError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly stdout: string;

  constructor(
    message: string,
    options?: { exitCode?: number | null; stderr?: string; stdout?: string },
  ) {
    const cleanMessage = stripUserInfo(message);
    super(cleanMessage);
    this.name = "GitError";
    this.exitCode = options?.exitCode ?? null;
    const rawStderr = options?.stderr ?? "";
    const rawStdout = options?.stdout ?? "";
    this.stderr = stripUserInfo(rawStderr.trim().slice(0, 2048));
    this.stdout = stripUserInfo(rawStdout.trim().slice(0, 2048));
  }
}
