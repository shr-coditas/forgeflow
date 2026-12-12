import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isProtected, isTestPath, safeNewTestPath } from '../src/util.js';

const MANIFESTS = [
  // Python
  'requirements.txt', 'requirements-dev.txt', 'requirements_test.txt', 'services/api/requirements.txt', 'pyproject.toml', 'setup.py', 'setup.cfg',
  'Pipfile', 'Pipfile.lock', 'poetry.lock', 'tox.ini', 'pytest.ini', 'conftest.py', 'tests/conftest.py', 'pkg/conftest.py', '.flake8', 'ruff.toml', '.ruff.toml', 'mypy.ini', '.pylintrc',
  // Go
  'go.mod', 'go.sum', 'go.work', 'tools/go.mod', '.golangci.yml',
  // Rust
  'Cargo.toml', 'Cargo.lock', 'crates/core/Cargo.toml', 'rustfmt.toml', '.rustfmt.toml', 'clippy.toml',
  // JVM
  'pom.xml', 'module/pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.properties',
  'gradle/wrapper/gradle-wrapper.properties', 'gradle/wrapper/gradle-wrapper.jar', 'gradlew', 'gradlew.bat', 'mvnw', 'mvnw.cmd', 'build.sbt',
  // .NET
  'App.csproj', 'src/App/App.csproj', 'Lib.fsproj', 'Legacy.vbproj', 'App.sln', 'Directory.Build.props', 'Directory.Packages.props', 'global.json', 'nuget.config', 'packages.lock.json',
  // Ruby
  'Gemfile', 'Gemfile.lock', '.rubocop.yml', '.rspec',
  // PHP
  'composer.json', 'composer.lock', 'phpunit.xml', 'phpunit.xml.dist', 'phpcs.xml',
  // Elixir
  'mix.exs', 'mix.lock', '.formatter.exs',
  // Dart / Flutter
  'pubspec.yaml', 'pubspec.lock', 'analysis_options.yaml',
  // C/C++, Swift, task runners
  'CMakeLists.txt', 'src/CMakeLists.txt', 'cmake/deps.cmake', 'Package.swift', 'Package.resolved', 'Makefile', 'GNUmakefile', 'makefile', 'justfile', 'Taskfile.yml', 'Taskfile.yaml',
  // Node (regression guard)
  'package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml',
];

const TEST_FILES = [
  'test_calc.py', 'pkg/test_calc.py', 'pkg/calc_test.py', 'tests/test_api.py', 'tests/unit/helpers.py',
  'pkg/calc_test.go', 'internal/store/store_test.go',
  'src/test/java/com/acme/CalcTest.java', 'src/main/java/com/acme/CalcTests.java', 'app/src/CalcTest.kt',
  'Calc.Tests/CalcTests.cs', 'src/CalcTest.cs', 'Lib/LibTests.fs',
  'spec/models/user_spec.rb', 'lib/user_spec.rb', 'lib/user_test.rb',
  'src/CalcTest.php', 'app/CalcTests.php',
  'lib/calc_test.exs', 'test/calc_test.exs',
  'lib/calc_test.dart', 'test/widget_test.dart',
  'src/main/scala/CalcSpec.scala', 'core/CalcTest.scala',
  'Sources/CalcTests.swift', 'tests/integration.rs',
];

const SOURCES = [
  'calc/ops.py', 'app.py', 'src/pkg/__init__.py', 'main.go', 'internal/store/store.go', 'src/lib.rs', 'src/main.rs',
  'src/main/java/com/acme/Calc.java', 'src/main/java/com/acme/Contest.java', 'src/main/java/com/acme/Latest.java', 'app/src/Main.kt',
  'src/App/Program.cs', 'Lib/Lib.fs', 'app/models/user.rb', 'lib/app.rb', 'src/Controller.php', 'lib/app.ex', 'lib/main.dart',
  'src/main/scala/Calc.scala', 'src/calc.c', 'src/calc.cpp', 'include/calc.h', 'Sources/Calc/Calc.swift', 'README.md', 'docs/guide.md',
  'src/attestation.py', 'contest.go',
];

test('manifests, lockfiles and verification configs of every supported ecosystem are protected', () => {
  for (const path of MANIFESTS) assert.equal(isProtected(path), true, path);
  for (const path of MANIFESTS) assert.equal(isProtected(path.replaceAll('/', '\\')), true, `${path} (backslashes)`);
});

test('manifests and configs are never test paths, even inside test directories', () => {
  for (const path of MANIFESTS) assert.equal(isTestPath(path), false, path);
  for (const path of ['tests/conftest.py', 'tests/requirements.txt', 'test/pom.xml', 'spec/Gemfile', 'test/go.mod', 'tests/pytest.ini', 'test/Cargo.toml']) assert.equal(isTestPath(path), false, path);
});

test('conventional test files of every ecosystem are recognised and protected', () => {
  for (const path of TEST_FILES) {
    assert.equal(isTestPath(path), true, `isTestPath ${path}`);
    assert.equal(isProtected(path), true, `isProtected ${path}`);
  }
});

test('ordinary source files are neither protected nor test paths', () => {
  for (const path of SOURCES) {
    assert.equal(isProtected(path), false, `isProtected ${path}`);
    assert.equal(isTestPath(path), false, `isTestPath ${path}`);
  }
});

test('test suffixes are case-sensitive class-name conventions, not substrings', () => {
  for (const path of ['src/Contest.java', 'src/Latest.cs', 'src/Protest.php', 'lib/attest.py', 'lib/latest_version.go', 'lib/testing_utils.go']) assert.equal(isTestPath(path), false, path);
  // test_ prefix applies to Python only; *_test suffix applies to the listed languages only.
  assert.equal(isTestPath('src/test_helpers.go'), false);
  assert.equal(isTestPath('src/calc_test.rs'), false);
});

test('fixtures, CI files and non-code files are not test paths', () => {
  for (const path of ['tests/fixtures/data_test.py', 'test/fixture/sample_test.go', '.github/workflows/ci_test.py', 'coverage/x_test.go', 'tests/data.json', 'tests/README.md', 'spec/snap.txt', '.git/hooks/test_x.py', 'node_modules/x/x_test.go'])
    assert.equal(isTestPath(path), false, path);
});

test('source files whose names merely contain "lock" are not protected', () => {
  for (const path of ['src/clock.go', 'src/block.rs', 'app/deadlock.py', 'src/main/java/Unlock.java', 'lib/blocklist.rb']) assert.equal(isProtected(path), false, path);
  assert.equal(isTestPath('pkg/clock_test.go'), true);
  assert.equal(isTestPath('tests/test_blocking.py'), true);
});

test('safeNewTestPath lets the test author create new test files in any ecosystem but never conftest.py or manifests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forgeflow-protect-'));
  try {
    const baseline = ['tests/test_calc.py', 'pkg/calc_test.go', 'src/test/java/CalcTest.java', 'requirements.txt', 'conftest.py'];
    for (const path of ['tests/test_new.py', 'pkg/new_test.py', 'pkg/ops_test.go', 'src/test/java/com/acme/OpsTest.java', 'Calc.Tests/OpsTests.cs', 'spec/ops_spec.rb', 'tests/OpsTest.php', 'test/ops_test.exs', 'test/ops_test.dart', 'src/test/scala/OpsSpec.scala'])
      assert.equal(await safeNewTestPath(root, path, baseline), join(root, path), path);
    for (const path of ['conftest.py', 'tests/conftest.py', 'pkg/sub/conftest.py', 'pytest.ini', 'tests/requirements.txt', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle.kts', 'App.csproj', 'Gemfile', 'composer.json', 'mix.exs', 'pubspec.yaml', 'CMakeLists.txt', 'Makefile', 'tests/fixtures/x_test.py', 'calc/ops.py'])
      await assert.rejects(safeNewTestPath(root, path, baseline), /Not a new test file path/, path);
    for (const path of ['tests/test_calc.py', 'TESTS/Test_Calc.py', 'pkg/calc_test.go', 'src/test/java/calctest.java'])
      await assert.rejects(safeNewTestPath(root, path, baseline), /read-only/, path);
    for (const path of ['../outside_test.py', 'tests/../../x_test.go', '/abs/test_x.py', 'C:/x/test_x.py'])
      await assert.rejects(safeNewTestPath(root, path, baseline), path);
  } finally { await rm(root, { recursive: true, force: true }); }
});
