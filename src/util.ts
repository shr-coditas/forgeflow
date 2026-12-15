import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, lstat, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export const now = () => new Date().toISOString();
export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
export async function readJson<T>(path: string): Promise<T> { return JSON.parse(await readFile(path, 'utf8')) as T; }
export async function atomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  // Windows refuses to rename over a file another process (an editor, a log tailer, a dashboard) has open: retry briefly.
  for (let attempt = 0; ; attempt++) {
    try { await rename(temp, path); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 40 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) { await unlink(temp).catch(() => undefined); throw error; }
      await new Promise(r => setTimeout(r, 50 + attempt * 25));
    }
  }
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
const ManifestOrConfig = /(^|\/)(package\.json|[^/]*[.-]lock(?:\.[^/]+)?|[^/]*\.lockb|npm-shrinkwrap\.json|tsconfig[^/]*\.json|eslint[^/]*|\.eslintrc[^/]*|vite[^/]*config\.[^/]+|vitest[^/]*|jest[^/]*|AGENTS\.md)$/i;
// Manifests, locks and verification config of other ecosystems (Python, Go, Rust, JVM, .NET, Ruby, PHP, Elixir, Dart, C/C++, Swift, task runners).
const OtherManifestOrConfig = /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|setup\.(py|cfg)|Pipfile|tox\.ini|pytest\.ini|conftest\.py|\.flake8|\.?ruff\.toml|mypy\.ini|\.pylintrc|go\.(mod|sum|work)|Cargo\.toml|\.?rustfmt\.toml|clippy\.toml|\.golangci\.ya?ml|pom\.xml|(build|settings)\.gradle(\.kts)?|gradle\.properties|gradle-wrapper\.[^/]+|gradlew[^/]*|mvnw[^/]*|[^/]+\.(csproj|fsproj|vbproj|sln|sbt|cmake)|Directory\.(Build|Packages)\.(props|targets)|global\.json|nuget\.config|Gemfile|\.rubocop[^/]*\.yml|\.rspec|composer\.json|php(unit|cs)\.xml(\.dist)?|mix\.exs|\.formatter\.exs|pubspec\.yaml|analysis_options\.yaml|CMakeLists\.txt|(GNU)?makefile|justfile|Taskfile\.ya?ml|Package\.(swift|resolved))$/i;
// Test sources named by convention outside test directories (case-sensitive suffixes: FooTest.java, not Contest.java).
const TestFile = /(^|\/)(test_[^/]+\.py|[^/]+_test\.(py|go|rb|exs|dart)|[^/]+_spec\.rb|[^/]+Tests?\.(java|kt|cs|fs|php|scala|swift)|[^/]+Spec\.(scala|kt|groovy))$/;
const TestSource = /\.([cm]?[jt]sx?|py|go|rs|java|kt|groovy|cs|fs|rb|php|exs?|dart|scala|swift|c|cc|cpp|cxx|h|hh|hpp)$/i;
export function isProtected(path: string): boolean {
  const p = path.replaceAll('\\','/');
  return isSensitive(p) || /(^|\/)(__tests__|tests?|specs?|fixtures?|\.github|coverage)(\/|$)/i.test(p)
    || /(^|\/)([^/]+\.)?(test|spec)\.[^/]+$/i.test(p)
    || ManifestOrConfig.test(p) || OtherManifestOrConfig.test(p) || TestFile.test(p);
}
/** A test source file (*.test.*, *.spec.*, test_*.py, *_test.go, FooTest.java, ... or under test/tests/__tests__); never a manifest, lockfile, config (conftest.py), fixture or CI file. */
export function isTestPath(path: string): boolean {
  const p = path.replaceAll('\\','/');
  if (isSensitive(p) || ManifestOrConfig.test(p) || OtherManifestOrConfig.test(p) || /(^|\/)(fixtures?|\.github|coverage)(\/|$)/i.test(p) || !TestSource.test(p)) return false;
  return /(^|\/)(__tests__|tests?|specs?)\//i.test(p) || /(^|\/)[^/]+\.(test|spec)\.[^/]+$/i.test(p) || TestFile.test(p);
}
/**
 * Write target for the test author: a test file that did not exist at baseline (case-insensitive),
 * with every safePath guard except the test-path write protection (traversal, aliases, symlinks, sensitive).
 */
export async function safeNewTestPath(root: string, path: string, baseline: readonly string[]): Promise<string> {
  if (!isTestPath(path)) throw new Error(`Not a new test file path (*.test.*, *.spec.*, test_*.py, *_test.py, *_test.go, *_spec.rb, *_test.rb, *Test.java, *Tests.cs, *Test.php, *_test.exs, *_test.dart, *Spec.scala, or under test/, tests/, spec/, __tests__/; no configs or fixtures): ${path}`);
  const lower = path.toLowerCase();
  if (baseline.some(b => b.toLowerCase() === lower)) throw new Error(`Existing test files are read-only: ${path}`);
  return safePath(root, path);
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

/** Models often write a full command ("npm run build", "pnpm test") where a verification script name is expected. */
export function scriptName(value: string): string {
  return value.trim().replace(/^(?:npm|pnpm|yarn)\s+(?:run\s+)?/, '').trim();
}
