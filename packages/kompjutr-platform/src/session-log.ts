/**
 * `session.log` as rows rather than a file in the workspace.
 *
 * The workspace filesystem is itself SQLite, so appending a log line means
 * reading the file's length and writing a range through it, where a bound
 * INSERT is one statement. The session log is the great majority of the write
 * operations a turn makes, so the file shape is what a turn spends its I/O on.
 *
 * Clustered on `(session_id, seq)` `WITHOUT ROWID`: one session's lines are
 * contiguous and a tail read is a seek down the key rather than a scan.
 */

import type { SessionLogPage, SessionLogStore } from '@roj-ai/sdk/platform'
import type { SqlDatabase } from '@kompjutr/do'

const LOG_TABLE = 'roj_session_log'
/** Sessions that keep their log. Beyond that the ones written longest ago lose it, so ended sessions do not fill the database. */
const MAX_SESSIONS = 50

/** When a line was written; 0 when it does not say, so its session goes first. */
function lineTime(line: string): number {
	try {
		const entry: unknown = JSON.parse(line)
		if (typeof entry !== 'object' || entry === null || !('timestamp' in entry) || typeof entry.timestamp !== 'string') return 0
		return Date.parse(entry.timestamp) || 0
	} catch {
		return 0
	}
}

export class KompjutrSessionLog implements SessionLogStore {
	/** Next seq per session, so an append does not re-derive MAX(seq) per line. */
	readonly #nextSeq = new Map<string, number>()
	/** Sessions whose log was dropped and that have not logged since. */
	readonly #dropped = new Set<string>()

	constructor(private readonly db: SqlDatabase) {
		this.db.run(
			`CREATE TABLE IF NOT EXISTS ${LOG_TABLE} (
				session_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				line TEXT NOT NULL,
				PRIMARY KEY (session_id, seq)
			) WITHOUT ROWID`,
		)
	}

	append(sessionId: string, line: string): void {
		try {
			const seq = this.#claimSeq(sessionId)
			this.db.run(`INSERT INTO ${LOG_TABLE} (session_id, seq, line) VALUES (?, ?, ?)`, sessionId, seq, line)
		} catch {
			// A dropped line must never fail the caller — nothing awaits logging, and
			// the file logger swallows a failed append for the same reason. The cached
			// seq goes with it: if this collided, keeping it would collide forever.
			this.#nextSeq.delete(sessionId)
		}
	}

	async read(sessionId: string, since: number): Promise<SessionLogPage> {
		const rows = this.db.all<{ seq: number; line: string }>(
			`SELECT seq, line FROM ${LOG_TABLE} WHERE session_id = ? AND seq > ? ORDER BY seq`,
			sessionId,
			since,
		)

		const last = rows[rows.length - 1]
		if (last !== undefined) return { lines: rows.map((row) => row.line), offset: last.seq }

		// Nothing after `since`: report the tail, so a cursor left past the end — a
		// reaped session, a fresh table — rewinds instead of sticking there.
		return { lines: [], offset: Math.min(since, this.#maxSeq(sessionId)) }
	}

	async delete(sessionId: string): Promise<number> {
		const lines = this.db.scalar<number>(`SELECT COUNT(*) FROM ${LOG_TABLE} WHERE session_id = ?`, sessionId) ?? 0
		this.db.run(`DELETE FROM ${LOG_TABLE} WHERE session_id = ?`, sessionId)
		// Per-session state; a deleted session must not keep a seq to continue from.
		this.#nextSeq.delete(sessionId)
		this.#dropped.delete(sessionId)
		return lines
	}

	/** 1-based, so the default `since: 0` includes the very first line. */
	#claimSeq(sessionId: string): number {
		const known = this.#nextSeq.get(sessionId)
		const seq = known ?? this.#maxSeq(sessionId) + 1
		if (this.#dropped.delete(sessionId) || known === undefined) this.#dropOldSessions(sessionId)
		this.#nextSeq.set(sessionId, seq + 1)
		return seq
	}

	/** Runs before the first line that this process writes for `sessionId`, or the first after its log was dropped. */
	#dropOldSessions(sessionId: string): void {
		// Seeks from one session to the next down the primary key, so the cost follows sessions, not lines.
		const others = this.db.all<{ session_id: string; last_line: string }>(
			`WITH RECURSIVE logged(session_id) AS (
				SELECT MIN(session_id) FROM ${LOG_TABLE}
				UNION ALL
				SELECT (SELECT MIN(session_id) FROM ${LOG_TABLE} WHERE session_id > previous.session_id)
				FROM logged AS previous WHERE previous.session_id IS NOT NULL
			)
			SELECT session_id, (SELECT line FROM ${LOG_TABLE} WHERE session_id = logged.session_id ORDER BY seq DESC LIMIT 1) AS last_line
			FROM logged WHERE session_id IS NOT NULL AND session_id <> ?`,
			sessionId,
		)
		if (others.length < MAX_SESSIONS) return
		const newestFirst = others.map((row) => ({ id: row.session_id, at: lineTime(row.last_line) })).sort((a, b) => b.at - a.at)
		for (const { id } of newestFirst.slice(MAX_SESSIONS - 1)) {
			// Its next seq stays: a reader goes on from the last line it saw when the session logs again.
			this.db.run(`DELETE FROM ${LOG_TABLE} WHERE session_id = ?`, id)
			this.#dropped.add(id)
		}
	}

	/** Last stored seq, 0 when the session has none. */
	#maxSeq(sessionId: string): number {
		return this.db.scalar<number | null>(`SELECT MAX(seq) FROM ${LOG_TABLE} WHERE session_id = ?`, sessionId) ?? 0
	}
}
