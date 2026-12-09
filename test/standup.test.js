'use strict';
// Standup: a fake `claude -p` writes the list from the diary text it is given on stdin.
const fx = require('./fixture');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const fake = path.join(fx.root, 'fake-claude-standup');
const seen = path.join(fx.root, 'standup-seen.json');
fs.writeFileSync(
  fake,
  `#!${process.execPath}
const args = process.argv.slice(2);
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args, input }));
  if (input.includes('BROKEN')) { console.log(JSON.stringify({ type: 'result', is_error: true, result: 'Please run /login' })); process.exit(1); }
  console.log(JSON.stringify({ type: 'result', is_error: false, result: 'Here you go:\\n1. Fixed TB-1 search\\n2) Opened acme/app#7' }));
});
`
);
fs.chmodSync(fake, 0o755);
process.env.TASKBOARD_CLAUDE_BIN = fake;

const diary = require('../src/diary');
const standup = require('../src/standup');

after(() => fx.cleanup());

async function until(fn, ms = 5000) {
  const t = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('clean keeps only the numbered list, renumbered', () => {
  assert.equal(standup.clean('Sure!\n1. A\n3) B\nThanks'), '1. A\n2. B');
  assert.equal(standup.clean('no list here'), 'no list here');
});

test('parseJira reads claude mcp list', () => {
  assert.deepEqual(standup.parseJira('claude.ai Atlassian: https://x - ✔ Connected\nplugin:p:atlassian: https://x (HTTP) - ! Needs authentication'), { state: 'connected', name: 'claude.ai Atlassian' });
  assert.equal(standup.parseJira('plugin:p:atlassian: https://x (HTTP) - ! Needs authentication').state, 'needs-auth');
  assert.equal(standup.parseJira('claude.ai Slack: https://x - ✔ Connected').state, 'none');
});

test('generate sends the day to claude with no tools and saves the list', async () => {
  const real = diary.markdown;
  diary.markdown = () => '# Today\n## 10:00 Fix search · TB-1\n- 10:01 done: fixed it';
  try {
    const before = standup.rev();
    const s = standup.generate('2026-12-09', '', { sessions: [], cards: [] });
    assert.equal(s.running, true);
    const got = await until(() => (!standup.get('2026-12-09', '').running && standup.get('2026-12-09', '')));
    assert.equal(got.error, '');
    assert.equal(got.text, '1. Fixed TB-1 search\n2. Opened acme/app#7');
    assert.ok(standup.rev() > before);
    const { args, input } = JSON.parse(fs.readFileSync(seen, 'utf8'));
    assert.ok(input.includes('fixed it'));
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.ok(args.includes('--strict-mcp-config'));
    assert.ok(args.includes('--no-session-persistence'));
    // kept across a restart
    standup._reset();
    assert.equal(standup.get('2026-12-09', '').text, got.text);

    // a failure keeps the last good list and says what went wrong
    diary.markdown = () => '# Today\n## 11:00 x\nBROKEN';
    standup.generate('2026-12-09', '', { sessions: [], cards: [] });
    const bad = await until(() => (!standup.get('2026-12-09', '').running && standup.get('2026-12-09', '')));
    assert.match(bad.error, /login/);
    assert.equal(bad.text, got.text);
  } finally {
    diary.markdown = real;
  }
});

test('an empty day is refused', () => {
  const real = diary.markdown;
  diary.markdown = () => 'Nothing recorded between 2026-12-08 and 2026-12-08.';
  try {
    assert.throws(() => standup.generate('2026-12-08', '', { sessions: [], cards: [] }), /Nothing is recorded/);
  } finally {
    diary.markdown = real;
  }
});

test('the Jira brief carries the standup and asks before changing anything', () => {
  const b = standup.jiraBrief('2026-12-09', '', '1. Fixed TB-1');
  assert.ok(b.includes('1. Fixed TB-1'));
  assert.match(b, /active sprint/);
  assert.match(b, /until I approve/);
});
