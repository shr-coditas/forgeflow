// Verification toolchains for repositories without a root package.json. One preset per ecosystem in PRESETS:
// adding a language is one entry. Commands are argv arrays (never shell strings); caches, venvs and CMake build
// directories live OUTSIDE the worktree (<worktreeRoot>/<jobId>/...) and in-tree build output is git-excluded.
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type { RepoAnalysis, RepoProject, RepoToolchain } from './types.js';
import { cleanEnv, runCommand } from './process.js';
import { hash, isSensitive, safePath } from './util.js';

export type Verb='build'|'test'|'lint';
export interface Toolchain {
  language:string; manager:string; install?:string[][]; commands:Record<Verb,string[]|undefined>; protectedPatterns?:RegExp[];
  testFramework?:string; venv?:string; okExitCodes?:Partial<Record<Verb,number[]>>; notes?:string[];
  /** gitignore patterns for in-tree build/install output (target/, *.egg-info/, generated lockfiles); tracked files are unaffected. */
  ignore?:string[];
  /** Ecosystem detected but its tool is unusable on this host; commands are empty. */
  problem?:string;
  /** Further commands per verb that must also pass (e.g. the repository CI runs ruff and mypy); projects only. */
  more?:Partial<Record<Verb,string[][]>>;
}
/** CI `run:` lines whose working directory is the project directory (multi-project and uv detection). */
interface Ctx { files:string[]; root:string; jobDir:string; win:boolean; ci:string[]; rootHas:(name:string)=>boolean; text:(path:string)=>Promise<string>; probe:(argv:string[])=>Promise<boolean>; onPath:(name:string)=>boolean; }
type Made=Omit<Toolchain,'language'>&{language?:string};
interface Preset { language:string; detect:(c:Ctx)=>boolean; make:(c:Ctx)=>Promise<Made>; }

/** File name of the per-job git exclude list next to the worktree (see repository.git). */
export const EXCLUDE_FILE='forgeflow-git-exclude';
const missing=(tool:string,language:string):Made=>({manager:tool,commands:{build:undefined,test:undefined,lint:undefined},problem:`${language} project detected, but \`${tool}\` is not available on the factory host`});
const rootFile=(re:RegExp)=>(c:Ctx)=>c.files.some(f=>!f.includes('/')&&re.test(f));
const targets=(text:string,re:RegExp)=>new Set([...text.matchAll(re)].map(m=>m[1]!));
const PHP_LINT="$bad=0;foreach(new RecursiveIteratorIterator(new RecursiveDirectoryIterator('.',FilesystemIterator::SKIP_DOTS)) as $f){$p=$f->getPathname();if(substr($p,-4)!=='.php'||preg_match('#[\\\\/](vendor|\\.git|node_modules)[\\\\/]#',$p))continue;$o=[];exec(escapeshellarg(PHP_BINARY).' -l '.escapeshellarg($p).' 2>&1',$o,$code);if($code){$bad=1;echo implode(PHP_EOL,$o),PHP_EOL;}}exit($bad);";
const RUBY_SYNTAX="bad=0;Dir.glob('{lib,app,bin,spec,test}/**/*.rb').each{|f|begin;RubyVM::InstructionSequence.compile_file(f);rescue SyntaxError=>e;bad=1;warn e.message;end};exit bad";
const junit=(text:string)=>/junit-jupiter|junit5|org\.junit\.jupiter/i.test(text)?'JUnit 5':/junit/i.test(text)?'JUnit 4':'JUnit';

const PRESETS:Preset[]=[
  {language:'Python',detect:rootFile(/^(pyproject\.toml|setup\.py|setup\.cfg|Pipfile|requirements[^/]*\.txt)$/i),make:python},
  {language:'Go',detect:c=>c.rootHas('go.mod'),make:async c=>await c.probe(['go','version'])?{manager:'go',testFramework:'go test',install:[['go','mod','download']],commands:{build:['go','build','./...'],test:['go','test','./...'],lint:['go','vet','./...']}}:missing('go','Go')},
  {language:'Rust',detect:c=>c.rootHas('Cargo.toml'),make:async c=>{
    if(!await c.probe(['cargo','--version']))return missing('cargo','Rust');
    const clippy=await c.probe(['cargo','clippy','--version']);
    return {manager:'cargo',testFramework:'cargo test',install:[['cargo','fetch']],commands:{build:['cargo','build'],test:['cargo','test'],lint:['cargo',clippy?'clippy':'check']},ignore:['/target/','/Cargo.lock'],notes:clippy?[]:['lint: clippy is not installed; lint runs cargo check']};
  }},
  {language:'Java',detect:c=>c.rootHas('pom.xml'),make:async c=>{
    const wrapper=c.win?(c.rootHas('mvnw.cmd')?'mvnw.cmd':undefined):(c.rootHas('mvnw')?'./mvnw':undefined);
    if(!wrapper&&!await c.probe(['mvn','-v']))return missing('mvn','Java (Maven)');
    const m=[wrapper??'mvn','-q','-B'];
    return {manager:'maven',testFramework:`${junit(await c.text('pom.xml'))} (Maven Surefire)`,commands:{build:[...m,'-DskipTests','package'],test:[...m,'test'],lint:[...m,'-DskipTests','verify']},ignore:['target/']};
  }},
  {language:'Java',detect:rootFile(/^(build|settings)\.gradle(\.kts)?$/),make:async c=>{
    const wrapper=c.win?(c.rootHas('gradlew.bat')?'gradlew.bat':undefined):(c.rootHas('gradlew')?'./gradlew':undefined);
    if(!wrapper&&!c.onPath('gradle'))return missing('gradle','Java/Kotlin (Gradle)');
    const g=[wrapper??'gradle','--no-daemon','-q'],build=['build.gradle','build.gradle.kts'].find(c.rootHas);
    return {language:c.files.some(f=>f.endsWith('.kt'))?'Kotlin':'Java',manager:'gradle',testFramework:`${junit(build?await c.text(build):'')} (Gradle)`,commands:{build:[...g,'build','-x','test'],test:[...g,'test'],lint:[...g,'check','-x','test']},ignore:['build/','.gradle/','.kotlin/']};
  }},
  {language:'C#',detect:c=>c.files.some(f=>/\.(sln|csproj|fsproj)$/i.test(f)),make:async c=>{
    if(!await c.probe(['dotnet','--version']))return missing('dotnet','.NET');
    const roots=c.files.filter(f=>!f.includes('/')&&/\.(sln|csproj|fsproj)$/i.test(f));
    const target=roots.length===1?[]:[roots.find(f=>f.endsWith('.sln'))??c.files.find(f=>f.endsWith('.sln'))??c.files.find(f=>/\.(cs|fs)proj$/i.test(f))!];
    const projects=(await Promise.all(c.files.filter(f=>/\.(cs|fs)proj$/i.test(f)).slice(0,20).map(c.text))).join('\n');
    const format=await c.probe(['dotnet','format','--version']);
    return {language:c.files.some(f=>f.endsWith('.fsproj'))?'F#':'C#',manager:'dotnet',testFramework:/xunit/i.test(projects)?'xUnit':/nunit/i.test(projects)?'NUnit':/mstest/i.test(projects)?'MSTest':'dotnet test',
      commands:{build:['dotnet','build',...target],test:['dotnet','test',...target],lint:format?['dotnet','format',...target,'--verify-no-changes']:['dotnet','build',...target]},ignore:['bin/','obj/','TestResults/'],notes:format?[]:['lint: dotnet format is unavailable; lint reuses the build']};
  }},
  {language:'Ruby',detect:c=>c.rootHas('Gemfile'),make:async c=>{
    if(!await c.probe(['bundle','--version']))return missing('bundle','Ruby');
    const gemfile=await c.text('Gemfile'),rspec=c.files.some(f=>f.startsWith('spec/')),syntax=['ruby','-we',RUBY_SYNTAX],rubocop=/\brubocop\b/.test(gemfile);
    return {manager:'bundler',testFramework:rspec?'RSpec':'Minitest (rake test)',install:[['bundle','install']],commands:{build:syntax,test:rspec?['bundle','exec','rspec']:['bundle','exec','rake','test'],lint:rubocop?['bundle','exec','rubocop']:syntax},ignore:['/Gemfile.lock','/.bundle/','/vendor/bundle/'],notes:rubocop?[]:['lint: rubocop is not in the Gemfile; lint falls back to a Ruby syntax check']};
  }},
  {language:'PHP',detect:c=>c.rootHas('composer.json'),make:async c=>{
    if(!await c.probe(['php','-v']))return missing('php','PHP');
    if(!await c.probe(['composer','--version']))return missing('composer','PHP');
    const syntax=['php','-r',PHP_LINT],phpcs=/squizlabs\/php_codesniffer/.test(await c.text('composer.json'));
    return {manager:'composer',testFramework:'PHPUnit',install:[['composer','install','--no-interaction','--no-progress']],commands:{build:syntax,test:['php','vendor/bin/phpunit'],lint:phpcs?['php','vendor/bin/phpcs']:syntax},ignore:['/vendor/','/composer.lock','.phpunit.result.cache','.phpunit.cache/'],notes:phpcs?[]:['lint: phpcs is not required in composer.json; lint falls back to php -l over every file']};
  }},
  {language:'Elixir',detect:c=>c.rootHas('mix.exs'),make:async c=>await c.probe(['mix','--version'])?{manager:'mix',testFramework:'ExUnit',install:[['mix','deps.get']],commands:{build:['mix','compile'],test:['mix','test'],lint:['mix','format','--check-formatted']},ignore:['/_build/','/deps/','/mix.lock']}:missing('mix','Elixir')},
  {language:'Dart',detect:c=>c.rootHas('pubspec.yaml'),make:async c=>{
    const flutter=/sdk:\s*flutter/.test(await c.text('pubspec.yaml')),tool=flutter?'flutter':'dart';
    if(!c.onPath(tool))return missing(tool,flutter?'Flutter':'Dart');
    // `dart test` exits 79 when no tests exist.
    return {language:flutter?'Dart (Flutter)':'Dart',manager:tool,testFramework:flutter?'flutter_test':'package:test',install:[[tool,'pub','get']],commands:{build:[tool,'analyze'],test:[tool,'test'],lint:[tool,'analyze']},okExitCodes:flutter?{}:{test:[79]},ignore:['.dart_tool/','/pubspec.lock','/build/','.packages','.flutter-plugins*'],notes:['lint: reuses static analysis']};
  }},
  {language:'Scala',detect:c=>c.rootHas('build.sbt'),make:async c=>c.onPath('sbt')?{manager:'sbt',testFramework:'sbt test',commands:{build:['sbt','-batch','compile'],test:['sbt','-batch','test'],lint:['sbt','-batch','compile']},ignore:['target/','.bsp/','/project/project/'],notes:['lint: reuses compile']}:missing('sbt','Scala')},
  {language:'C/C++',detect:c=>c.rootHas('CMakeLists.txt'),make:async c=>{
    if(!await c.probe(['cmake','--version']))return missing('cmake','C/C++ (CMake)');
    const dir=join(c.jobDir,'cmake-build');
    return {language:c.files.some(f=>/\.(cc|cpp|cxx|hpp|hh)$/i.test(f))?'C++':'C',manager:'cmake',testFramework:'CTest',install:[['cmake','-S','.','-B',dir]],commands:{build:['cmake','--build',dir],test:['ctest','--test-dir',dir,'--output-on-failure'],lint:['cmake','--build',dir]},notes:['install: configures the CMake build directory outside the worktree','lint: reuses the build']};
  }},
  {language:'Swift',detect:c=>c.rootHas('Package.swift'),make:async c=>await c.probe(['swift','--version'])?{manager:'swift',testFramework:'XCTest',commands:{build:['swift','build'],test:['swift','test'],lint:['swift','build']},ignore:['/.build/','/Package.resolved'],notes:['lint: reuses the build']}:missing('swift','Swift')},
  // Generic task runners: build and test targets are required; lint reuses build when absent.
  {language:'Makefile',detect:c=>['Makefile','GNUmakefile','makefile','justfile','Justfile','Taskfile.yml','Taskfile.yaml'].some(c.rootHas),make:async c=>{
    const make=['GNUmakefile','Makefile','makefile'].find(c.rootHas),just=['justfile','Justfile'].find(c.rootHas),task=['Taskfile.yml','Taskfile.yaml'].find(c.rootHas);
    const runners:[string|undefined,string,RegExp][]=[[make,'make',/^([A-Za-z0-9_.-]+)\s*:(?!=)/gm],[just,'just',/^@?([A-Za-z0-9_-]+)[^\n:=]*:(?!=)/gm],[task,'task',/^ {2}([A-Za-z0-9_:-]+):\s*$/gm]];
    for(const [file,tool,re] of runners){
      if(!file)continue;
      const t=targets(await c.text(file),re);
      if(!t.has('build')||!t.has('test'))continue;
      if(!await c.probe([tool,'--version']))return missing(tool,file);
      return {language:guessLanguage(c.files),manager:tool,testFramework:`${tool} test`,commands:{build:[tool,'build'],test:[tool,'test'],lint:[tool,t.has('lint')?'lint':'build']},notes:t.has('lint')?[]:[`lint: ${file} has no lint target; lint reuses build`]};
    }
    return missing('make','Makefile/justfile/Taskfile (no build and test targets)');
  }},
  {language:'Python',detect:c=>c.files.some(f=>f.endsWith('.py')),make:python},
];

const PY_IGNORE=['__pycache__/','*.py[cod]','*.egg-info/','.pytest_cache/','.ruff_cache/','.mypy_cache/'];
const PY_PROTECTED=[/(^|\/)(noxfile\.py|\.coveragerc|\.pre-commit-config\.ya?ml)$/];
/** uv executable: on PATH, else the standalone installer locations (~/.local/bin, ~/.cargo/bin). */
export function findUv():string|undefined {
  if(onPath('uv'))return 'uv';
  const exe=process.platform==='win32'?'uv.exe':'uv';
  return [join(homedir(),'.local','bin',exe),join(homedir(),'.cargo','bin',exe)].find(p=>existsSync(p));
}
/** Coverage flags are reporting, not verification, and inflate output past the capture limit. */
const dropCoverage=(a:string[])=>{const out:string[]=[];for(let i=0;i<a.length;i++){if(/^--cov-(report|config|fail-under)$/.test(a[i]!)){i++;continue;}if(!/^--(no-)?cov/.test(a[i]!))out.push(a[i]!);}return out;};
/** pyproject.toml + uv.lock: `uv sync` builds the project's own .venv (git-excluded); tools run through `uv run --frozen`, matching the repository CI when it shows the commands. */
async function uvProject(c:Ctx,uv:string):Promise<Made>{
  const declared=await c.text('pyproject.toml'),run=[uv,'run','--frozen'],notes:string[]=[];
  const ci=c.ci.filter(l=>CommandLine.safeParse(l).success).map(splitCommand).filter(a=>a[0]==='uv');
  const tool=(a:string[])=>a.slice(2).find(x=>!x.startsWith('-'))??'';
  const viaUv=(a:string[])=>[...run,...a.slice(2).filter(x=>x!=='--frozen')];
  const sync=ci.find(a=>a[1]==='sync'),runs=ci.filter(a=>a[1]==='run');
  const ciTest=runs.find(a=>/^(pytest|py\.test)$/.test(tool(a))||(tool(a)==='python'&&a.includes('pytest')));
  const ciLint=runs.filter(a=>/^(ruff|mypy|flake8|pylint|black|isort|pyright)$/.test(tool(a)));
  const tops=[...new Set(c.files.filter(f=>f.endsWith('.py')).map(f=>f.split('/')[0]!))].filter(t=>!/^(\.?venv|env|\.git|\.tox|node_modules|build|dist)$/i.test(t)).sort();
  const build=[...run,'python','-m','compileall','-q',...tops.length?tops:['.']];
  let test:string[]|undefined;
  if(ciTest){test=viaUv(dropCoverage(ciTest));notes.push(`test: matches the repository CI (${ciTest.join(' ')})${ciTest.some(x=>/^--cov/.test(x))?'; coverage flags dropped':''}`);}
  else if(/\bpytest\b/i.test(declared))test=[...run,'pytest'];
  else if(c.files.some(f=>/(^|\/)(test_[^/]+|[^/]+_test)\.py$/.test(f)))test=[...run,'--with','pytest','pytest'];
  if(test&&!test.some(x=>x.startsWith('--tb')))test.push('--tb=short');
  const lint=ciLint.length?ciLint.map(viaUv):/\bruff\b/i.test(declared)?[[...run,'ruff','check','.']]:[build];
  if(ciLint.length)notes.push(`lint: matches the repository CI (${ciLint.map(a=>a.slice(2).join(' ')).join('; ')})`);
  else if(lint[0]===build)notes.push('lint: no ruff declared; lint falls back to a compileall syntax check');
  if(!test)notes.push('test: no tests and no pytest declared; project has no test command');
  return {manager:'uv',testFramework:'pytest',install:[sync?[uv,...sync.slice(1)]:[uv,'sync','--frozen']],commands:{build,test,lint:lint[0]},more:{lint:lint.slice(1)},
    okExitCodes:{test:[5]},protectedPatterns:PY_PROTECTED,ignore:[...PY_IGNORE,'.venv/','.coverage','htmlcov/'],notes};
}
async function python(c:Ctx):Promise<Made>{
  if(c.rootHas('pyproject.toml')&&c.rootHas('uv.lock')){const uv=findUv();if(uv&&await c.probe([uv,'--version']))return uvProject(c,uv);}
  const base=c.win?(await c.probe(['python','--version'])?['python']:await c.probe(['py','-3','--version'])?['py','-3']:undefined)
    :(await c.probe(['python3','--version'])?['python3']:await c.probe(['python','--version'])?['python']:undefined);
  if(!base)return missing(c.win?'python (or py -3)':'python3','Python');
  const venv=join(c.jobDir,'venv'),py=c.win?join(venv,'Scripts','python.exe'):join(venv,'bin','python'),pip=[py,'-m','pip','install','--quiet','--disable-pip-version-check'];
  const reqs=c.files.filter(f=>/^requirements[^/]*\.txt$/i.test(f)).sort(),preferred=['requirements.txt','requirements-dev.txt','requirements_dev.txt','dev-requirements.txt'].filter(f=>reqs.includes(f));
  const declared=(await Promise.all([...reqs,'pyproject.toml','setup.cfg','setup.py','Pipfile','tox.ini'].filter(f=>c.rootHas(f)).map(c.text))).join('\n');
  const install=[[...base,'-m','venv',venv]];
  if(reqs.length)for(const r of preferred.length?preferred:reqs)install.push([...pip,'-r',r]);
  // `.[dev]` falls back to `.` at install time when the extra does not exist (installDependencies).
  else if(c.rootHas('pyproject.toml')||c.rootHas('setup.py'))install.push([...pip,'-e',/^\s*dev\s*=|["']dev["']\s*:/m.test(declared)?'.[dev]':'.']);
  const ruff=/\bruff\b/i.test(declared),pyflakes=!ruff&&/\bpyflakes\b/i.test(declared);
  // Tool dependencies are never committed: pytest (and ruff when configured) go into the job venv only.
  install.push([...pip,'pytest',...ruff?['ruff']:[]]);
  const tops=[...new Set(c.files.filter(f=>f.endsWith('.py')).map(f=>f.split('/')[0]!))].filter(t=>!/^(\.?venv|env|\.git|\.tox|node_modules|build|dist)$/i.test(t)).sort();
  const build=[py,'-m','compileall','-q',...tops.length?tops:['.']];
  return {manager:'pip',venv,install,testFramework:'pytest',
    commands:{build,test:[py,'-m','pytest','-q'],lint:ruff?[py,'-m','ruff','check','.']:pyflakes?[py,'-m','pyflakes','.']:build},
    // pytest exit 5 = no tests collected: counted as a pass with evidence.
    okExitCodes:{test:[5]},protectedPatterns:PY_PROTECTED,
    ignore:PY_IGNORE,
    notes:ruff||pyflakes?[]:['lint: no ruff or pyflakes declared; lint falls back to a compileall syntax check']};
}

/** Best-effort language label from manifests and the most common source extension. */
export function guessLanguage(files:string[]):string {
  const ext:Record<string,string>={py:'Python',go:'Go',rs:'Rust',java:'Java',kt:'Kotlin',cs:'C#',rb:'Ruby',php:'PHP',ex:'Elixir',exs:'Elixir',dart:'Dart',scala:'Scala',swift:'Swift',c:'C',h:'C',cc:'C++',cpp:'C++',cxx:'C++',hpp:'C++',js:'JavaScript',ts:'TypeScript',lua:'Lua',r:'R',pl:'Perl',sh:'Shell',zig:'Zig',hs:'Haskell',clj:'Clojure',erl:'Erlang',ml:'OCaml',jl:'Julia',m:'Objective-C'};
  const counts=new Map<string,number>();
  for(const f of files){const lang=ext[/\.([^./]+)$/.exec(f)?.[1]?.toLowerCase()??''];if(lang)counts.set(lang,(counts.get(lang)??0)+1);}
  return [...counts].sort((a,b)=>b[1]-a[1])[0]?.[0]??'unknown';
}

const pathCache=new Map<string,boolean>();
export function onPath(name:string):boolean {
  const cached=pathCache.get(name);if(cached!==undefined)return cached;
  const exts=process.platform==='win32'?['.exe','.cmd','.bat','.com']:[''];
  const found=(process.env.PATH??'').split(process.platform==='win32'?';':':').filter(Boolean).some(d=>exts.some(e=>existsSync(join(d,name+e))));
  pathCache.set(name,found);return found;
}

/** Detects the verification toolchain of a repository WITHOUT a root package.json (Node keeps its own path). */
export async function detectToolchain(files:string[],root:string,options:{jobDir?:string;ci?:string[]}={}):Promise<Toolchain|undefined> {
  const rootFiles=new Set(files.filter(f=>!f.includes('/')));
  const c:Ctx={files,root,jobDir:options.jobDir??dirname(root),win:process.platform==='win32',ci:options.ci??[],rootHas:n=>rootFiles.has(n),
    text:async p=>{try{return (await readFile(await safePath(root,p),'utf8')).slice(0,200000);}catch{return '';}},
    probe:argv=>runCommand(argv[0]!,argv.slice(1),root,{timeoutMs:60000,env:cleanEnv()}).then(r=>r.code===0,()=>false),onPath};
  for(const preset of PRESETS){
    if(!preset.detect(c))continue;
    const made=await preset.make(c);
    // A task runner without build/test targets does not settle the language: keep looking (e.g. *.py fallback).
    if(made.problem&&preset.language==='Makefile'&&/no build and test targets/.test(made.problem))continue;
    return {...made,language:made.language??preset.language};
  }
  return undefined;
}

/** Job command overrides: one simple command line each, split on whitespace, never run through a shell. */
export const CommandLine=z.string().trim().min(1).max(500).refine(v=>!/[&|;<>`\r\n]|\$\(/.test(v),'Command lines run without a shell: &&, |, ;, >, <, $( and backticks are not allowed');
export const Commands=z.object({install:CommandLine.optional(),build:CommandLine.optional(),test:CommandLine.optional(),lint:CommandLine.optional()}).strict();
export type Commands=z.infer<typeof Commands>;
export const splitCommand=(line:string)=>line.trim().split(/\s+/);

/** Opening words of the clarification that asks a human for verification commands (answer parsed by parseCommandsAnswer). */
export const COMMANDS_QUESTION='No supported toolchain could be used for this repository';
export function commandsQuestion(language:string,problem?:string,error?:string):string {
  return `${COMMANDS_QUESTION} (detected language: ${language}${problem?`; ${problem}`:''}). ForgeFlow verifies Node.js, Python, Go, Rust, Java/Kotlin (Maven/Gradle), .NET, Ruby, PHP, Elixir, Dart/Flutter, Scala, C/C++ (CMake), Swift and Makefile/justfile/Taskfile projects automatically. Reply with the commands the quality gates should run, as "name: command" pairs separated by semicolons or new lines, for example "install: pip install -r requirements.txt; build: make all; test: make check; lint: make lint". build and test are required; install and lint are optional (lint reuses build). Each command runs from the repository root without a shell, so it must not contain &&, |, ;, >, < or backticks.${error?` Previous answer was rejected: ${error}`:''}`;
}
export function parseCommandsAnswer(answer:string,existing:Commands={}):Commands {
  const out:Record<string,string>={};
  for(const part of answer.split(/[;\n]/).map(s=>s.trim()).filter(Boolean)){
    const m=/^(install|build|test|lint)\s*[:=]\s*(.+)$/i.exec(part);
    if(!m)throw new Error(`Cannot read "${part.slice(0,80)}"; use name: command with name install, build, test or lint`);
    out[m[1]!.toLowerCase()]=m[2]!.trim().replace(/^(['"`])(.*)\1$/,'$2');
  }
  const parsed=Commands.safeParse({...existing,...out});
  if(!parsed.success)throw new Error(parsed.error.issues.map(i=>`${i.path.join('.')}: ${i.message}`).join('; '));
  const merged=parsed.data;
  if(!merged.build||!merged.test)throw new Error('build and test commands are both required');
  return merged;
}

/** Display form of an argv: the job venv python reads as `python`, other job paths as `<job>/...`. */
export function displayCommand(argv:string[],tc?:{venv?:string},jobDir?:string):string {
  const py=tc?.venv?[join(tc.venv,'Scripts','python.exe'),join(tc.venv,'bin','python')]:[];
  return argv.map(a=>py.includes(a)?'python':isAbsolute(a)&&/[\\/]uv(\.exe)?$/i.test(a)?'uv':jobDir?a.split(jobDir).join('<job>'):a).join(' ');
}

/**
 * Applies the detected toolchain (no root package.json) and job command overrides to a base analysis.
 * Node repositories without overrides are returned unchanged. Verification commands appear in `scripts`
 * by name (build/test/lint) as display strings, so script checks and the check tool keep working by name.
 */
export async function withToolchain(base:RepoAnalysis,root:string,overrides?:Commands):Promise<RepoAnalysis> {
  const node=base.manifest!=='{}',jobDir=dirname(root),ci=node?[]:await workflowRuns(base.files,root);
  // No root package.json and manifests in sub-directories (backend/pyproject.toml, web/package.json): one toolchain per project.
  if(!node&&!overrides){const found=await detectProjects(base.files,root,jobDir,ci);if(found)return withProjects(base,root,found);}
  const detected=node?undefined:await detectToolchain(base.files,root,{ci:ci.filter(r=>!r.dir).map(r=>r.run)});
  if(!detected&&!overrides)return base;
  const language=detected?.language??(node?'Node':base.stack.find(s=>s.startsWith('language:'))?.slice(9)??guessLanguage(base.files));
  const tc:RepoToolchain={language,manager:detected?.manager??(node?base.packageManager:'custom'),commands:{},
    ...detected?.install?{install:detected.install}:{},...detected?.testFramework?{testFramework:detected.testFramework}:{},...detected?.venv?{venv:detected.venv}:{},
    ...detected?.okExitCodes?{okExitCodes:detected.okExitCodes as Record<string,number[]>}:{},...detected?.ignore?.length?{ignore:detected.ignore}:{},...detected?.problem?{problem:detected.problem}:{}};
  const notes=[...detected?.notes??[]];
  for(const verb of ['build','test','lint'] as const)if(detected?.commands[verb])tc.commands[verb]=detected.commands[verb]!;
  for(const [name,line] of Object.entries(overrides??{}))if(line){
    if(name==='install')tc.install=[splitCommand(line)];else tc.commands[name]=splitCommand(line);
    notes.push(`${name}: supplied by the job (${line})`);
  }
  if(!node&&tc.commands.build&&!tc.commands.lint){tc.commands.lint=tc.commands.build;notes.push('lint: no lint command; lint reuses build');}
  if(notes.length)tc.notes=notes;
  const scripts:Record<string,string>=node?{...base.scripts}:{};
  for(const [name,argv] of Object.entries(tc.commands))scripts[name]=displayCommand(argv,tc,jobDir);
  const protectedHashes={...base.protectedHashes};
  for(const p of base.files.filter(f=>!isSensitive(f)&&!protectedHashes[f]&&detected?.protectedPatterns?.some(r=>r.test(f)))){
    try{protectedHashes[p]=hash(await readFile(await safePath(root,p)));}catch{/* unreadable: integrity check still guards protected paths */}
  }
  const warnings=base.warnings.filter(w=>!/^(No package\.json|Mandatory \w+ script is absent)/.test(w));
  if(tc.problem)warnings.push(`Toolchain: ${tc.problem}`);
  else if(!node)warnings.push(`Toolchain: ${language} (${tc.manager}); ${Object.entries(scripts).map(([k,v])=>`${k}=${v}`).join('; ')}`);
  for(const required of ['build','test'])if(!scripts[required])warnings.push(`Mandatory ${required} script is absent; job will require clarification`);
  const stack=node?base.stack:[...base.stack.filter(s=>!s.startsWith('language:')),`language:${language}`,...tc.testFramework?[`test-framework:${tc.testFramework}`]:[]];
  if(tc.ignore?.length)await addExcludes(jobDir,tc.ignore);
  return {...base,scripts,stack,warnings,protectedHashes,packageManager:node?base.packageManager:tc.manager,toolchain:tc};
}

/** Merges gitignore patterns into the per-job exclude list next to the worktree (order kept, no duplicates). */
export async function addExcludes(jobDir:string,patterns:string[]):Promise<void> {
  const file=join(jobDir,EXCLUDE_FILE),existing=existsSync(file)?(await readFile(file,'utf8')).split('\n').filter(Boolean):[];
  const merged=[...new Set([...existing,...patterns])];
  if(merged.length!==existing.length||!existsSync(file))await writeFile(file,merged.join('\n')+'\n');
}

const unquote=(v:string)=>v.trim().replace(/^(['"])(.*)\1$/,'$2').trim();
/**
 * `run:` lines of a GitHub Actions workflow with their working directory (step > job defaults > workflow
 * defaults; '' = root). Line-based like parseWorkspaceGlobs: no YAML dependency; multi-line run blocks yield one entry per line.
 */
export function ciRuns(yaml:string):{dir:string;run:string}[] {
  const out:{dir:string;run:string}[]=[],norm=(d:string)=>unquote(d).replace(/^\.(\/|$)/,'').replace(/\/+$/,'');
  let wf:string|undefined,jobDir:string|undefined,inJobs=false,jobIndent=-1,defaults=-1;
  let step:{indent:number;run?:string;dir?:string}|undefined,block:{indent:number;lines:string[]}|undefined;
  const flush=()=>{if(step?.run!==undefined)for(const r of step.run.split('\n').map(x=>x.trim()).filter(x=>x&&!x.startsWith('#')))out.push({dir:norm(step.dir??jobDir??wf??''),run:r});step=undefined;};
  for(const raw of yaml.replace(/^\uFEFF/,'').split(/\r?\n/)){
    if(block){if(!raw.trim()||raw.search(/\S/)>block.indent){block.lines.push(raw.trim());continue;}step!.run=block.lines.join('\n');block=undefined;}
    const line=raw.replace(/(^|\s)#.*$/,'');if(!line.trim())continue;
    const indent=line.search(/\S/);let text=line.trim();
    if(defaults>=0&&indent<=defaults)defaults=-1;
    if(step&&indent<=step.indent&&!(indent===step.indent&&text.startsWith('-')))flush();
    if(indent===0){flush();inJobs=/^jobs\s*:/.test(text);jobIndent=-1;jobDir=undefined;if(/^defaults\s*:/.test(text))defaults=0;continue;}
    if(inJobs&&(jobIndent<0||indent<=jobIndent)){flush();jobIndent=indent;jobDir=undefined;continue;}
    if(/^defaults\s*:\s*$/.test(text)){defaults=indent;continue;}
    if(/^-(\s|$)/.test(text)&&(!step||indent<=step.indent)){flush();step={indent};text=text.slice(1).trim();if(!text)continue;}
    const kv=/^([\w-]+)\s*:\s*(.*)$/.exec(text);if(!kv)continue;
    const key=kv[1]!,value=kv[2]!;
    if(key==='working-directory'){if(defaults>=0){if(inJobs)jobDir=value;else wf=value;}else if(step)step.dir=value;continue;}
    if(key==='run'&&step&&defaults<0){if(/^[|>][-+]?\d*$/.test(value))block={indent,lines:[]};else step.run=unquote(value);}
  }
  if(block&&step)step.run=block.lines.join('\n');
  flush();return out;
}
async function workflowRuns(files:string[],root:string):Promise<{dir:string;run:string}[]> {
  const out:{dir:string;run:string}[]=[];
  for(const p of files.filter(f=>/^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)).slice(0,20)){try{out.push(...ciRuns((await readFile(await safePath(root,p),'utf8')).slice(0,200000)));}catch{/* unreadable workflow: no CI hints */}}
  return out;
}

/** Node project in a sub-directory (or scaffolded by the developer): scripts by name, manager from lockfile or packageManager. */
export async function nodeProject(path:string,files:string[],scaffold=false):Promise<Toolchain> {
  let pkg:{scripts?:Record<string,string>;packageManager?:string;dependencies?:Record<string,string>;devDependencies?:Record<string,string>}={};
  try{pkg=JSON.parse(await readFile(join(path,'package.json'),'utf8')) as typeof pkg;}catch{/* unreadable manifest: no scripts */}
  const scripts=typeof pkg.scripts==='object'&&pkg.scripts?pkg.scripts:{},has=(f:string)=>files.includes(f)||existsSync(join(path,f));
  const pm=has('pnpm-lock.yaml')||pkg.packageManager?.startsWith('pnpm')?'pnpm':has('yarn.lock')||pkg.packageManager?.startsWith('yarn')?'yarn':'npm';
  const lock=has({npm:'package-lock.json',pnpm:'pnpm-lock.yaml',yarn:'yarn.lock'}[pm]);
  // An existing project never gains a lockfile (protected); a scaffolded one owns its lockfile, which follows its package.json.
  const frozen=lock&&!scaffold,install=pm==='npm'?[frozen?'ci':'install','--no-audit','--no-fund',...lock||scaffold?[]:['--package-lock=false']]:pm==='pnpm'?['install',...frozen?['--frozen-lockfile']:scaffold?[]:['--no-lockfile']]:['install',...frozen?['--immutable']:[]];
  const deps={...pkg.dependencies,...pkg.devDependencies},run=(name:string)=>scripts[name]?[pm,'run',name]:undefined;
  const notes=['build','test','lint'].filter(n=>!scripts[n]).map(n=>`${n}: package.json has no "${n}" script`);
  return {language:deps.typescript?'TypeScript':'JavaScript',manager:pm,install:[[pm,...install]],commands:{build:run('build'),test:run('test'),lint:run('lint')},
    testFramework:deps.vitest?'Vitest':deps.jest?'Jest':scripts.test?`${pm} test`:undefined,ignore:['/node_modules/','/dist/','/coverage/','*.tsbuildinfo'],notes};
}
/** Ignore pattern of a project-relative toolchain, anchored to its directory when the pattern is anchored. */
export const anchorIgnore=(dir:string,pattern:string)=>dir&&pattern.startsWith('/')?`/${dir}${pattern}`:pattern;
/** RepoProject from a detected toolchain: commands per verb (main + more); lint reuses build like single-root toolchains. */
export function toProject(name:string,dir:string,t:Toolchain):RepoProject {
  const commands:Record<string,string[][]>={};
  for(const v of ['build','test','lint'] as const){const list=[...t.commands[v]?[t.commands[v]]:[],...t.more?.[v]??[]];if(list.length)commands[v]=list;}
  const notes=[...t.notes??[]];
  if(!commands.lint&&commands.build&&t.manager!=='npm'&&t.manager!=='pnpm'&&t.manager!=='yarn'){commands.lint=commands.build;notes.push('lint: no lint command; lint reuses build');}
  return {name,dir,language:t.language,manager:t.manager,...t.install?{install:t.install}:{},commands,...t.testFramework?{testFramework:t.testFramework}:{},...t.okExitCodes?{okExitCodes:t.okExitCodes as Record<string,number[]>}:{},...notes.length?{notes}:{},...t.problem?{problem:t.problem}:{}};
}

const PROJECT_MANIFEST=/^(pyproject\.toml|setup\.py|setup\.cfg|Pipfile|requirements[^/]*\.txt|package\.json|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|composer\.json|Gemfile|mix\.exs|pubspec\.yaml)$/i;
/** Directory names that never hold a project of their own (dependencies, environments, tests, fixtures, docs, build output). */
export const NOT_PROJECT=/^(node_modules|\.venv|venv|env|tests?|__tests__|specs?|fixtures?|vendor|dist|build|target|docs?|examples?|coverage)$/i;
const ecosystem=(file:string)=>file==='package.json'?'node':/^Cargo\.toml$/i.test(file)?'rust':/^(pyproject\.toml|setup\.(py|cfg)|Pipfile|requirements[^/]*\.txt)$/i.test(file)?'python':/^(pom\.xml|build\.gradle)/i.test(file)?'jvm':file.toLowerCase();
/**
 * Projects of a repository without a root package.json: the root (when it has its own manifest) and first/second-level
 * directories with a manifest of another ecosystem than the root's (same-ecosystem sub-modules belong to the root build).
 * undefined when there is no sub-directory project (single-root toolchains keep their own path).
 */
export async function detectProjects(files:string[],root:string,jobDir=dirname(root),ci:{dir:string;run:string}[]=[]):Promise<{projects:RepoProject[];ignore:string[];patterns:RegExp[]}|undefined> {
  const rootEco=new Set(files.filter(f=>!f.includes('/')&&PROJECT_MANIFEST.test(f)).map(ecosystem)),dirs=new Map<string,Set<string>>();
  for(const f of files){
    const parts=f.split('/');
    if(parts.length<2||parts.length>3||!PROJECT_MANIFEST.test(parts.at(-1)!)||parts.slice(0,-1).some(p=>NOT_PROJECT.test(p)||p.startsWith('.')))continue;
    const dir=parts.slice(0,-1).join('/');if(!dirs.has(dir))dirs.set(dir,new Set());dirs.get(dir)!.add(ecosystem(parts.at(-1)!));
  }
  const subs=[...dirs].filter(([dir,eco])=>!(dir.includes('/')&&dirs.has(dir.split('/')[0]!))&&[...eco].some(e=>!rootEco.has(e))).map(([dir])=>dir).sort();
  if(!subs.length)return undefined;
  const projects:RepoProject[]=[],ignore:string[]=[],patterns:RegExp[]=[];
  for(const dir of [...rootEco.size?['']:[],...subs]){
    const prefix=dir?`${dir}/`:'',own=files.filter(f=>f.startsWith(prefix)&&!subs.some(x=>x!==dir&&f.startsWith(`${x}/`))).map(f=>f.slice(prefix.length));
    const name=dir?dir.replaceAll('/','-'):'root',path=dir?join(root,...dir.split('/')):root;
    const made=own.includes('package.json')?await nodeProject(path,own):await detectToolchain(own,path,{jobDir:join(jobDir,'projects',name),ci:ci.filter(r=>r.dir===dir).map(r=>r.run)});
    if(!made)continue;
    projects.push(toProject(name,dir,made));ignore.push(...(made.ignore??[]).map(p=>anchorIgnore(dir,p)));patterns.push(...made.protectedPatterns??[]);
  }
  return projects.length?{projects,ignore,patterns}:undefined;
}
async function withProjects(base:RepoAnalysis,root:string,found:{projects:RepoProject[];ignore:string[];patterns:RegExp[]}):Promise<RepoAnalysis> {
  const {projects}=found,jobDir=dirname(root),scripts:Record<string,string>={};
  for(const v of ['build','test','lint']){
    const parts=projects.filter(p=>p.commands[v]?.length).map(p=>{const line=p.commands[v]!.map(a=>displayCommand(a,undefined,jobDir)).join(' && ');scripts[`${p.name}:${v}`]=`(in ${p.dir||'.'}) ${line}`;return `${p.name}: ${line}`;});
    if(parts.length)scripts[v]=`every project: ${parts.join(' | ')}`;
  }
  const languages=[...new Set(projects.map(p=>p.language))],usable=projects.filter(p=>!p.problem);
  const tc:RepoToolchain={language:languages.join(' + '),manager:'projects',commands:{},...found.ignore.length?{ignore:[...new Set(found.ignore)]}:{},
    notes:projects.flatMap(p=>(p.notes??[]).map(n=>`${p.name}: ${n}`)),...usable.length?{}:{problem:projects.map(p=>`${p.name}: ${p.problem}`).join('; ')}};
  const protectedHashes={...base.protectedHashes};
  for(const p of base.files.filter(f=>!isSensitive(f)&&!protectedHashes[f]&&found.patterns.some(r=>r.test(f)))){
    try{protectedHashes[p]=hash(await readFile(await safePath(root,p)));}catch{/* unreadable: integrity check still guards protected paths */}
  }
  const warnings=base.warnings.filter(w=>!/^(No package\.json|Mandatory \w+ script is absent)/.test(w));
  for(const p of projects)warnings.push(`Project ${p.name} (${p.dir||'.'}): ${p.language} (${p.manager})${p.problem?`; problem: ${p.problem}`:`; ${Object.keys(p.commands).map(v=>`${p.name}:${v}`).join(', ')}`}`);
  for(const required of ['build','test'])if(!scripts[required])warnings.push(`Mandatory ${required} script is absent; job will require clarification`);
  const stack=[...base.stack.filter(s=>!s.startsWith('language:')),...languages.map(l=>`language:${l}`),...projects.map(p=>`project:${p.name}=${p.dir||'.'} ${p.language}/${p.manager}${p.testFramework?` (${p.testFramework})`:''}`)];
  if(tc.ignore?.length)await addExcludes(jobDir,tc.ignore);
  return {...base,scripts,stack,warnings,protectedHashes,packageManager:'projects',toolchain:tc,projects};
}
