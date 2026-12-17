/**
 * guard.ts — Input guards shared by every tool that touches the filesystem.
 *
 * MeshMind runs with the privileges of whoever launched it, and its `path`
 * arguments are chosen by an LLM that may be reading untrusted text. These
 * guards are the difference between "reads the project" and "reads anything a
 * prompt injection asks for":
 *
 *   - MESHMIND_ALLOWED_ROOTS  opt-in allowlist of directories (path-delimiter
 *                             separated). When set, every file/dir argument
 *                             must resolve (symlinks included) inside one.
 *   - MESHMIND_MAX_INPUT_BYTES  cap on text/file payloads (default 5 MB) so a
 *                             single call can't exhaust memory or fill the
 *                             persistent store.
 *   - secret-file filter      credential-shaped filenames are refused.
 */

import { promises as fs } from "node:fs";
import path from "node:path";

export const MAX_INPUT_BYTES = Math.max(
  1024,
  Number(process.env.MESHMIND_MAX_INPUT_BYTES) || 5 * 1024 * 1024,
);

const SENSITIVE = [
  /(^|[\\/])\.(env|envrc)(\.|$)/i,
  /\.(pem|key|p12|pfx|cert|crt|der|p8|jks|keystore|kdbx)$/i,
  /(^|[\\/])(\.netrc|\.pgpass|\.htpasswd|\.npmrc|\.pypirc)$/i,
  /(^|[\\/])id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i,
  /(^|[\\/])\.(ssh|aws|gnupg|kube)[\\/]/i,
  /(^|[\\/])\.docker[\\/]config\.json$/i,
];

/** True for credential-shaped paths (.env, private keys, cloud/ssh config). */
export function isSensitive(p: string): boolean {
  return SENSITIVE.some((re) => re.test(p));
}

/** A guard rejection whose message is safe to show to the calling agent. */
export class GuardError extends Error {}

function allowedRoots(): string[] {
  return (process.env.MESHMIND_ALLOWED_ROOTS ?? "")
    .split(path.delimiter)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => path.resolve(r));
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve a user-supplied path to its real location and enforce the optional
 * MESHMIND_ALLOWED_ROOTS allowlist. Symlinks are resolved first, so a link
 * inside an allowed root cannot point the server outside of it.
 */
export async function resolvePath(input: string): Promise<string> {
  let real: string;
  try {
    real = await fs.realpath(path.resolve(input));
  } catch {
    throw new GuardError(`Path not found: ${input}`);
  }
  const roots = allowedRoots();
  if (roots.length) {
    const realRoots = await Promise.all(roots.map((r) => fs.realpath(r).catch(() => r)));
    if (!realRoots.some((r) => isInside(r, real))) {
      throw new GuardError(`Path is outside MESHMIND_ALLOWED_ROOTS: ${input}`);
    }
  }
  return real;
}

/** Resolve + verify a directory argument (scan/export tools). */
export async function resolveDir(input: string): Promise<string> {
  const real = await resolvePath(input);
  const stat = await fs.stat(real);
  if (!stat.isDirectory()) throw new GuardError(`Not a directory: ${input}`);
  return real;
}

/** Read a text file through every guard: allowlist, secret filter, size cap. */
export async function readTextFile(input: string): Promise<{ path: string; text: string }> {
  const real = await resolvePath(input);
  if (isSensitive(real) || isSensitive(input)) {
    throw new GuardError(`Refusing to read a credential-shaped file: ${input}`);
  }
  const stat = await fs.stat(real);
  if (!stat.isFile()) throw new GuardError(`Not a regular file: ${input}`);
  if (stat.size > MAX_INPUT_BYTES) {
    throw new GuardError(
      `File is ${stat.size} bytes; the limit is ${MAX_INPUT_BYTES} ` +
        `(raise MESHMIND_MAX_INPUT_BYTES to allow it).`,
    );
  }
  return { path: real, text: await fs.readFile(real, "utf8") };
}

/** Enforce the payload cap on inline `text` arguments. */
export function assertTextSize(text: string): void {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_INPUT_BYTES) {
    throw new GuardError(
      `Input is ${bytes} bytes; the limit is ${MAX_INPUT_BYTES} ` +
        `(raise MESHMIND_MAX_INPUT_BYTES to allow it).`,
    );
  }
}
