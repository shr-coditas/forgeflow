import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export const now = () => new Date().toISOString();
export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
export async function readJson<T>(path: string): Promise<T> { return JSON.parse(await readFile(path, 'utf8')) as T; }
export async function atomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(temp, path);
}
export function redact(text: string, secrets: string[] = []): string {
  let result = text;
  for (const secret of secrets.filter(s => s.length > 3).sort((a,b) => b.length-a.length)) result = result.split(secret).join('[REDACTED]');
  return result.replace(/(bearer\s+)[\w.\-+/=]+/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|token|password|secret)["']?\s*[=:]\s*["']?)[^\s"',;}]+/gi, '$1[REDACTED]')
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/gi, 'https://[REDACTED]@');
}
export function inside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}
export function isSensitive(path: string): boolean {
  return /(^|\/)(\.git|\.env(?:\..*)?|\.npmrc|\.yarnrc(?:\.yml)?|\.aws|\.ssh|\.factory|node_modules)(\/|$)/i.test(path.replaceAll('\\','/')) || /\.(pem|key|p12|pfx)$/i.test(path);
}
export function isProtected(path: string): boolean {
  const p = path.replaceAll('\\','/');
  return isSensitive(p) || /(^|\/)(__tests__|tests?|specs?|fixtures?|\.github|coverage)(\/|$)/i.test(p)
    || /(^|\/)([^/]+\.)?(test|spec)\.[^/]+$/i.test(p)
    || /(^|\/)(package\.json|[^/]*lock[^/]*|tsconfig[^/]*\.json|eslint[^/]*|\.eslintrc[^/]*|vite[^/]*config\.[^/]+|vitest[^/]*|jest[^/]*|AGENTS\.md)$/i.test(p);
}
export async function safePath(root: string, path: string, write = false): Promise<string> {
  if (!path || path.includes('\0') || path.includes(':') || path.includes('\\') || isAbsolute(path) || path.split('/').some(p=>p==='..'||p==='.'||p==='')) throw new Error('Unsafe relative path');
  if (path.split('/').some(p=>/[. ]$/.test(p)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw new Error('Unsafe Windows path alias');
  if (isSensitive(path) || (write && isProtected(path))) throw new Error(`Protected path: ${path}`);
  const target = resolve(root, path);
  if (!inside(root,target)) throw new Error('Path escapes workspace');
  const realRoot = await realpath(root);
  let current = root;
  for (const part of path.split('/')) {
    current = resolve(current,part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error('Symbolic links are not permitted');
      const real = await realpath(current);
      if (!inside(realRoot,real)) throw new Error('Resolved path escapes workspace');
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  return target;
}

/** Models often write a full command ("npm run build", "pnpm test") where a package script name is expected. */
export function scriptName(value: string): string {
  return value.trim().replace(/^(?:npm|pnpm|yarn)\s+(?:run\s+)?/, '').trim();
}
