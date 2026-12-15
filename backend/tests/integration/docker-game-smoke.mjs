import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { io } from 'socket.io-client'

if (process.env.MYQUIZZ_INTEGRATION_DISPOSABLE !== '1') {
  throw new Error('Set MYQUIZZ_INTEGRATION_DISPOSABLE=1 only for a disposable test database')
}

const base = process.env.MYQUIZZ_API_URL ?? 'http://localhost:3000'
const playerSocketBase = process.env.MYQUIZZ_PLAYER_SOCKET_URL ?? base
if (!['localhost', '127.0.0.1'].includes(new URL(base).hostname)) {
  throw new Error('Integration smoke tests are restricted to localhost')
}

let cookie = ''
const clientIp = `10.20.${Math.floor(Math.random() * 200) + 1}.${Math.floor(Math.random() * 200) + 1}`
let guestId
let guestToken
const call = async (method, path, body, authenticated = true) => {
  const response = await fetch(`${base}/v1${path}`, {
    method,
    headers: {
      origin: 'http://localhost:5173',
      'x-forwarded-for': clientIp,
      'content-type': 'application/json',
      ...(path.endsWith('/summary') && guestToken ? { 'x-guest-token': guestToken } : {}),
      ...(authenticated && cookie ? { cookie } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  if (authenticated) {
    const values = response.headers.getSetCookie?.() ?? []
    if (values.length) cookie = values.map((value) => value.split(';')[0]).join('; ')
  }
  const payload = await response.json()
  assert.equal(payload.success, true, `${method} ${path}: HTTP ${response.status}`)
  return payload.data
}

const once = (socket, event) => new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), 15_000)
  socket.once(event, (payload) => { clearTimeout(timeout); resolve(payload) })
})

const email = `integration-${randomUUID()}@example.test`
const password = `T3st-${randomUUID()}`
await call('POST', '/auth/register', { email, password, fullname: 'Integration Host' })
await call('POST', '/auth/login', { email, password })
const quiz = (await call('POST', '/quizzes', {
  quiz_name: 'Docker integration quiz', quiz_language: 'en', is_public: false,
  questions: [{ question_text: 'Choose yes', question_type: 'multiple_choice',
    answer_options: ['Yes', 'No'], correct_answer: [0], time_limit: 30 }]
})).quiz
const session = (await call('POST', '/games', {
  quiz_id: quiz.id, session_name: 'Docker integration room', mode: 'classic'
})).data.session
guestId = randomUUID()
const joined = await call('POST', `/games/${session.session_code}/join`, {
  player_name: 'Integration Guest', player_guest_id: guestId
}, false)
guestToken = joined.guestToken
assert.equal(typeof guestToken, 'string')
assert.equal(joined.player.player_guest_id, guestId)

const hijackRes = await fetch(`${base}/v1/games/${session.session_code}/join`, {
  method: 'POST',
  headers: {
    origin: 'http://localhost:5173',
    'x-forwarded-for': clientIp,
    'content-type': 'application/json'
  },
  body: JSON.stringify({ player_name: 'Hijacker', player_guest_id: guestId })
})
assert.equal(hijackRes.status, 403)
const hijackPayload = await hijackRes.json()
assert.equal(hijackPayload.error?.code, 'GAME_FORBIDDEN')

const rejoinRes = await fetch(`${base}/v1/games/${session.session_code}/join`, {
  method: 'POST',
  headers: {
    origin: 'http://localhost:5173',
    'x-forwarded-for': clientIp,
    'content-type': 'application/json',
    'x-guest-token': guestToken
  },
  body: JSON.stringify({ player_name: 'Integration Guest' })
})
assert.equal(rejoinRes.status, 201)
const rejoinPayload = await rejoinRes.json()
assert.equal(rejoinPayload.data.player.id, joined.player.id)
assert.equal(rejoinPayload.data.guestToken, guestToken)
const hostToken = (await call('POST', `/games/${session.id}/host-token`)).hostToken.socketToken
const host = io(`${base}/game`, { auth: { token: hostToken }, transports: ['websocket'] })
const player = io(`${playerSocketBase}/game`, {
  auth: { token: joined.socketToken }, transports: ['websocket']
})

try {
  await Promise.all([once(host, 'connect'), once(player, 'connect')])
  const questionStarted = once(player, 'question:started')
  host.emit('game:start')
  const question = await questionStarted
  assert.equal(question.question.index, 0)

  const ack = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Answer ACK timed out')), 10_000)
    player.emit('question:answer', { index: 0, answer: 0 }, (value) => {
      clearTimeout(timeout)
      resolve(value)
    })
  })
  assert.equal(ack.accepted, true)
  assert.equal('isCorrect' in ack, false)

  const ended = once(host, 'game:ended')
  host.emit('game:end')
  await ended
  const rawIdentity = await fetch(`${base}/v1/games/${session.id}/summary`, {
    headers: { 'x-guest-id': guestId }
  })
  assert.equal(rawIdentity.status, 403)
  const summary = await call('GET', `/games/${session.id}/summary`, undefined, false)
  assert.equal(summary.summary.session.session_status, 'finished')
  assert.equal(summary.summary.session.finished_at != null, true)
  assert.equal(summary.summary.leaderboard[0].player_score > 0, true)

  const rotateRes = await fetch(`${base}/v1/games/guest-session/rotate`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:5173',
      'x-forwarded-for': clientIp,
      'x-guest-token': guestToken
    }
  })
  assert.equal(rotateRes.status, 200)
  const rotated = (await rotateRes.json()).data
  assert.equal(typeof rotated.guestToken, 'string')
  assert.notEqual(rotated.guestToken, guestToken)

  const staleSummary = await fetch(`${base}/v1/games/${session.id}/summary`, {
    headers: { 'x-guest-token': guestToken }
  })
  assert.equal(staleSummary.status, 401)

  guestToken = rotated.guestToken
  const rotatedSummary = await call('GET', `/games/${session.id}/summary`, undefined, false)
  assert.equal(rotatedSummary.summary.session.session_status, 'finished')

  const revokeRes = await fetch(`${base}/v1/games/guest-session/revoke`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:5173',
      'x-forwarded-for': clientIp,
      'x-guest-token': guestToken
    }
  })
  assert.equal(revokeRes.status, 200)
  assert.equal((await revokeRes.json()).data.revoked, true)

  const revokedSummary = await fetch(`${base}/v1/games/${session.id}/summary`, {
    headers: { 'x-guest-token': guestToken }
  })
  assert.equal(revokedSummary.status, 401)

  console.log(JSON.stringify({ room: session.session_code, checks: ['API create/join', 'guest UUID hijack rejected', 'revocable guest token', 'raw UUID rejected', 'token rotate & revoke', 'Socket.IO answer', 'private grading ACK', 'host end', 'history summary'] }))
} finally {
  host.disconnect()
  player.disconnect()
}
