import { pool, withTransaction } from '../../infrastructure/database/connection.js'
import { generateSessionCode } from './game.util.js'
import type { GameConfig } from './game.schema.js'
import type { GameSessionRow, PlayerSessionRow, LeaderboardRow, QuestionStatRow, AnsweredQuestion, SnapshotQuestion, HistoryEntry, HistoryViewer } from './game.type.js'
import type { HistoryCursor } from './game.history.cursor.js'
import { AppError } from '../../shared/errors/AppError.js'

export const isActiveUser = async (userId: number) => {
  return (await getUserSessionVersion(userId)) !== null
}

export const getUserSessionVersion = async (userId: number): Promise<number | null> => {
  const result = await pool.query<{ session_version: number }>(
    'SELECT session_version FROM users WHERE id = $1 AND deleted_at IS NULL', [userId]
  )
  return result.rows[0]?.session_version ?? null
}

// Quiz snapshot: snapshot the quiz at the time of game creation
export const createQuizSnapshot = async (quizId: number, hostId: number) => {
  const { rows } = await pool.query<{ id: number; total_questions: number }>(
    `INSERT INTO quiz_snapshots (quiz_id, snapshot_data, total_questions)
     SELECT
       q.id,
       jsonb_build_object(
         'quiz', to_jsonb(q),
         'questions', coalesce(jsonb_agg(to_jsonb(qs) ORDER BY qs.id), '[]'::jsonb)
       ),
       count(qs.id)
     FROM quizzes q
     LEFT JOIN questions qs ON qs.quiz_id = q.id AND qs.deleted_at IS NULL
     WHERE q.id = $1 AND q.deleted_at IS NULL
       AND (q.is_public = true OR q.quiz_owner = $2)
     GROUP BY q.id
     RETURNING id, total_questions`,
    [quizId, hostId]
  )
  if (!rows[0]) throw new AppError(404, `Quiz #${quizId} not found`, 'QUIZ_NOT_FOUND')
  return rows[0]
}

// Check session code exists
export const checkSessionCodeExists = async (code: string) => {
  const { rows } = await pool.query<{ exists: boolean }>(`
    SELECT EXISTS (SELECT 1 FROM game_sessions
      WHERE session_code = $1
      AND deleted_at IS NULL
      AND session_status IN ('lobby', 'active', 'paused'))
  `, [code])
  return rows[0]?.exists ?? false
}

// ---------- Game session ----------
// Every session query joins the host row with LEFT JOIN on purpose: a deleted host
// account must not make the whole room disappear from every lookup, which would 404
// players who are still legitimately inside it.
export const createGameSession = async (data: {
  quiz_snapshot_id: number
  session_name: string
  session_host: number
  game_mode: string
  config: GameConfig
  total_questions: number
}): Promise<GameSessionRow> => {
  let sessionCode = generateSessionCode()
  while (await checkSessionCodeExists(sessionCode)) {
    sessionCode = generateSessionCode()
  }

  const { rows } = await pool.query<GameSessionRow>(
    `WITH inserted AS (
      INSERT INTO game_sessions
        (quiz_snapshot_id, session_name, session_code, session_host,
        game_mode, config, total_questions)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *
    )
    SELECT i.*, u.fullname as session_host_name, u.avatar as session_host_avatar
    FROM inserted i
    LEFT JOIN users u ON u.id = i.session_host`,
    [data.quiz_snapshot_id, data.session_name, sessionCode, data.session_host,
      data.game_mode, JSON.stringify(data.config), data.total_questions]
  )
  if (!rows[0]) throw new Error('Failed to create game session')
  return rows[0]
}

export const getSessionByCode = async (code: string) => {
  const { rows } = await pool.query<GameSessionRow>(
    `SELECT gs.*, u.fullname as session_host_name, u.avatar as session_host_avatar FROM game_sessions as gs
     LEFT JOIN users as u ON u.id = gs.session_host
     WHERE gs.session_code = $1 AND gs.deleted_at IS NULL`,
    [code]
  )
  return rows[0] ?? null
}

/**
 * Same lookup, deleted rows included. The history has to tell a room that never
 * existed (404) from one that was deleted (410), which the filtered lookup above
 * cannot do because it hides both the same way.
 */
export const getSessionByIdIncludingDeleted = async (id: number) => {
  const { rows } = await pool.query<GameSessionRow>(
    `SELECT gs.*, u.fullname as session_host_name, u.avatar as session_host_avatar FROM game_sessions as gs
     LEFT JOIN users as u ON u.id = gs.session_host
     WHERE gs.id = $1`,
    [id]
  )
  return rows[0] ?? null
}

export const getSessionById = async (id: number) => {
  const { rows } = await pool.query<GameSessionRow>(
    `SELECT gs.*, u.fullname as session_host_name, u.avatar as session_host_avatar FROM game_sessions as gs
     LEFT JOIN users as u ON u.id = gs.session_host
     WHERE gs.id = $1 AND gs.deleted_at IS NULL`,
    [id]
  )
  return rows[0] ?? null
}

export const updateSessionConfig = async (id: number, config: GameConfig): Promise<GameSessionRow> => {
  const { rows } = await pool.query<GameSessionRow>(
    `WITH updated AS (
      UPDATE game_sessions
      SET config = $2, updated_at = now()
      WHERE id = $1
      RETURNING *
    )
    SELECT u.*, us.fullname as session_host_name, us.avatar as session_host_avatar
    FROM updated u
    LEFT JOIN users us ON us.id = u.session_host`,
    [id, JSON.stringify(config)]
  )
  if (!rows[0]) throw new Error('Failed to update game session config')
  return rows[0]
}

// ---------- Player session ----------
export const countPlayers = async (gameSessionId: number) => {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM player_sessions
      WHERE game_session_id = $1 AND deleted_at IS NULL`,
    [gameSessionId]
  )
  return rows[0]?.n
}

export const getPlayerSession = async (id: number) => {
  const { rows } = await pool.query<PlayerSessionRow>(
    'SELECT * FROM player_sessions WHERE id = $1 AND deleted_at IS NULL',
    [id]
  )
  return rows[0] ?? null
}

export const getPlayerSessionBySessionAndPlayer = async (sessionId: number, playerId: number) => {
  const { rows } = await pool.query<PlayerSessionRow>(
    `SELECT * FROM player_sessions
     WHERE game_session_id = $1
     AND player_id = $2
     AND deleted_at IS NULL`,
    [sessionId, playerId]
  )
  return rows[0] ?? null
}

export const getPlayerSessionBySessionAndGuest = async (sessionId: number, playerGuestId: string) => {
  const { rows } = await pool.query<PlayerSessionRow>(
    `SELECT * FROM player_sessions
     WHERE game_session_id = $1
     AND player_guest_id = $2
     AND deleted_at IS NULL`,
    [sessionId, playerGuestId]
  )
  return rows[0] ?? null
}

export const listPlayers = async (gameSessionId: number) => {
  const { rows } = await pool.query<Pick<PlayerSessionRow, 'id' | 'player_name' | 'player_avatar' | 'player_score' | 'status'>>(
    `SELECT id, player_name, player_avatar, player_score, status
       FROM player_sessions
      WHERE game_session_id = $1 AND deleted_at IS NULL
      ORDER BY created_at ASC`,
    [gameSessionId]
  )
  return rows
}

export const createPlayerSession = async (data: {
  game_session_id: number
  player_id: number | null
  player_guest_id: string | null
  player_name: string
  player_avatar: string | null
  lives: number | null
}): Promise<PlayerSessionRow> =>
  withTransaction(async (tx) => {
    const { rows } = await tx.query<PlayerSessionRow>(
      `INSERT INTO player_sessions
         (game_session_id, player_id, player_guest_id, player_name, player_avatar, lives)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [data.game_session_id, data.player_id, data.player_guest_id, data.player_name, data.player_avatar, data.lives]
    )
    await tx.query(
      'UPDATE game_sessions SET total_players = total_players + 1 WHERE id = $1',
      [data.game_session_id]
    )
    if (!rows[0]) throw new Error('Failed to create player session')
    return rows[0]
  })

export interface GuestSessionRow {
  guest_id: string
  token_hash: string
  expires_at: string | Date
  revoked_at: string | Date | null
  created_at: string | Date
}

export const findActiveGuestSessionByTokenHash = async (tokenHash: string): Promise<GuestSessionRow | null> => {
  const { rows } = await pool.query<GuestSessionRow>(
    `SELECT * FROM guest_sessions
     WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [tokenHash]
  )
  return rows[0] ?? null
}

export const rotateGuestSession = async (
  oldTokenHash: string,
  newTokenHash: string,
  expiresAt: Date
): Promise<GuestSessionRow | null> => {
  const { rows } = await pool.query<GuestSessionRow>(
    `UPDATE guest_sessions
     SET token_hash = $2, expires_at = $3
     WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
     RETURNING *`,
    [oldTokenHash, newTokenHash, expiresAt]
  )
  return rows[0] ?? null
}

export const revokeGuestSession = async (tokenHash: string): Promise<boolean> => {
  const { rowCount } = await pool.query(
    `UPDATE guest_sessions
     SET revoked_at = now()
     WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [tokenHash]
  )
  return (rowCount ?? 0) > 0
}

export const cleanupExpiredGuestSessions = async (): Promise<void> => {
  await pool.query('DELETE FROM guest_sessions WHERE expires_at <= now()')
}

export const joinPlayerSession = async (data: {
  game_session_id: number
  player_id: number | null
  player_guest_id: string | null
  player_name: string
  player_avatar: string | null
  lives: number | null
  guest_session?: {
    token_hash: string
    expires_at: Date
  }
}): Promise<PlayerSessionRow> => withTransaction(async (tx) => {
  const room = await tx.query<GameSessionRow>(
    'SELECT * FROM game_sessions WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
    [data.game_session_id]
  )
  const session = room.rows[0]
  if (!session) throw new AppError(404, 'Room not found', 'GAME_ROOM_NOT_FOUND')
  if (session.session_status !== 'lobby' &&
    !(session.session_status === 'active' && session.config.lobby.allowLateJoin))
    throw new AppError(409, 'Game already started', 'GAME_ALREADY_STARTED')

  if (data.guest_session) {
    if (!data.player_guest_id)
      throw new AppError(400, 'Missing guest ID', 'VALIDATION_ERROR')
    // Reject any UUID that has ever been used in either guest_sessions or player_sessions
    // so an unauthenticated caller cannot claim an earlier guest's match history.
    const claimed = await tx.query<{ claimed: boolean }>(
      `SELECT (
         EXISTS (SELECT 1 FROM guest_sessions WHERE guest_id = $1::uuid)
         OR EXISTS (SELECT 1 FROM player_sessions WHERE player_guest_id = $2::varchar)
       ) AS claimed`,
      [data.player_guest_id, data.player_guest_id]
    )
    if (claimed.rows[0]?.claimed)
      throw new AppError(403, 'Guest identity is already claimed', 'GAME_FORBIDDEN')
  } else {
    const existing = await tx.query<PlayerSessionRow>(
      `SELECT * FROM player_sessions
       WHERE game_session_id = $1 AND deleted_at IS NULL
         AND (($2::int IS NOT NULL AND player_id = $2) OR
              ($3::varchar IS NOT NULL AND player_guest_id = $3))`,
      [data.game_session_id, data.player_id, data.player_guest_id]
    )
    if (existing.rows[0]) return existing.rows[0]
  }

  const count = await tx.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM player_sessions WHERE game_session_id = $1 AND deleted_at IS NULL',
    [data.game_session_id]
  )
  if ((count.rows[0]?.count ?? 0) >= session.config.lobby.maxPlayers)
    throw new AppError(409, 'Room is full', 'GAME_ROOM_FULL')

  if (data.guest_session && data.player_guest_id) {
    const createdSession = await tx.query<GuestSessionRow>(
      `INSERT INTO guest_sessions (guest_id, token_hash, expires_at)
       VALUES ($1::uuid, $2, $3)
       ON CONFLICT (guest_id) DO NOTHING
       RETURNING *`,
      [data.player_guest_id, data.guest_session.token_hash, data.guest_session.expires_at]
    )
    if (!createdSession.rows[0])
      throw new AppError(403, 'Guest identity is already claimed', 'GAME_FORBIDDEN')
  }

  const inserted = await tx.query<PlayerSessionRow>(
    `INSERT INTO player_sessions
       (game_session_id, player_id, player_guest_id, player_name, player_avatar, lives)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [data.game_session_id, data.player_id, data.player_guest_id, data.player_name, data.player_avatar, data.lives]
  )
  await tx.query('UPDATE game_sessions SET total_players = total_players + 1 WHERE id = $1', [data.game_session_id])
  return inserted.rows[0] as PlayerSessionRow
})

// ---------- Leaderboard / results ----------
export const getLeaderboard = async (gameSessionId: number) => {
  const { rows } = await pool.query<LeaderboardRow>(
    `SELECT id, player_name, player_score, correct_answers_count, streak, status
       FROM player_sessions
      WHERE game_session_id = $1 AND deleted_at IS NULL
      ORDER BY player_score DESC, correct_answers_count DESC`,
    [gameSessionId]
  )
  return rows.map((r, i) => ({ rank: i + 1, ...r }))
}

// Get stats of each question: number of answers and correct answers.
// question_index is the position the question was played at (min, because marathon
// replays the same bank), so the report can label rows without guessing the order.
export const getQuestionStats = async (gameSessionId: number) => {
  const { rows } = await pool.query<QuestionStatRow>(
    `SELECT
        (ans->>'question_id')::int              AS question_id,
        min((ans->>'question_index')::int)::int AS question_index,
        count(*)::int                           AS answer_count,
        (count(*) FILTER (WHERE (ans->>'is_correct')::boolean))::int AS correct_count
     FROM player_sessions ps,
          jsonb_array_elements(ps.answered_questions) AS ans
     WHERE ps.game_session_id = $1 AND ps.deleted_at IS NULL
     GROUP BY (ans->>'question_id')::int
     ORDER BY question_index`,
    [gameSessionId]
  )
  return rows
}

// Snapshot questions: source of truth for the questions of a running match
export const getSnapshotQuestions = async (gameSessionId: number): Promise<SnapshotQuestion[]> => {
  const sql =
    'SELECT coalesce(qs.snapshot_data->\'questions\', \'[]\'::jsonb) AS questions ' +
    'FROM game_sessions gs JOIN quiz_snapshots qs ON qs.id = gs.quiz_snapshot_id ' +
    'WHERE gs.id = $1 AND gs.deleted_at IS NULL'
  const { rows } = await pool.query<{ questions: SnapshotQuestion[] }>(sql, [gameSessionId])
  return rows[0]?.questions ?? []
}

// Full player rows (listPlayers only returns the lobby projection)
export const listPlayerSessions = async (gameSessionId: number): Promise<PlayerSessionRow[]> => {
  const sql =
    'SELECT * FROM player_sessions WHERE game_session_id = $1 AND deleted_at IS NULL ORDER BY created_at ASC'
  const { rows } = await pool.query<PlayerSessionRow>(sql, [gameSessionId])
  return rows
}

// Session state: phase / status / index / timestamps
export const listRecoverableSessionIds = async (): Promise<number[]> => {
  const { rows } = await pool.query<{ id: number }>(
    `SELECT id FROM game_sessions
     WHERE session_status IN ('active', 'paused') AND deleted_at IS NULL`
  )
  return rows.map((row) => row.id)
}

export type SessionStatePatch = Partial<
  Pick<GameSessionRow, 'session_status' | 'current_phase' | 'phase_ends_at' | 'current_question_index' | 'paused_remaining_ms'>
> & { started_at?: string | null; finished_at?: string | null }

const SESSION_STATE_COLUMNS = [
  'session_status', 'current_phase', 'phase_ends_at',
  'current_question_index', 'paused_remaining_ms', 'started_at', 'finished_at'
] as const

export const updatePlayerClock = async (
  playerId: number,
  clock: PlayerSessionRow['player_clock']
) => {
  await pool.query(
    'UPDATE player_sessions SET player_clock = $2, updated_at = now() WHERE id = $1',
    [playerId, clock ? JSON.stringify(clock) : null]
  )
}

export const updateSessionState = async (
  id: number, patch: SessionStatePatch
): Promise<GameSessionRow> => {
  const sets: string[] = []
  const values: unknown[] = [id]
  for (const column of SESSION_STATE_COLUMNS) {
    const value = patch[column]
    if (value === undefined) continue
    values.push(value)
    sets.push(`${column} = $${values.length}`) // whitelisted column names only
  }
  if (sets.length === 0) {
    const current = await getSessionById(id)
    if (!current) throw new AppError(404, 'Room not found', 'GAME_ROOM_NOT_FOUND')
    return current
  }
  const sql =
    'UPDATE game_sessions SET ' + sets.join(', ') + ', updated_at = now() WHERE id = $1 RETURNING *'
  const { rows } = await pool.query<GameSessionRow>(sql, values)
  if (!rows[0]) throw new AppError(404, 'Room not found', 'GAME_ROOM_NOT_FOUND')
  return rows[0]
}

// The quiz as it was when the room was created. Read from the snapshot, never from
// the quizzes table: the quiz may have been renamed or deleted since it was played.
export const getSnapshotQuiz = async (gameSessionId: number) => {
  const { rows } = await pool.query<{ quiz: Record<string, unknown> | null }>(
    `SELECT qs.snapshot_data->'quiz' AS quiz
       FROM game_sessions gs
       JOIN quiz_snapshots qs ON qs.id = gs.quiz_snapshot_id
      WHERE gs.id = $1`,
    [gameSessionId]
  )
  return rows[0]?.quiz ?? null
}

// ---------- Play history ----------
/*
 * The timestamp a closed room is ordered by. A room cancelled before it ever ended
 * has finished_at = null and still belongs in a history list, so created_at stands
 * in for it. This expression must stay byte-identical to the one in
 * migrations/011_game_history_indexes.sql, or Postgres stops matching the index and
 * sorts every row instead.
 */
const ENDED_AT = 'coalesce(gs.finished_at, gs.created_at)'

const ENDED_AT_TEXT = `to_char(${ENDED_AT} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

// Only rooms nobody can join any more belong in a history: a room still in its
// lobby is something the reader is expected to walk back into, not to look back at.
const CLOSED_STATUSES = 'gs.session_status IN (\'finished\', \'cancelled\')'

// Shared projection of both tabs. The quiz name and image come from the snapshot so
// a deleted quiz still shows what was played, and the host joins with LEFT JOIN so a
// deleted account never makes a match disappear from its own players' history.
const HISTORY_COLUMNS = `
  gs.id,
  gs.session_name,
  gs.game_mode,
  gs.session_status,
  gs.total_players,
  gs.total_questions,
  ${ENDED_AT_TEXT} AS ended_at,
  (qs.snapshot_data->'quiz'->>'id')::int AS quiz_id,
  qs.snapshot_data->'quiz'->>'quiz_name' AS quiz_name,
  qs.snapshot_data->'quiz'->>'quiz_image' AS quiz_image,
  u.fullname AS host_name,
  u.avatar AS host_avatar`

/**
 * The matches one reader took part in, newest first.
 *
 * The viewer's own rank is computed in the database with a lateral count of the
 * players ahead of them, so a page of twenty matches does not have to load twenty
 * full rooms into memory just to number one row each.
 */
export const listPlayedSessions = async (
  viewer: HistoryViewer, cursor: HistoryCursor | null, limit: number
): Promise<HistoryEntry[]> => {
  const values: unknown[] = []

  // A signed-in reader is matched on their account, a guest on the UUID in their
  // browser. The caller guarantees exactly one of the two is set.
  let identity: string
  if (viewer.userId !== null) {
    values.push(viewer.userId)
    identity = `ps.player_id = $${values.length}`
  } else {
    values.push(viewer.guestId)
    identity = `ps.player_guest_id = $${values.length}`
  }

  let keyset = ''
  if (cursor) {
    values.push(cursor.endedAt, cursor.id)
    keyset = `AND (${ENDED_AT}, gs.id) < ($${values.length - 1}::timestamptz, $${values.length}::int)`
  }

  values.push(limit)

  const sql = `
    SELECT ${HISTORY_COLUMNS},
      ps.player_score,
      ps.correct_answers_count,
      rk.rank
    FROM player_sessions ps
    JOIN game_sessions gs ON gs.id = ps.game_session_id
    JOIN quiz_snapshots qs ON qs.id = gs.quiz_snapshot_id
    LEFT JOIN users u ON u.id = gs.session_host
    LEFT JOIN LATERAL (
      SELECT count(*)::int + 1 AS rank
        FROM player_sessions ahead
       WHERE ahead.game_session_id = ps.game_session_id
         AND ahead.deleted_at IS NULL
         AND (ahead.player_score, ahead.correct_answers_count)
           > (ps.player_score, ps.correct_answers_count)
    ) rk ON true
    WHERE ${identity}
      AND ps.deleted_at IS NULL
      AND gs.deleted_at IS NULL
      AND ${CLOSED_STATUSES}
      ${keyset}
    ORDER BY ${ENDED_AT} DESC, gs.id DESC
    LIMIT $${values.length}`

  const { rows } = await pool.query<HistoryEntry>(sql, values)
  return rows
}

export const countPlayedSessions = async (viewer: HistoryViewer) => {
  const identity = viewer.userId !== null ? 'ps.player_id = $1' : 'ps.player_guest_id = $1'
  const sql = `
    SELECT count(*)::int AS n
      FROM player_sessions ps
      JOIN game_sessions gs ON gs.id = ps.game_session_id
     WHERE ${identity}
       AND ps.deleted_at IS NULL
       AND gs.deleted_at IS NULL
       AND ${CLOSED_STATUSES}`
  const { rows } = await pool.query<{ n: number }>(sql, [viewer.userId ?? viewer.guestId])
  return rows[0]?.n ?? 0
}

/**
 * The rooms one account hosted, newest first. A host has no player row, so the
 * result columns are null here and the list shows the turnout instead.
 */
export const listHostedSessions = async (
  userId: number, cursor: HistoryCursor | null, limit: number
): Promise<HistoryEntry[]> => {
  const values: unknown[] = [userId]

  let keyset = ''
  if (cursor) {
    values.push(cursor.endedAt, cursor.id)
    keyset = `AND (${ENDED_AT}, gs.id) < ($${values.length - 1}::timestamptz, $${values.length}::int)`
  }

  values.push(limit)

  const sql = `
    SELECT ${HISTORY_COLUMNS},
      NULL::int AS player_score,
      NULL::int AS correct_answers_count,
      NULL::int AS rank
    FROM game_sessions gs
    JOIN quiz_snapshots qs ON qs.id = gs.quiz_snapshot_id
    LEFT JOIN users u ON u.id = gs.session_host
    WHERE gs.session_host = $1
      AND gs.deleted_at IS NULL
      AND ${CLOSED_STATUSES}
      ${keyset}
    ORDER BY ${ENDED_AT} DESC, gs.id DESC
    LIMIT $${values.length}`

  const { rows } = await pool.query<HistoryEntry>(sql, values)
  return rows
}

export const countHostedSessions = async (userId: number) => {
  const sql = `
    SELECT count(*)::int AS n
      FROM game_sessions gs
     WHERE gs.session_host = $1
       AND gs.deleted_at IS NULL
       AND ${CLOSED_STATUSES}`
  const { rows } = await pool.query<{ n: number }>(sql, [userId])
  return rows[0]?.n ?? 0
}

// Flush the hot player state from Redis into Postgres
export const flushPlayers = async (players: PlayerSessionRow[]): Promise<void> => {
  if (players.length === 0) return
  const sql =
    'UPDATE player_sessions SET player_score = $2, correct_answers_count = $3, streak = $4, ' +
    'lives = $5, current_question_index = $6, status = $7, answered_questions = $8, updated_at = now() ' +
    'WHERE id = $1'
  await withTransaction(async (tx) => {
    for (const p of players) {
      const answered: AnsweredQuestion[] = p.answered_questions ?? []
      await tx.query(sql, [
        p.id, p.player_score, p.correct_answers_count, p.streak,
        p.lives, p.current_question_index, p.status, JSON.stringify(answered)
      ])
    }
  })
}
