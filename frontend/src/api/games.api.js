import { http } from './http'
import { readPagination, unwrap } from './envelope'
import {
  clearGuestToken,
  readGuestToken,
  saveGuestId,
  saveGuestToken,
} from '@/composables/useGuestId'

/**
 * Game session endpoints (backend module `game`).
 *
 * Note the nesting the backend uses:
 *   POST   /games            -> data.data.session, data.ignored
 *   GET    /games/:code      -> data.session = { session, players, config }
 *   POST   /games/:code/join -> data.player, data.socketToken
 */

export async function listGameModes() {
  const res = await http.get('/games/game-modes')
  return unwrap(res.data).gameModes ?? []
}

export async function createGame({ quizId, sessionName, mode, config }) {
  const res = await http.post('/games', {
    // Route params and card ids travel as strings, but the schema wants a real number:
    // `quiz_id: '12'` comes back as a validation error, not as a room.
    quiz_id: Number(quizId),
    session_name: sessionName,
    mode: mode || undefined,
    config: config || undefined,
  })
  const data = unwrap(res.data)
  return { session: data.data?.session ?? null, ignored: data.ignored ?? [] }
}

/** Public lobby state for a room code. Answers are never included. */
export async function getGameByCode(code) {
  // A wrong room code is a normal typo, and the join screen says so inline.
  const res = await http.get(`/games/${encodeURIComponent(code)}`)
  const payload = unwrap(res.data).session ?? {}
  return {
    session: payload.session ?? null,
    players: payload.players ?? [],
    config: payload.config ?? null,
  }
}

/**
 * Joins a room. Optional auth: with a session cookie the backend takes the identity
 * from the token and ignores the body, so the guest fields are only sent when needed.
 * A guest who already holds a session token presents it in `x-guest-token`; the server
 * keeps both `player_guest_id` and `guestToken` synced in storage.
 */
export async function joinGame(code, { playerName, guestId } = {}) {
  const body = playerName
    ? { player_name: playerName, ...(guestId ? { player_guest_id: guestId } : {}) }
    : {}
  const guestToken = readGuestToken()
  const res = await http.post(`/games/${encodeURIComponent(code)}/join`, body, {
    ...(guestToken ? { headers: { 'x-guest-token': guestToken } } : {}),
    ...(playerName ? { skipAuthHandling: true } : {}),
  })
  const data = unwrap(res.data)
  if (data.player?.player_guest_id) saveGuestId(data.player.player_guest_id)
  if (data.guestToken) saveGuestToken(data.guestToken)
  return {
    player: data.player ?? null,
    socketToken: data.socketToken ?? null,
    guestToken: data.guestToken ?? null,
  }
}

/** Rotates the current guest session token and persists the replacement. */
export async function rotateGuestSession() {
  const token = readGuestToken()
  const res = await http.post('/games/guest-session/rotate', null, {
    headers: token ? { 'x-guest-token': token } : undefined,
    skipAuthHandling: true,
  })
  const data = unwrap(res.data)
  if (data.guestToken) saveGuestToken(data.guestToken)
  return {
    guestToken: data.guestToken ?? null,
    expiresAt: data.expiresAt ?? null,
  }
}

/** Revokes the current guest session token on the server and clears the local copy. */
export async function revokeGuestSession() {
  const token = readGuestToken()
  const res = await http.post('/games/guest-session/revoke', null, {
    headers: token ? { 'x-guest-token': token } : undefined,
    skipAuthHandling: true,
  })
  const data = unwrap(res.data)
  clearGuestToken()
  return {
    revoked: Boolean(data.revoked),
  }
}

/**
 * Host-only config patch outside the socket connection (page reload, socket down).
 * The server never rejects a bad field: it drops it and reports it in `ignored`,
 * so the caller has to show that list instead of assuming the patch was applied.
 */
export async function updateGameConfig(sessionId, config) {
  const res = await http.patch(`/games/${sessionId}/config`, { config })
  const data = unwrap(res.data)
  return { config: data.config ?? null, changed: data.changed ?? [], ignored: data.ignored ?? [] }
}

export async function getHostToken(sessionId) {
  const res = await http.post(`/games/${sessionId}/host-token`)
  return unwrap(res.data).hostToken?.socketToken ?? null
}

export async function getLeaderboard(sessionId) {
  const res = await http.get(`/games/${sessionId}/leaderboard`)
  return unwrap(res.data).leaderboard ?? []
}

export async function getResults(sessionId) {
  const res = await http.get(`/games/${sessionId}/results`)
  return unwrap(res.data).results ?? null
}

/**
 * The player's own answer sheet, once the room is finished. It used to arrive over the
 * socket, but it carries every question with its options, explanation and answer key:
 * that is a document, not room traffic. The socket token is the identity here, and it
 * still works after the room closed, so a reload no longer loses the review.
 */
export async function getGameReview(sessionId, socketToken) {
  const res = await http.get(`/games/${sessionId}/review`, {
    headers: { 'x-socket-token': socketToken },
  })
  return unwrap(res.data).review ?? null
}

/*
 * Play history (backend module `game`, cookie or signed guest token as identity).
 *
 * The token is issued after joining and sent as `x-guest-token`. It is attached per
 * call rather than in the http interceptor: it is
 * the only secret protecting that history, and there is no reason for it to ride along
 * with every unrelated request. Callers pass `asGuest` because only they know whether
 * a session exists; with a cookie present the backend ignores the header anyway.
 */
function guestHeaders(asGuest) {
  const token = asGuest ? readGuestToken() : null
  return token ? { 'x-guest-token': token } : undefined
}

/** One cursor page of the reader's matches (`played`) or rooms (`hosted`). */
export async function getGameHistory({ role = 'played', cursor, limit, includeTotal, asGuest = false } = {}) {
  const res = await http.get('/games/history', {
    params: {
      role,
      cursor: cursor || undefined,
      limit: limit || undefined,
      // The backend only accepts the literal strings, and omits the count by default.
      include_total: includeTotal ? 'true' : undefined,
    },
    headers: guestHeaders(asGuest),
  })
  return { sessions: unwrap(res.data).sessions ?? [], pagination: readPagination(res.data) }
}

/**
 * Overview of one closed match: room, quiz as it was played, standings, and
 * `perQuestion` for the host. Answers by 403 for anyone who was neither the host nor
 * a player of that match.
 */
export async function getGameSummary(sessionId, { asGuest = false } = {}) {
  const res = await http.get(`/games/${sessionId}/summary`, { headers: guestHeaders(asGuest) })
  return unwrap(res.data).summary ?? null
}

/**
 * The reader's own answer sheet for a past match, in the same shape as getGameReview
 * so AnswerReviewList renders both. Unlike review it needs no socket token, which is
 * what makes the history readable in a new tab.
 */
export async function getMyAnswers(sessionId, { asGuest = false } = {}) {
  const res = await http.get(`/games/${sessionId}/my-answers`, { headers: guestHeaders(asGuest) })
  return unwrap(res.data).review ?? null
}
