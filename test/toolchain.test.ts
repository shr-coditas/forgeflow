import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ConfigSchema } from '../src/config.js';
import { QualityGates } from '../src/gates.js';
import { Executor } from '../src/process.js';
import { analyzeRepository, git, installDependencies } from '../src/repository.js';
import { Store } from '../src/store.js';
import { COMMANDS_QUESTION, Commands, EXCLUDE_FILE, commandsQuestion, detectToolchain, parseCommandsAnswer, splitCommand, withToolchain } from '../src/toolchain.js';
import type { Toolchain } from '../src/toolchain.js';
import type { Job, RepoAnalysis } from '../src/types.js';
import { inside } from '../src/util.js';

const WIN = process.platform === 'win32';

// ---- Tool availability stub: PATH points at a directory of fake executables (exit 0, except the listed sub-commands). ----
// Installed: go, cargo (no clippy), mvn, dotnet (no format), bundle, php, composer, cmake, make, just, task, dart.
// Not installed: python/py/python3, mix, swift, sbt, gradle, flutter.
const FAKE_BIN = mkdtempSync(join(tmpdir(), 'forgeflow-fakebin-'));
const FAKE: Record<string, string[]> = { go: [], cargo: ['clippy'], mvn: [], dotnet: ['format'], bundle: [], php: [], composer: [], cmake: [], make: [], just: [], task: [], dart: [] };
for (const [tool, failing] of Object.entries(FAKE)) {
  if (WIN) writeFileSync(join(FAKE_BIN, `${tool}.cmd`), ['@echo off', ...failing.map(f => `if "%1"=="${f}" exit /b 1`), 'exit /b 0', ''].join('\r\n'));
  else writeFileSync(join(FAKE_BIN, tool), ['#!/bin/sh', ...failing.map(f => `[ "$1" = "${f}" ] && exit 1`), 'exit 0', ''].join('\n'), { mode: 0o755 });
}
async function stubbed<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = FAKE_BIN;
  try { return await fn(); } finally { process.env.PATH = saved; }
}
const PYTHON = WIN ? 'python' : 'python3';
const hasPython = spawnSync(PYTHON, ['--version'], { encoding: 'utf8' }).status === 0;

/** Repository fixture at <tmp>/<job>/repo (jobDir = parent, as for real worktrees). */
async function fixture(files: Record<string, string>) {
  const jobDir = await mkdtemp(join(tmpdir(), 'forgeflow-tc-')), root = join(jobDir, 'repo');
  await mkdir(root, { recursive: true });
  for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); }
  return { jobDir, root, files: Object.keys(files), cleanup: () => rm(jobDir, { recursive: true, force: true }) };
}
async function detect(files: Record<string, string>, stub = true): Promise<{ tc: Toolchain | undefined; jobDir: string; root: string }> {
  const f = await fixture(files);
  try { const tc = await (stub ? stubbed(() => detectToolchain(f.files, f.root)) : detectToolchain(f.files, f.root)); return { tc, jobDir: f.jobDir, root: f.root }; }
  finally { await f.cleanup(); }
}
const base = (files: string[], manifest = '{}', scripts: Record<string, string> = {}): RepoAnalysis => ({
  head: 'h', cacheKey: 'k', files, scripts, packageManager: 'npm', stack: manifest === '{}' ? ['language:unknown'] : [], context: {}, protectedHashes: {}, manifest,
  warnings: manifest === '{}' ? ['No package.json: this is a unknown repository, not a Node.js project', 'Mandatory build script is absent; job will require clarification', 'Mandatory test script is absent; job will require clarification'] : [],
});
const MAKEFILE = 'CC := gcc\nbuild:\n\t$(CC) -o app main.c\ntest: build\n\t./app --self-test\nlint:\n\tcppcheck .\n.PHONY: build test lint\n';

test('Go: go build/test/vet with go mod download', async () => {
  const { tc } = await detect({ 'go.mod': 'module example.com/x\n', 'main.go': 'package main\n', 'pkg/a_test.go': 'package pkg\n' });
  assert.equal(tc?.language, 'Go');
  assert.equal(tc?.problem, undefined);
  assert.deepEqual(tc?.commands, { build: ['go', 'build', './...'], test: ['go', 'test', './...'], lint: ['go', 'vet', './...'] });
  assert.deepEqual(tc?.install, [['go', 'mod', 'download']]);
});

test('Rust: cargo build/test; lint falls back to cargo check without clippy; target/ ignored', async () => {
  const { tc } = await detect({ 'Cargo.toml': '[package]\nname="x"\n', 'src/main.rs': 'fn main(){}\n' });
  assert.equal(tc?.language, 'Rust');
  assert.deepEqual(tc?.commands, { build: ['cargo', 'build'], test: ['cargo', 'test'], lint: ['cargo', 'check'] });
  assert.ok(tc?.ignore?.includes('/target/'));
  assert.ok(tc?.notes?.some(n => /clippy/.test(n)));
});

test('Maven: the repository wrapper is preferred over mvn; JUnit 5 detected from pom.xml', async () => {
  const pom = '<project><dependencies><dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId></dependency></dependencies></project>';
  const wrapped = await detect({ 'pom.xml': pom, 'mvnw': '#!/bin/sh\n', 'mvnw.cmd': '@echo off\n', 'src/main/java/App.java': 'class App{}' });
  const wrapper = WIN ? 'mvnw.cmd' : './mvnw';
  assert.equal(wrapped.tc?.language, 'Java');
  assert.equal(wrapped.tc?.testFramework, 'JUnit 5 (Maven Surefire)');
  assert.deepEqual(wrapped.tc?.commands, { build: [wrapper, '-q', '-B', '-DskipTests', 'package'], test: [wrapper, '-q', '-B', 'test'], lint: [wrapper, '-q', '-B', '-DskipTests', 'verify'] });
  const plain = await detect({ 'pom.xml': '<project><artifactId>junit</artifactId></project>' });
  assert.equal(plain.tc?.commands.test?.[0], 'mvn');
  assert.equal(plain.tc?.testFramework, 'JUnit 4 (Maven Surefire)');
});

test('Gradle: wrapper preferred and Kotlin detected; without wrapper or gradle the tool is reported missing', async () => {
  const wrapper = WIN ? 'gradlew.bat' : './gradlew';
  const { tc } = await detect({ 'build.gradle.kts': 'dependencies { testImplementation("org.junit.jupiter:junit-jupiter") }', 'gradlew': '', 'gradlew.bat': '', 'src/main/kotlin/App.kt': 'fun main(){}' });
  assert.equal(tc?.language, 'Kotlin');
  assert.equal(tc?.manager, 'gradle');
  assert.deepEqual(tc?.commands, { build: [wrapper, '--no-daemon', '-q', 'build', '-x', 'test'], test: [wrapper, '--no-daemon', '-q', 'test'], lint: [wrapper, '--no-daemon', '-q', 'check', '-x', 'test'] });
  assert.equal(tc?.testFramework, 'JUnit 5 (Gradle)');
  const missing = await detect({ 'settings.gradle': '', 'build.gradle': '', 'src/App.java': '' });
  assert.equal(missing.tc?.language, 'Java');
  assert.match(missing.tc?.problem ?? '', /`gradle` is not available/);
  assert.deepEqual(missing.tc?.commands, { build: undefined, test: undefined, lint: undefined });
});

test('.NET: single project builds without a target; several root files target the .sln; xUnit detected; no format -> lint reuses build', async () => {
  const single = await detect({ 'App.csproj': '<Project><PackageReference Include="xunit" /></Project>', 'Program.cs': '' });
  assert.equal(single.tc?.language, 'C#');
  assert.equal(single.tc?.testFramework, 'xUnit');
  assert.deepEqual(single.tc?.commands, { build: ['dotnet', 'build'], test: ['dotnet', 'test'], lint: ['dotnet', 'build'] });
  const multi = await detect({ 'App.sln': '', 'App.csproj': '<Project/>', 'tests/App.Tests/App.Tests.csproj': '<Project><PackageReference Include="NUnit" /></Project>' });
  assert.deepEqual(multi.tc?.commands.test, ['dotnet', 'test', 'App.sln']);
  assert.equal(multi.tc?.testFramework, 'NUnit');
  const fsharp = await detect({ 'Lib.fsproj': '<Project/>' });
  assert.equal(fsharp.tc?.language, 'F#');
});

test('Ruby: RSpec when spec/ exists, rubocop when in the Gemfile; otherwise rake test and a syntax check', async () => {
  const rspec = await detect({ 'Gemfile': "gem 'rspec'\ngem 'rubocop'\n", 'lib/a.rb': '', 'spec/a_spec.rb': '' });
  assert.equal(rspec.tc?.language, 'Ruby');
  assert.deepEqual(rspec.tc?.commands.test, ['bundle', 'exec', 'rspec']);
  assert.deepEqual(rspec.tc?.commands.lint, ['bundle', 'exec', 'rubocop']);
  assert.deepEqual(rspec.tc?.install, [['bundle', 'install']]);
  const mini = await detect({ 'Gemfile': "gem 'minitest'\n", 'lib/a.rb': '', 'test/a_test.rb': '' });
  assert.deepEqual(mini.tc?.commands.test, ['bundle', 'exec', 'rake', 'test']);
  assert.equal(mini.tc?.commands.lint?.[0], 'ruby');
  assert.deepEqual(mini.tc?.commands.lint, mini.tc?.commands.build);
});

test('PHP: composer install and PHPUnit; phpcs only when required', async () => {
  const { tc } = await detect({ 'composer.json': '{"require-dev":{"phpunit/phpunit":"^10","squizlabs/php_codesniffer":"^3"}}', 'src/A.php': '<?php' });
  assert.equal(tc?.language, 'PHP');
  assert.deepEqual(tc?.commands.test, ['php', 'vendor/bin/phpunit']);
  assert.deepEqual(tc?.commands.lint, ['php', 'vendor/bin/phpcs']);
  assert.deepEqual(tc?.install, [['composer', 'install', '--no-interaction', '--no-progress']]);
});

test('Dart: dart analyze/test with exit 79 (no tests) accepted; Flutter needs flutter on PATH', async () => {
  const dart = await detect({ 'pubspec.yaml': 'name: calc\ndev_dependencies:\n  test: ^1.0.0\n', 'lib/calc.dart': '' });
  assert.equal(dart.tc?.language, 'Dart');
  assert.deepEqual(dart.tc?.commands, { build: ['dart', 'analyze'], test: ['dart', 'test'], lint: ['dart', 'analyze'] });
  assert.deepEqual(dart.tc?.okExitCodes, { test: [79] });
  const flutter = await detect({ 'pubspec.yaml': 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n', 'lib/main.dart': '' });
  assert.match(flutter.tc?.problem ?? '', /Flutter project detected, but `flutter` is not available/);
});

test('Elixir, Scala and Swift report a missing tool and empty commands', async () => {
  for (const [files, language, tool] of [[{ 'mix.exs': 'defmodule X.MixProject do\nend\n' }, 'Elixir', 'mix'], [{ 'build.sbt': 'name := "x"\n' }, 'Scala', 'sbt'], [{ 'Package.swift': '// swift-tools-version:5.9\n' }, 'Swift', 'swift']] as const) {
    const { tc } = await detect(files);
    assert.equal(tc?.language, language);
    assert.equal(tc?.problem, `${language} project detected, but \`${tool}\` is not available on the factory host`);
    assert.deepEqual(tc?.commands, { build: undefined, test: undefined, lint: undefined });
  }
});

test('CMake: configure into a build directory outside the worktree; C++ from sources', async () => {
  const { tc, jobDir, root } = await detect({ 'CMakeLists.txt': 'project(x)\n', 'src/main.cpp': 'int main(){}' });
  const dir = join(jobDir, 'cmake-build');
  assert.equal(tc?.language, 'C++');
  assert.deepEqual(tc?.install, [['cmake', '-S', '.', '-B', dir]]);
  assert.deepEqual(tc?.commands, { build: ['cmake', '--build', dir], test: ['ctest', '--test-dir', dir, '--output-on-failure'], lint: ['cmake', '--build', dir] });
  assert.equal(inside(root, dir), false);
  const c = await detect({ 'CMakeLists.txt': '', 'main.c': '' });
  assert.equal(c.tc?.language, 'C');
});

test('Task runners: Makefile, justfile and Taskfile targets; lint reuses build when absent', async () => {
  const make = await detect({ 'Makefile': MAKEFILE, 'main.c': '', 'util.c': '', 'util.h': '' });
  assert.equal(make.tc?.language, 'C');
  assert.equal(make.tc?.manager, 'make');
  assert.deepEqual(make.tc?.commands, { build: ['make', 'build'], test: ['make', 'test'], lint: ['make', 'lint'] });
  const just = await detect({ 'justfile': 'build:\n    zig build\n\ntest: build\n    zig build test\n', 'src/main.zig': '' });
  assert.equal(just.tc?.manager, 'just');
  assert.equal(just.tc?.language, 'Zig');
  assert.deepEqual(just.tc?.commands, { build: ['just', 'build'], test: ['just', 'test'], lint: ['just', 'build'] });
  assert.ok(just.tc?.notes?.some(n => /no lint target/.test(n)));
  const task = await detect({ 'Taskfile.yml': "version: '3'\ntasks:\n  build:\n    cmds: [go build]\n  test:\n    cmds: [go test]\n  lint:\n    cmds: [vet]\n", 'run.sh': '' });
  assert.equal(task.tc?.manager, 'task');
  assert.deepEqual(task.tc?.commands, { build: ['task', 'build'], test: ['task', 'test'], lint: ['task', 'lint'] });
});

test('Makefile without build and test targets does not settle the language', async () => {
  const noTargets = 'all:\n\techo hi\nclean:\n\trm -f x\n';
  assert.equal((await detect({ 'Makefile': noTargets, 'main.c': '' })).tc, undefined);
  const py = await detect({ 'Makefile': noTargets, 'tool.py': 'print(1)\n' });
  assert.equal(py.tc?.language, 'Python', 'falls through to the *.py preset');
  assert.match(py.tc?.problem ?? '', /Python project detected/, 'python is not on the stubbed PATH');
  assert.equal((await detect({ 'README.md': '# x\n', 'notes.txt': '' })).tc, undefined);
});

test('priority order: root Python manifests > Go > Rust > Maven > Gradle > .NET > Ruby > ... > task runners > *.py', async () => {
  const cases: [Record<string, string>, string][] = [
    [{ 'pyproject.toml': '[project]\nname="x"\n', 'go.mod': 'module x\n' }, 'Python'],
    [{ 'go.mod': 'module x\n', 'Cargo.toml': '' }, 'Go'],
    [{ 'go.mod': 'module x\n', 'Makefile': MAKEFILE }, 'Go'],
    [{ 'Cargo.toml': '', 'pom.xml': '<project/>' }, 'Rust'],
    [{ 'pom.xml': '<project/>', 'build.gradle': '', 'gradlew': '', 'gradlew.bat': '' }, 'Java'],
    [{ 'Gemfile': '', 'Makefile': MAKEFILE }, 'Ruby'],
    [{ 'composer.json': '{}', 'package-lock.json': '{}' }, 'PHP'],
    [{ 'CMakeLists.txt': '', 'Makefile': MAKEFILE, 'a.c': '' }, 'C'],
    [{ 'Makefile': MAKEFILE, 'app.py': '', 'lib.py': '' }, 'Python'],
    [{ 'sub/requirements.txt': '', 'go.mod': 'module x\n', 'a.py': '' }, 'Go'],
  ];
  for (const [files, language] of cases) assert.equal((await detect(files)).tc?.language, language, Object.keys(files).join(','));
  // A Makefile-driven Python repo uses make, not pip.
  assert.equal((await detect({ 'Makefile': MAKEFILE, 'app.py': '' })).tc?.manager, 'make');
  // Maven wins over Gradle when both exist.
  assert.equal((await detect({ 'pom.xml': '<project/>', 'build.gradle': '' })).tc?.manager, 'maven');
});

test('Python presets: requirements files, pyproject extras, setup.py, ruff and pyflakes', { skip: !hasPython && 'python is not installed' }, async () => {
  const reqs = await detect({ 'requirements.txt': 'requests\n', 'requirements-dev.txt': 'pytest\n', 'requirements-docs.txt': 'mkdocs\n', 'calc/ops.py': '', 'tests/test_ops.py': '' }, false);
  const tc = reqs.tc!, venv = join(reqs.jobDir, 'venv');
  assert.equal(tc.language, 'Python');
  assert.equal(tc.venv, venv);
  assert.equal(inside(reqs.root, venv), false, 'venv lives outside the worktree');
  const py = WIN ? join(venv, 'Scripts', 'python.exe') : join(venv, 'bin', 'python');
  assert.deepEqual(tc.install?.[0]?.slice(-3), ['-m', 'venv', venv]);
  assert.deepEqual(tc.install?.slice(1).map(s => s.slice(-2)), [['-r', 'requirements.txt'], ['-r', 'requirements-dev.txt'], ['--disable-pip-version-check', 'pytest']]);
  assert.deepEqual(tc.commands.test, [py, '-m', 'pytest', '-q']);
  assert.deepEqual(tc.commands.build, [py, '-m', 'compileall', '-q', 'calc', 'tests']);
  assert.deepEqual(tc.commands.lint, tc.commands.build);
  assert.deepEqual(tc.okExitCodes, { test: [5] });
  assert.ok(tc.ignore?.includes('__pycache__/') && tc.ignore.includes('.pytest_cache/'));

  const only = await detect({ 'requirements-ci.txt': 'x\n', 'b.py': '' }, false);
  assert.deepEqual(only.tc?.install?.[1]?.slice(-2), ['-r', 'requirements-ci.txt'], 'any requirements file when no preferred one exists');

  const pyproject = await detect({ 'pyproject.toml': '[project]\nname="x"\n[project.optional-dependencies]\ndev = ["ruff", "pytest"]\n', 'src/x/__init__.py': '' }, false);
  assert.deepEqual(pyproject.tc?.install?.[1]?.slice(-2), ['-e', '.[dev]']);
  assert.deepEqual(pyproject.tc?.install?.at(-1)?.slice(-2), ['pytest', 'ruff']);
  assert.deepEqual(pyproject.tc?.commands.lint?.slice(-3), ['ruff', 'check', '.']);

  const setup = await detect({ 'setup.py': 'from setuptools import setup\nsetup(name="x", install_requires=["pyflakes"])\n', 'x.py': '' }, false);
  assert.deepEqual(setup.tc?.install?.[1]?.slice(-2), ['-e', '.']);
  assert.deepEqual(setup.tc?.commands.lint?.slice(-3), ['-m', 'pyflakes', '.']);
  assert.deepEqual(setup.tc?.commands.build?.slice(-2), ['setup.py', 'x.py'], 'root-level modules are compiled by file name');
});

test('Python without an interpreter on the host: problem reported and the job asks for commands', async () => {
  const f = await fixture({ 'requirements.txt': 'flask\n', 'app.py': 'print(1)\n' });
  try {
    const analysis = await stubbed(() => withToolchain(base(f.files), f.root));
    const tc = analysis.toolchain!;
    assert.equal(tc.language, 'Python');
    assert.match(tc.problem ?? '', /^Python project detected, but `(python \(or py -3\)|python3)` is not available on the factory host$/);
    assert.deepEqual(tc.commands, {});
    assert.deepEqual(analysis.scripts, {});
    assert.ok(analysis.warnings.includes(`Toolchain: ${tc.problem}`));
    assert.ok(analysis.warnings.includes('Mandatory build script is absent; job will require clarification'));
    assert.ok(analysis.warnings.includes('Mandatory test script is absent; job will require clarification'));
    assert.ok(!analysis.warnings.some(w => w.startsWith('No package.json')));
    assert.ok(analysis.stack.includes('language:Python') && !analysis.stack.includes('language:unknown'));
    const question = commandsQuestion(tc.language, tc.problem);
    assert.ok(question.startsWith(COMMANDS_QUESTION));
    assert.match(question, /detected language: Python; Python project detected/);
    // The human's answer supplies the commands; they run without a shell.
    const answered = await stubbed(() => withToolchain(base(f.files), f.root, parseCommandsAnswer('install: pip install -r requirements.txt; build: python -m compileall .\ntest: python -m pytest -q')));
    assert.deepEqual(answered.toolchain?.commands.test, ['python', '-m', 'pytest', '-q']);
    assert.deepEqual(answered.toolchain?.install, [['pip', 'install', '-r', 'requirements.txt']]);
    assert.equal(answered.scripts.lint, 'python -m compileall .', 'lint reuses build');
  } finally { await f.cleanup(); }
});

test('withToolchain: non-Node analysis gets scripts, stack, manager and the per-job git exclude file', async () => {
  const f = await fixture({ 'go.mod': 'module x\n', 'main.go': 'package main\n', 'Cargo.toml': '' });
  try {
    const analysis = await stubbed(() => withToolchain(base(f.files), f.root));
    assert.deepEqual(analysis.scripts, { build: 'go build ./...', test: 'go test ./...', lint: 'go vet ./...' });
    assert.equal(analysis.packageManager, 'go');
    assert.ok(analysis.stack.includes('language:Go') && analysis.stack.includes('test-framework:go test'));
    assert.ok(analysis.warnings.some(w => /^Toolchain: Go \(go\); build=go build/.test(w)));
    assert.ok(!analysis.warnings.some(w => /Mandatory|No package\.json/.test(w)));
    const rust = await fixture({ 'Cargo.toml': '' });
    try {
      await stubbed(() => withToolchain(base(rust.files), rust.root));
      assert.equal(await readFile(join(rust.jobDir, EXCLUDE_FILE), 'utf8'), '/target/\n/Cargo.lock\n');
      assert.equal(existsSync(join(rust.root, EXCLUDE_FILE)), false, 'exclude list sits next to the worktree, not inside it');
    } finally { await rust.cleanup(); }
  } finally { await f.cleanup(); }
});

test('Node repositories (root package.json) are untouched unless the job overrides commands', async () => {
  const f = await fixture({ 'package.json': '{"name":"x","scripts":{"build":"tsc","test":"node --test"}}', 'go.mod': 'module x\n', 'requirements.txt': '', 'Makefile': MAKEFILE });
  try {
    const node = base(f.files, '{"name":"x","scripts":{"build":"tsc","test":"node --test"}}', { build: 'tsc', test: 'node --test' });
    assert.equal(await stubbed(() => withToolchain(node, f.root)), node, 'same object returned');
    assert.equal(existsSync(join(f.jobDir, EXCLUDE_FILE)), false);
    const overridden = await stubbed(() => withToolchain(node, f.root, { test: 'npm run test:ci', lint: 'npx eslint .' }));
    assert.equal(overridden.toolchain?.language, 'Node');
    assert.equal(overridden.toolchain?.manager, 'npm');
    assert.deepEqual(overridden.toolchain?.commands, { test: ['npm', 'run', 'test:ci'], lint: ['npx', 'eslint', '.'] });
    assert.deepEqual(overridden.scripts, { build: 'tsc', test: 'npm run test:ci', lint: 'npx eslint .' });
    assert.equal(overridden.packageManager, 'npm');
    assert.ok(overridden.toolchain?.notes?.includes('test: supplied by the job (npm run test:ci)'));
  } finally { await f.cleanup(); }
});

test('job command overrides replace detected commands for any language', async () => {
  const f = await fixture({ 'go.mod': 'module x\n', 'main.go': '' });
  try {
    const analysis = await stubbed(() => withToolchain(base(f.files), f.root, Commands.parse({ test: '  go   test  -race ./...  ', install: 'go mod tidy' })));
    assert.deepEqual(analysis.toolchain?.commands.test, ['go', 'test', '-race', './...']);
    assert.deepEqual(analysis.toolchain?.commands.build, ['go', 'build', './...']);
    assert.deepEqual(analysis.toolchain?.install, [['go', 'mod', 'tidy']]);
    const unknown = await fixture({ 'README.md': '# x\n', 'src/main.zig': '' });
    try {
      const custom = await stubbed(() => withToolchain(base(unknown.files), unknown.root, { build: 'zig build', test: 'zig build test' }));
      assert.equal(custom.toolchain?.manager, 'custom');
      assert.equal(custom.toolchain?.language, 'unknown');
      assert.deepEqual(custom.toolchain?.commands, { build: ['zig', 'build'], test: ['zig', 'build', 'test'], lint: ['zig', 'build'] });
      assert.ok(!custom.warnings.some(w => /Mandatory/.test(w)));
    } finally { await unknown.cleanup(); }
  } finally { await f.cleanup(); }
});

test('command lines: split on whitespace; shell operators rejected', () => {
  assert.deepEqual(splitCommand('  python  -m pytest\t-q '), ['python', '-m', 'pytest', '-q']);
  for (const ok of ['python -m pytest -q', 'mvn -q -B test', 'make check', 'echo $HOME', './gradlew test --info']) assert.equal(Commands.safeParse({ test: ok }).success, true, ok);
  for (const bad of ['make && make test', 'make || true', 'pytest | tee out', 'make; rm -rf /', 'pytest > out.txt', 'pytest < in.txt', 'echo $(whoami)', 'echo `whoami`', 'make\nrm -rf /', 'make\rx', 'a & b', '', '   ', 'x'.repeat(501)])
    assert.equal(Commands.safeParse({ test: bad }).success, false, JSON.stringify(bad));
  assert.equal(Commands.safeParse({ deploy: 'make deploy' }).success, false, 'unknown verbs rejected');
});

test('parseCommandsAnswer: name: command pairs, quotes stripped, merged with existing, validated', () => {
  assert.deepEqual(parseCommandsAnswer('build: make all; test: make check\nlint = make lint'), { build: 'make all', test: 'make check', lint: 'make lint' });
  assert.deepEqual(parseCommandsAnswer('BUILD: "make all"\ntest: \'make check\''), { build: 'make all', test: 'make check' });
  assert.deepEqual(parseCommandsAnswer('test: make check', { build: 'make', install: 'make deps' }), { build: 'make', install: 'make deps', test: 'make check' });
  assert.throws(() => parseCommandsAnswer('build: make'), /build and test commands are both required/);
  assert.throws(() => parseCommandsAnswer('compile: make; test: make check'), /Cannot read "compile: make"/);
  assert.throws(() => parseCommandsAnswer('build: make | tee log; test: make check'), /without a shell/);
  assert.throws(() => parseCommandsAnswer('build: make $(x); test: make check'), /without a shell/);
});

test('real Python repository: detect, install into a venv outside the worktree, gates pass, worktree stays clean; pytest exit 5 counts as pass', { skip: !hasPython && 'python is not installed', timeout: 180000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'forgeflow-py-'));
  const jobDir = join(root, 'wt', 'py-job');
  const config = ConfigSchema.parse({ dataDir: join(root, 'state'), worktreeRoot: join(root, 'wt'), model: { protocol: 'openai-chat', endpoint: 'http://localhost:1234', model: 'fixture', approvedOpenWeightModels: ['fixture'], auth: 'none' }, execution: { mode: 'host' } });
  const store = new Store(config.dataDir), executor = new Executor(config), gates = new QualityGates(config, store, executor);
  const makeRepo = async (name: string, files: Record<string, string>) => {
    const repo = join(jobDir, name);
    for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(repo, path)), { recursive: true }); await writeFile(join(repo, path), text); }
    await git(repo, 'init', '--quiet', '--initial-branch=main');
    await git(repo, 'add', '--all');
    await git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=f@localhost', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'baseline');
    const job: Job = {
      id: `py-${name}`, input: { repository: repo, requirement: 'Python fixture', baseBranch: 'main', acceptance: [], push: false },
      status: 'running', phase: 'quality-gates', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      worktree: repo, repositoryPath: repo, baseHead: await git(repo, 'rev-parse', 'HEAD'), branch: 'main', tasks: [], revision: 1,
      changes: [], clarifications: [], humanInterventions: 0, usage: [], modelCalls: 0, gates: [], commits: [], pauseRequested: false, reporting: { sent: 0, failed: 0 },
      specification: { title: 'Calc', summary: 'calc', constraints: [], questions: [], criteria: [{ id: 'AC-1', description: 'tests pass', checks: [{ kind: 'script', script: 'test' }] }] },
    };
    return { repo, job };
  };
  try {
    const pkg = { 'calc/__init__.py': '', 'calc/ops.py': 'def add(a, b):\n    return a + b\n', 'requirements.txt': '# no runtime dependencies\n' };
    const a = await makeRepo('repo', { ...pkg, 'tests/test_ops.py': 'from calc.ops import add\n\n\ndef test_add():\n    assert add(2, 3) == 5\n' });
    a.job.analysis = await analyzeRepository(a.job, config, store);
    const tc = a.job.analysis.toolchain!;
    assert.equal(tc.language, 'Python');
    assert.equal(tc.venv, join(jobDir, 'venv'));
    assert.equal(inside(a.repo, tc.venv!), false);
    assert.ok(a.job.analysis.protectedHashes['requirements.txt'] && a.job.analysis.protectedHashes['tests/test_ops.py']);
    await installDependencies(a.job, config, store, executor);
    assert.ok(existsSync(tc.venv!), 'venv created');
    assert.ok(!existsSync(join(a.repo, 'venv')) && !existsSync(join(a.repo, '.venv')));
    const results = await gates.run(a.job);
    for (const name of ['protected-files', 'build', 'test', 'lint', 'acceptance:AC-1', 'acceptance', 'security', 'clean-worktree']) {
      const g = results.find(r => r.name === name);
      assert.equal(g?.passed, true, `${name}: ${g?.evidence.slice(0, 400)}`);
    }
    assert.match(results.find(r => r.name === 'test')!.evidence, /^exit=0;[\s\S]*1 passed/);
    assert.ok(existsSync(join(a.repo, 'calc', '__pycache__')), 'build output was written in-tree');
    assert.equal(await git(a.repo, 'status', '--porcelain'), '', 'in-tree build output is git-excluded');
    assert.equal(await git(a.repo, 'rev-parse', 'HEAD'), a.job.baseHead);

    // Same job directory (shared venv), no tests: pytest exits 5 and the test gate passes with that stated.
    const b = await makeRepo('repo-empty', pkg);
    b.job.analysis = await analyzeRepository(b.job, config, store);
    assert.equal(b.job.analysis.toolchain?.venv, tc.venv);
    const empty = await gates.run(b.job);
    const testGate = empty.find(r => r.name === 'test')!;
    assert.equal(testGate.passed, true, testGate.evidence.slice(0, 400));
    assert.match(testGate.evidence, /^exit=5;.*exit 5 means no tests were collected \(pytest\); counted as pass/);
    assert.equal(await git(b.repo, 'status', '--porcelain'), '');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.after(() => rm(FAKE_BIN, { recursive: true, force: true }));
