'use strict';
// Standup: a short numbered list of one day's work, written by Claude from the
// diary. It runs `claude -p` on this Mac's Claude login (like workflows), with no
// tools and no MCP servers, so it only ever sees the diary text it is given.
//
// The last standup per day (and project filter) is kept in diary/standups.json.
// "Sync with Jira" does not run here: it opens a new Claude session whose prompt
// box holds the standup, so the user sees and approves every change to Jira.
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const P = require('./paths');
const diary = require('./diary');
const workflows = require('./workflows');

const FILE = path.join(P.DIARY_DIR, 'standups.json');
const MAX_INPUT = 120000; // characters of diary sent to Claude
const TIMEOUT = 3 * 60e3;
const KEPT = 60; // days kept in the file

let rev = 0; // goes up when a standup starts, finishes or fails
let saved = null; // key -> { text, at, error }
const running = new Map(); // key -> child
let onChange = () => {};

const keyOf = (day, project) => `${day}|${project || ''}`;

function load() {
  if (saved) return saved;
  try {
    saved = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {};
  } catch (_) {
    saved = {};
  }
  return saved;
}

function save() {
  const keys = Object.keys(saved).sort().slice(-KEPT);
  const out = {};
  for (const k of keys) out[k] = saved[k];
  saved = out;
  try {
    fs.mkdirSync(P.DIARY_DIR, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(out, null, 1));
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (_) {}
}

function changed() {
  rev++;
  onChange();
}

/** What the Diary page shows for a day: the standup, whether one is being written, and the last error. */
function get(day, project) {
  const key = keyOf(day, project);
  const s = load()[key] || {};
  return { text: s.text || '', at: s.at || 0, error: s.error || '', running: running.has(key) };
}

const SYSTEM = [
  'You write a daily standup update from one day of a developer\'s work diary.',
  'The diary lists Claude sessions: what the developer asked, steps done, commits, pull requests and Claude\'s recaps.',
  'Reply with only a numbered list ("1. ..."), nothing before or after it: no heading, no greeting, no summary line.',
  'Rules:',
  '- 3 to 7 items, ordered by importance. Fewer when the day was small.',
  '- One line each, at most about 15 words, plain words, past tense ("Fixed", "Added", "Reviewed"). The outcome, not the steps.',
  '- One item per piece of work: merge the sessions, steps and commits that belong to the same task.',
  '- Start an item with one key when the diary shows one: the ticket key (MRK-123) if there is one, else the card key (TB-12). Name a PR as repo#number.',
  '- Be accurate: only what the diary shows happened. Never invent results, numbers or ticket keys. If something was started but not finished, say "Started" or "In progress".',
  '- Leave out setup, chit-chat, questions with no outcome and the standup itself. Never mention the diary, sessions or Claude.',
  '- If the diary shows something blocked or waiting on someone, make it the last item, starting with "Blocked:".',
].join('\n');

/** Write the standup for a day. Returns at once; the page hears when it is done. */
function generate(day, project, state) {
  if (!diary.isDay(day)) throw new Error('Pick a day first.');
  const key = keyOf(day, project);
  if (running.has(key)) return get(day, project);
  const bin = workflows.findClaude();
  if (!bin) throw new Error('The claude command was not found. Install Claude Code, then try again.');
  let text = diary.markdown({ day, project }, state);
  // a day's sessions are "## " headings; with none and no note there is nothing to report
  if (!/^## /m.test(text) && !/^Note: /m.test(text)) throw new Error('Nothing is recorded on this day, so there is nothing to report.');
  if (text.length > MAX_INPUT) text = text.slice(0, MAX_INPUT) + '\n…(cut here)';
  const args = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--system-prompt', SYSTEM];
  const model = process.env.TASKBOARD_STANDUP_MODEL === undefined ? 'sonnet' : process.env.TASKBOARD_STANDUP_MODEL;
  if (model) args.push('--model', model);
  fs.mkdirSync(P.DATA_DIR, { recursive: true }); // its cwd: a folder with no project in it
  const child = spawn(bin, args, { cwd: P.DATA_DIR, env: workflows.runEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  running.set(key, child);
  changed();
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => {
    if (err.length < 4000) err += c;
  });
  const timer = setTimeout(() => child.kill('SIGTERM'), TIMEOUT);
  timer.unref();
  let done = false;
  const finish = (code, spawnErr) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    running.delete(key);
    let result = '';
    let error = '';
    try {
      const j = JSON.parse(out.trim().split('\n').pop());
      if (j.is_error) error = String(j.result || 'Claude could not write it.');
      else result = String(j.result || '');
    } catch (_) {
      error = spawnErr ? spawnErr.message : (err || out).trim().slice(0, 400) || `Claude exited with code ${code}.`;
    }
    result = clean(result);
    if (!error && !result) error = 'Claude gave an empty answer.';
    load();
    const prev = saved[key] || {};
    saved[key] = error ? { ...prev, error: error.slice(0, 400) } : { text: result, at: Date.now() };
    save();
    changed();
  };
  child.on('error', (e) => finish(null, e));
  child.on('close', (code) => finish(code, null));
  child.stdin.end(`Today's diary (${day}${project ? `, project ${project}` : ''}):\n\n${text}\n\nWrite the standup update now.`);
  return get(day, project);
}

/** Keep the numbered list only, numbered 1..n. */
function clean(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const items = lines.filter((l) => /^\d+[.)]\s+/.test(l)).map((l) => l.replace(/^\d+[.)]\s+/, ''));
  if (!items.length) return lines.join('\n');
  return items.map((x, i) => `${i + 1}. ${x}`).join('\n');
}

// ---------- Jira ----------

let jiraCache = { at: 0, state: 'unknown', name: '', checking: false };

/**
 * Whether a Jira (Atlassian) MCP server is connected for Claude Code: read from
 * `claude mcp list`, at most every ten minutes, in the background.
 * state: connected | needs-auth | none | unknown (not checked yet).
 */
function jira() {
  const fresh = Date.now() - jiraCache.at < 10 * 60e3;
  if (!fresh && !jiraCache.checking) checkJira();
  return { state: jiraCache.state, name: jiraCache.name };
}

function checkJira() {
  const bin = workflows.findClaude();
  if (!bin) {
    jiraCache = { at: Date.now(), state: 'none', name: '', checking: false };
    return;
  }
  jiraCache.checking = true;
  execFile(bin, ['mcp', 'list'], { env: workflows.runEnv(), timeout: 60e3, cwd: P.DATA_DIR }, (e, stdout) => {
    const prev = jiraCache.state;
    jiraCache = { ...jiraCache, at: Date.now(), checking: false, ...parseJira(String(stdout || '')) };
    if (e && !stdout) jiraCache.state = 'unknown';
    if (jiraCache.state !== prev) changed();
  });
}

function parseJira(text) {
  const lines = text.split('\n').filter((l) => /atlassian|jira/i.test(l));
  const ok = lines.find((l) => /✔|✓|connected/i.test(l) && !/needs auth|failed|not configured/i.test(l));
  if (ok) return { state: 'connected', name: ok.split(':')[0].trim() };
  if (lines.length) return { state: 'needs-auth', name: lines[0].split(':')[0].trim() };
  return { state: 'none', name: '' };
}

/** The prompt for the session that syncs a day's standup with the current Jira sprint. */
function jiraBrief(day, project, text) {
  return [
    `Sync my standup for ${day}${project ? ` (project ${project})` : ''} with Jira, using the connected Atlassian/Jira tools.`,
    '',
    'My standup:',
    text,
    '',
    'Steps:',
    '1. Find the active sprint of my Jira board (if I have more than one board, ask me which). List the sprint issues assigned to me.',
    '2. Match each standup item to an issue (by key first, then by summary). Read the diary for that day with board_diary if an item is unclear.',
    '3. Show me one short table of proposed changes: issue, change (move to status / add comment / create new task in the sprint), and why. Leave out items that already match Jira.',
    '4. Change nothing in Jira until I approve. Then apply only what I approved and report the result with links.',
    'If no Jira tools are connected, say so and stop.',
  ].join('\n');
}

module.exports = { get, generate, jira, jiraBrief, clean, parseJira, SYSTEM, rev: () => rev, onChange: (fn) => (onChange = fn), _reset: () => ((saved = null), running.clear()) };
