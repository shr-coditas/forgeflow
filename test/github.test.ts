import test from 'node:test';
import assert from 'node:assert/strict';
import { GithubClient, IssueWatcher, gitAuthArgs, issueRequirement, parseRepoSlug, type GithubIssue, type IssueSource } from '../src/github.js';

test('parseRepoSlug accepts GitHub https, .git, ssh, git@ and credentialed URLs', () => {
  assert.equal(parseRepoSlug('https://github.com/octo/repo'), 'octo/repo');
  assert.equal(parseRepoSlug('https://github.com/octo/repo.git'), 'octo/repo');
  assert.equal(parseRepoSlug('https://github.com/octo/repo/'), 'octo/repo');
  assert.equal(parseRepoSlug('  https://github.com/octo/my.repo.git  '), 'octo/my.repo');
  assert.equal(parseRepoSlug('ssh://git@github.com/octo/repo'), 'octo/repo');
  assert.equal(parseRepoSlug('ssh://git@github.com:22/octo/repo.git'), 'octo/repo');
  assert.equal(parseRepoSlug('git@github.com:octo/repo.git'), 'octo/repo');
  assert.equal(parseRepoSlug('https://user:ghp_token123@github.com/octo/repo.git'), 'octo/repo');
  assert.equal(parseRepoSlug('HTTPS://GitHub.com/Octo/Repo'), 'Octo/Repo');
});

test('parseRepoSlug rejects non-GitHub and malformed URLs', () => {
  for (const url of [
    'https://gitlab.com/octo/repo', 'https://github.com.evil.test/octo/repo', 'https://evil.test/github.com/octo/repo',
    'git@gitlab.com:octo/repo.git', 'https://github.com/octo', 'https://github.com/octo/repo/tree/main',
    'https://github.com/../repo', 'https://github.com/octo/..', 'file:///github.com/octo/repo', 'octo/repo', '',
  ]) assert.equal(parseRepoSlug(url), undefined, url);
});

test('gitAuthArgs: no token gives no args; token travels base64-encoded in a scoped header', () => {
  assert.deepEqual(gitAuthArgs(), []);
  assert.deepEqual(gitAuthArgs(''), []);
  const token = 'ghp_SuperSecretToken123';
  const args = gitAuthArgs(token);
  assert.equal(args.length, 2);
  assert.equal(args[0], '-c');
  assert.ok(args[1]!.startsWith('http.https://github.com/.extraheader=AUTHORIZATION: basic '));
  assert.ok(!args.join(' ').includes(token));
  const encoded = args[1]!.split('basic ')[1]!;
  assert.equal(Buffer.from(encoded, 'base64').toString(), `x-access-token:${token}`);
});

test('issueRequirement formats title, trimmed body and closing line', () => {
  assert.equal(issueRequirement({ number: 12, title: 'Add login', body: '\n  Users need login.  \n' }),
    'GitHub issue #12: Add login\n\nUsers need login.\n\nClose #12 when delivered.');
  assert.equal(issueRequirement({ number: 3, title: 'Empty', body: '' }), 'GitHub issue #3: Empty\n\n\n\nClose #3 when delivered.');
});

test('issueRequirement clips bodies over 20000 chars', () => {
  const req = issueRequirement({ number: 1, title: 't', body: 'x'.repeat(20000) + 'OVERFLOW' });
  assert.ok(req.includes('x'.repeat(20000) + '\n[...truncated]'));
  assert.ok(!req.includes('OVERFLOW'));
  const exact = issueRequirement({ number: 1, title: 't', body: 'y'.repeat(20000) });
  assert.ok(!exact.includes('[...truncated]'));
});

const issue = (n: number): GithubIssue => ({ number: n, title: `Issue ${n}`, body: '', url: `https://github.com/o/r/issues/${n}`, createdAt: '', labels: [] });
class FakeSource implements IssueSource {
  constructor(public issues: GithubIssue[]) {}
  calls = 0;
  async openIssues() { this.calls++; return this.issues; }
}

test('IssueWatcher.pollOnce hands only unseen issues to onIssue in ascending order', async () => {
  const handled: number[] = [];
  const source = new FakeSource([issue(9), issue(2), issue(5)]);
  const w = new IssueWatcher(source, [2], 60000, async i => { handled.push(i.number); }, () => {});
  assert.deepEqual(w.seen, [2]);
  assert.equal(await w.pollOnce(), 2);
  assert.deepEqual(handled, [5, 9]);
  assert.deepEqual(w.seen, [2, 5, 9]);
  assert.equal(await w.pollOnce(), 0);
  assert.deepEqual(handled, [5, 9]);
  source.issues = [...source.issues, issue(11)];
  assert.equal(await w.pollOnce(), 1);
  assert.deepEqual(w.seen, [2, 5, 9, 11]);
});

test('IssueWatcher leaves an issue unseen when onIssue fails so it is retried', async () => {
  const handled: number[] = []; let fail = true;
  const w = new IssueWatcher(new FakeSource([issue(1), issue(2), issue(3)]), [], 60000, async i => {
    if (i.number === 2 && fail) throw new Error('boom');
    handled.push(i.number);
  }, () => {});
  await assert.rejects(w.pollOnce(), /boom/);
  assert.deepEqual(handled, [1]);
  assert.deepEqual(w.seen, [1]);
  fail = false;
  assert.equal(await w.pollOnce(), 2);
  assert.deepEqual(handled, [1, 2, 3]);
  assert.deepEqual(w.seen, [1, 2, 3]);
});

test('IssueWatcher does not run overlapping polls', async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const source = new FakeSource([issue(1)]);
  const w = new IssueWatcher(source, [], 60000, async () => { await gate; }, () => {});
  const first = w.pollOnce();
  assert.equal(await w.pollOnce(), 0);
  release();
  assert.equal(await first, 1);
  assert.equal(source.calls, 1);
});

type Call = { url: string; headers: Record<string, string> };
function stubFetch(responses: Response[]): { calls: Call[]; restore: () => void } {
  const original = globalThis.fetch; const calls: Call[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
    const r = responses.shift(); if (!r) throw new Error('unexpected fetch');
    return r;
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}
const page = (items: unknown[], next?: string) => new Response(JSON.stringify(items), { status: 200, headers: next ? { link: `<${next}>; rel="next"` } : {} });

test('GithubClient never follows next links off api.github.com (token not leaked)', async () => {
  for (const next of ['https://evil.test/repos/o/r/issues?page=2', 'https://api.github.com.evil.test/x', 'http://api.github.com/repos/o/r/issues?page=2']) {
    const stub = stubFetch([page([{ number: 1, title: 'a' }], next), page([{ number: 2, title: 'b' }])]);
    try {
      const issues = await new GithubClient('o/r', 'tok_secret_value').openIssues();
      assert.deepEqual(issues.map(i => i.number), [1]);
      assert.equal(stub.calls.length, 1, next);
      assert.ok(stub.calls.every(c => new URL(c.url).host === 'api.github.com'));
    } finally { stub.restore(); }
  }
});

test('GithubClient follows api.github.com next links with the token, filters PRs and sorts', async () => {
  const stub = stubFetch([
    page([{ number: 7, title: 'seven', labels: [{ name: 'bug' }, 'x'], html_url: 'u7', body: 'b' }, { number: 3, title: 'pr', pull_request: {} }], 'https://api.github.com/repos/o/r/issues?page=2'),
    page([{ number: 4, title: 'four', body: null }]),
  ]);
  try {
    const issues = await new GithubClient('o/r', 'tok_secret_value').openIssues();
    assert.deepEqual(issues.map(i => i.number), [4, 7]);
    assert.deepEqual(issues[1]!.labels, ['bug', 'x']);
    assert.equal(issues[0]!.body, '');
    assert.equal(stub.calls.length, 2);
    assert.ok(stub.calls.every(c => c.headers.Authorization === 'Bearer tok_secret_value'));
  } finally { stub.restore(); }
});

test('GithubClient sends no Authorization without a token and redacts the token from errors', async () => {
  let stub = stubFetch([page([])]);
  try {
    await new GithubClient('o/r', undefined).openIssues();
    assert.equal(stub.calls[0]!.headers.Authorization, undefined);
  } finally { stub.restore(); }
  stub = stubFetch([new Response('bad credentials tok_secret_value', { status: 401 })]);
  try {
    await assert.rejects(new GithubClient('o/r', 'tok_secret_value').openIssues(), (e: Error) => /HTTP 401/.test(e.message) && !e.message.includes('tok_secret_value'));
  } finally { stub.restore(); }
});

test('GithubClient rejects invalid slugs', () => {
  assert.throws(() => new GithubClient('o/r/x', undefined), /Invalid GitHub repository slug/);
  assert.throws(() => new GithubClient('https://github.com/o/r', undefined), /Invalid GitHub repository slug/);
});

test('GithubClient rejects dot-segment slugs like parseRepoSlug does', () => {
  assert.throws(() => new GithubClient('../evil', undefined), /Invalid/);
  assert.throws(() => new GithubClient('o/..', undefined), /Invalid/);
});
