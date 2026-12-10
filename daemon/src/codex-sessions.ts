import { readdir, stat } from 'node:fs/promises';
import { agentHome } from './config.js';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readHead, readTail } from './file-slice.js';
import { debug } from './log.js';

/**
 * Resumable Codex sessions, read from Codex's own store.
 *
 * A separate file from the Claude reader because they agree on nothing. Codex writes one
 * `rollout-*.jsonl` per session under `~/.codex/sessions/YYYY/MM/DD/`, and the first record is a
 * `session_meta` carrying both the id and the directory the session ran in. That is better than
 * the Claude store, which encodes the directory into a folder name lossily: here the directory
 * is stated, so nothing has to be guessed.
 *
 * They also resume differently, which is the defect this exists to fix. Codex takes a `resume`
 * **subcommand**, not a `--resume` flag, so every attempt was `codex --resume <id>`, which Codex
 * rejects. That is what "resume gives an error, at least for codex" was.
 *
 * As with the Claude reader: this is somebody else's undocumented format, so every failure is
 * "offer nothing" rather than an error.
 */

export interface CodexSession {
  sessionId: string;
  cwd: string;
  modifiedAt: number;
  summary?: string;
  /** The rollout file this was read from, whose name holds a timestamp rather than the id. */
  path?: string;
}

// The same home as the rest of the installation, so a test run cannot see anybody's work.
const DEFAULT_STORE = join(agentHome, '.codex', 'sessions');

/** Enough for the meta record and the first turn or two. These files reach megabytes. */
const HEAD_BYTES = 96 * 1024;
const SUMMARY_BYTES = 256 * 1024;
const INDEX_BYTES = 512 * 1024;

function label(text: unknown, id: string): string | undefined {
  if (typeof text !== 'string') return undefined;
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean && clean !== id ? clean.slice(0, 100) : undefined;
}

function records(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === 'object') out.push(value as Record<string, unknown>);
    } catch {
      // An append can be incomplete when the launcher reads it.
    }
  }
  return out;
}

/** The append-only name index can be newer than the title in the state database. */
async function indexedTitles(home: string): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  try {
    for (const row of records(await readTail(join(home, 'session_index.jsonl'), INDEX_BYTES))) {
      const id = row['id'];
      if (typeof id !== 'string') continue;
      const title = label(row['thread_name'], id);
      if (title) titles.set(id, title);
    }
  } catch {
    // Older Codex stores can be missing the index.
  }
  return titles;
}

async function addStateTitles(
  home: string,
  wanted: readonly string[],
  titles: Map<string, string>,
): Promise<void> {
  if (wanted.length === 0) return;
  try {
    const latest = (await readdir(home))
      .filter((name) => /^state_\d+\.sqlite$/.test(name))
      .sort((a, b) => Number(b.split(/[_.]/)[1]) - Number(a.split(/[_.]/)[1]))[0];
    if (!latest) return;
    const db = new DatabaseSync(join(home, latest), { readOnly: true });
    try {
      const lookup = db.prepare('SELECT substr(title, 1, 2048) AS title FROM threads WHERE id = ?');
      for (const id of wanted) {
        const title = label(lookup.get(id)?.['title'], id);
        if (title) titles.set(id, title);
      }
    } finally {
      db.close();
    }
  } catch {
    // A missing or incompatible state database still leaves the rollout preview.
  }
}

/**
 * Rollout files, newest first, without walking the whole tree.
 *
 * The store is nested by year, month and day, and the names sort chronologically at every level,
 * so descending the newest directories first reaches the newest sessions after reading a handful
 * of small directories rather than every day the store has ever held.
 */
async function newestFiles(store: string, want: number): Promise<{ path: string; at: number }[]> {
  const found: { path: string; at: number }[] = [];

  const descend = async (dir: string, depth: number): Promise<void> => {
    if (found.length >= want) return;
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    // Newest first at every level, which is what lets this stop early.
    names.sort((a, b) => b.localeCompare(a));
    for (const name of names) {
      if (found.length >= want) return;
      const full = join(dir, name);
      if (depth < 3) {
        await descend(full, depth + 1);
        continue;
      }
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
      try {
        const info = await stat(full);
        if (info.isFile() && info.size > 0) found.push({ path: full, at: info.mtimeMs });
      } catch {
        /* vanished between listing and stat, which is normal for a live store */
      }
    }
  };

  await descend(store, 0);
  return found;
}

/**
 * What the meta record says: the id to resume, and the directory it belongs to.
 *
 * Both, or nothing. A rollout with no id cannot be resumed, and one with no directory would
 * have to be resumed somewhere guessed, which for an agent is a different conversation.
 */
function metaFrom(head: string): { sessionId: string; cwd: string } | null {
  for (const line of head.split('\n')) {
    if (!line.startsWith('{')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const record = parsed as Record<string, unknown>;
    if (record['type'] !== 'session_meta') continue;
    const payload = record['payload'];
    if (typeof payload !== 'object' || payload === null) return null;
    const meta = payload as Record<string, unknown>;
    const sessionId = meta['session_id'] ?? meta['id'];
    const cwd = meta['cwd'];
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    if (typeof cwd !== 'string' || cwd === '') return null;
    return { sessionId, cwd };
  }
  return null;
}

/**
 * A label, from the first thing the person actually typed.
 *
 * Skipped: the developer turn, which is instructions the harness injected, and anything that
 * opens with a tag, which is context rather than a request. Both are long and neither says
 * anything about what the session was for.
 */
function summaryFrom(head: string, id: string): string | undefined {
  for (const record of records(head)) {
    const payload = record['payload'];
    if (typeof payload !== 'object' || payload === null) continue;
    const message = payload as Record<string, unknown>;
    if (message['type'] === 'user_message') {
      const text = message['message'];
      if (typeof text !== 'string') continue;
      const summary = label(
        text.replace(/^\s*<environment_context>[\s\S]*?<\/environment_context>\s*/u, ''),
        id,
      );
      if (summary && !summary.startsWith('<')) return summary;
      continue;
    }
    if (message['type'] !== 'message' || message['role'] !== 'user') continue;
    const content = message['content'];
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part !== 'object' || part === null) continue;
      const summary = label((part as Record<string, unknown>)['text'], id);
      if (summary && !summary.startsWith('<') && !summary.startsWith('#')) return summary;
    }
  }
  return undefined;
}

/** Codex sessions that could be resumed, newest first. Never throws. */
export async function listCodexResumable(options?: {
  cwd?: string;
  limit?: number;
  store?: string;
}): Promise<CodexSession[]> {
  const limit = options?.limit ?? 10;
  const store = options?.store ?? DEFAULT_STORE;
  // More than are wanted, because some will be filtered out: a rollout with no meta record, and
  // one whose directory has since been deleted.
  const files = await newestFiles(store, limit * 3);
  const out: CodexSession[] = [];
  /*
   * One row per conversation, not one per rollout file.
   *
   * Resuming writes a new rollout that records the same conversation id, so a conversation picked
   * up before was offered again beside itself, every row resuming the same thing. Seen on a real
   * store as two rows a few minutes apart. The files are walked newest first, so the first one
   * seen is the one to keep. The same fault was fixed for the other agent's store.
   */
  const seen = new Set<string>();

  for (const file of files) {
    if (out.length >= limit) break;
    let head: string;
    try {
      head = await readHead(file.path, HEAD_BYTES);
    } catch {
      debug('codex-sessions.unreadable', { path: file.path });
      continue;
    }
    const meta = metaFrom(head);
    if (!meta) continue;
    if (options?.cwd && meta.cwd !== options.cwd) continue;
    if (seen.has(meta.sessionId)) continue;
    seen.add(meta.sessionId);

    const session: CodexSession = {
      sessionId: meta.sessionId,
      cwd: meta.cwd,
      modifiedAt: file.at,
      // Carried, because a rollout's name holds a timestamp rather than the session id: this
      // path cannot be worked out again from what a row shows.
      path: file.path,
    };
    out.push(session);
  }

  const home = dirname(store);
  const titles = await indexedTitles(home);
  await addStateTitles(
    home,
    out.map(({ sessionId }) => sessionId).filter((id) => !titles.has(id)),
    titles,
  );
  for (const session of out) {
    const { sessionId, path, cwd } = session;
    let summary = titles.get(sessionId);
    if (!summary && path) {
      try {
        summary = summaryFrom(await readHead(path, SUMMARY_BYTES), sessionId);
      } catch {
        // A rollout can disappear before its preview is read.
      }
    }
    session.summary = summary ?? (basename(cwd) || cwd);
  }

  out.sort((a, b) => b.modifiedAt - a.modifiedAt);
  return out;
}
