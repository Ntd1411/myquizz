const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const base = path.resolve(__dirname, '..')
const localRequire = createRequire(path.join(base, 'package.json'))
const ts = localRequire('typescript')

function load(file, mocks = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(base, 'src', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  }).outputText
  const mod = { exports: {} }
  const req = id => {
    if (Object.hasOwn(mocks, id)) return mocks[id]
    if (!id.startsWith('.')) return localRequire(id)
    return load(path.posix.normalize(path.posix.join(path.posix.dirname(file), id)).replace(/\.js$/, '.ts'), mocks)
  }
  new Function('require', 'module', 'exports', code)(req, mod, mod.exports)
  return mod.exports
}

const env = {
  SOCKET_JWT_SECRET: 'test-only-secret',
  SOCKET_TOKEN_TTL: '1h',
  JWT_REFRESH_EXPIRES_IN: '7d'
}

function createHarness() {
  const rooms = new Map([[1, {
    id: 1,
    session_code: 'ROOM1',
    session_status: 'lobby',
    session_host: 99,
    total_players: 0,
    config: { lobby: { maxPlayers: 20, allowLateJoin: false, allowGuests: true }, flow: { lives: null } }
  }]])
  const guestSessions = new Map()
  const playerSessions = []
  let nextSeatId = 1
  let txQueue = Promise.resolve()

  const query = async (sql, params = []) => {
    if (sql.includes('FROM game_sessions WHERE id = $1')) {
      const room = rooms.get(params[0])
      return { rows: room ? [room] : [] }
    }
    if (sql.includes('EXISTS (SELECT 1 FROM guest_sessions WHERE guest_id = $1::uuid)')) {
      assert.match(sql, /player_guest_id = \$2::varchar/)
      const [uuidParam, varcharParam] = params
      assert.equal(uuidParam, varcharParam)
      const claimed = guestSessions.has(uuidParam) ||
        playerSessions.some(row => row.player_guest_id === varcharParam)
      return { rows: [{ claimed }] }
    }
    if (sql.includes('SELECT * FROM player_sessions') && sql.includes('player_guest_id = $3')) {
      const [gameId, playerId, guestId] = params
      const found = playerSessions.find(row =>
        row.game_session_id === gameId &&
        row.deleted_at === null &&
        ((playerId !== null && row.player_id === playerId) ||
         (guestId !== null && row.player_guest_id === guestId))
      )
      return { rows: found ? [found] : [] }
    }
    if (sql.startsWith('SELECT count(*)::int AS count FROM player_sessions')) {
      const count = playerSessions.filter(row => row.game_session_id === params[0] && row.deleted_at === null).length
      return { rows: [{ count }] }
    }
    if (sql.startsWith('INSERT INTO guest_sessions')) {
      const [guestId, tokenHash, expiresAt] = params
      if (guestSessions.has(guestId)) return { rows: [] }
      const row = {
        guest_id: guestId,
        token_hash: tokenHash,
        expires_at: expiresAt,
        revoked_at: null,
        created_at: new Date()
      }
      guestSessions.set(guestId, row)
      return { rows: [row] }
    }
    if (sql.startsWith('INSERT INTO player_sessions')) {
      const [gameSessionId, playerId, playerGuestId, playerName, playerAvatar, lives] = params
      const row = {
        id: nextSeatId++,
        game_session_id: gameSessionId,
        player_id: playerId,
        player_guest_id: playerGuestId,
        player_name: playerName,
        player_avatar: playerAvatar,
        lives,
        deleted_at: null
      }
      playerSessions.push(row)
      return { rows: [row] }
    }
    if (sql.startsWith('UPDATE game_sessions SET total_players')) {
      const room = rooms.get(params[0])
      if (room) room.total_players += 1
      return { rows: [] }
    }
    if (sql.includes('FROM guest_sessions') && sql.includes('WHERE token_hash = $1')) {
      const tokenHash = params[0]
      const now = Date.now()
      const found = [...guestSessions.values()].find(row =>
        row.token_hash === tokenHash &&
        row.revoked_at === null &&
        new Date(row.expires_at).getTime() > now
      )
      return { rows: found ? [found] : [] }
    }
    if (sql.startsWith('UPDATE guest_sessions') && sql.includes('SET token_hash = $2')) {
      const [oldHash, newHash, expiresAt] = params
      const now = Date.now()
      const found = [...guestSessions.values()].find(row =>
        row.token_hash === oldHash &&
        row.revoked_at === null &&
        new Date(row.expires_at).getTime() > now
      )
      if (!found) return { rows: [] }
      found.token_hash = newHash
      found.expires_at = expiresAt
      return { rows: [found] }
    }
    if (sql.startsWith('UPDATE guest_sessions') && sql.includes('SET revoked_at = now()')) {
      const [tokenHash] = params
      const now = Date.now()
      const found = [...guestSessions.values()].find(row =>
        row.token_hash === tokenHash &&
        row.revoked_at === null &&
        new Date(row.expires_at).getTime() > now
      )
      if (!found) return { rowCount: 0, rows: [] }
      found.revoked_at = new Date()
      return { rowCount: 1, rows: [] }
    }
    if (sql.startsWith('DELETE FROM guest_sessions WHERE expires_at <= now()')) {
      const now = Date.now()
      for (const [id, row] of guestSessions.entries()) {
        if (new Date(row.expires_at).getTime() <= now) guestSessions.delete(id)
      }
      return { rows: [] }
    }
    throw new Error(`Unexpected SQL: ${sql}`)
  }

  const dbMock = {
    pool: { query },
    withTransaction: async fn => {
      const run = txQueue.then(() => fn({ query }))
      txQueue = run.catch(() => {})
      return run
    }
  }

  const repo = load('modules/game/game.repository.ts', {
    '../../infrastructure/database/connection.js': dbMock
  })

  const socketMiddleware = load('modules/game/socket.middleware.ts', {
    '../../infrastructure/config/envconfig.js': { env },
    './game.cache.js': {},
    './game.repository.js': repo
  })

  const cache = {
    requireGameState: () => {},
    getGameIdByCode: async code => (code === 'ROOM1' ? 1 : null),
    getSession: async id => rooms.get(id) ?? null,
    updatePlayer: async () => {}
  }

  const service = load('modules/game/game.service.ts', {
    './game.cache.js': cache,
    './game.repository.js': repo,
    './socket.middleware.js': socketMiddleware,
    './engine/registry.js': { getModeHandler: () => ({ defaultConfig: () => ({}) }) },
    './engine/config.rule.js': { sanitizeConfigPatch: () => ({ patch: {}, ignored: [] }), normalizeConfig: x => x }
  })

  const controller = load('modules/game/game.controller.ts', {
    './game.service.js': service,
    './socket.middleware.js': socketMiddleware
  })

  return { rooms, guestSessions, playerSessions, repo, socketMiddleware, service, controller }
}

const makeRes = () => {
  const res = { statusCode: 200, body: null }
  res.status = code => { res.statusCode = code; return res }
  res.json = payload => { res.body = payload; return res }
  return res
}

const runHandler = async (handler, req) => {
  const res = makeRes()
  let err = null
  await handler(req, res, e => { err = e })
  if (err) throw err
  return res
}

test('guest join without x-guest-token or player_guest_id auto-generates UUID and stores SHA-256 session', async () => {
  const { controller, guestSessions, socketMiddleware } = createHarness()
  const res = await runHandler(controller.joinGame, {
    params: { code: 'ROOM1' },
    body: { player_name: 'Auto Guest' },
    header: () => undefined
  })

  assert.equal(res.statusCode, 201)
  const { player, socketToken, guestToken } = res.body.data
  assert.match(player.player_guest_id, /^[0-9a-f-]{36}$/i)
  assert.equal(typeof socketToken, 'string')
  assert.match(guestToken, /^[A-Za-z0-9_-]{43}$/)

  const stored = guestSessions.get(player.player_guest_id)
  assert.ok(stored)
  assert.equal(stored.token_hash, socketMiddleware.hashGuestToken(guestToken))
  assert.notEqual(stored.token_hash, guestToken)
  assert.equal(stored.revoked_at, null)
})

test('guest join without x-guest-token can claim a brand-new player_guest_id', async () => {
  const { controller, guestSessions } = createHarness()
  const freshUuid = '11111111-1111-4111-8111-111111111111'
  const res = await runHandler(controller.joinGame, {
    params: { code: 'ROOM1' },
    body: { player_name: 'Claim Guest', player_guest_id: freshUuid },
    header: () => undefined
  })

  assert.equal(res.statusCode, 201)
  assert.equal(res.body.data.player.player_guest_id, freshUuid)
  assert.ok(guestSessions.has(freshUuid))
})

test('guest join without x-guest-token rejects UUID already used in guest_sessions or player_sessions with 403', async () => {
  const { controller, playerSessions } = createHarness()
  const claimedUuid = '22222222-2222-4222-8222-222222222222'
  await runHandler(controller.joinGame, {
    params: { code: 'ROOM1' },
    body: { player_name: 'Original Guest', player_guest_id: claimedUuid },
    header: () => undefined
  })

  await assert.rejects(
    runHandler(controller.joinGame, {
      params: { code: 'ROOM1' },
      body: { player_name: 'Hijacker', player_guest_id: claimedUuid },
      header: () => undefined
    }),
    { statusCode: 403, code: 'GAME_FORBIDDEN' }
  )

  const legacyUuid = '33333333-3333-4333-8333-333333333333'
  playerSessions.push({
    id: 99,
    game_session_id: 42,
    player_id: null,
    player_guest_id: legacyUuid,
    player_name: 'Legacy Guest',
    deleted_at: new Date()
  })

  await assert.rejects(
    runHandler(controller.joinGame, {
      params: { code: 'ROOM1' },
      body: { player_name: 'Legacy Hijacker', player_guest_id: legacyUuid },
      header: () => undefined
    }),
    { statusCode: 403, code: 'GAME_FORBIDDEN' }
  )
})

test('concurrent claims of the same fresh UUID without x-guest-token allow only one winner', async () => {
  const { controller } = createHarness()
  const raceUuid = '44444444-4444-4444-8444-444444444444'
  const makeReq = name => ({
    params: { code: 'ROOM1' },
    body: { player_name: name, player_guest_id: raceUuid },
    header: () => undefined
  })

  const results = await Promise.allSettled([
    runHandler(controller.joinGame, makeReq('First')),
    runHandler(controller.joinGame, makeReq('Second'))
  ])

  const fulfilled = results.filter(r => r.status === 'fulfilled')
  const rejected = results.filter(r => r.status === 'rejected')
  assert.equal(fulfilled.length, 1)
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].reason.statusCode, 403)
  assert.equal(rejected[0].reason.code, 'GAME_FORBIDDEN')
})

test('guest rejoin with x-guest-token reuses guest session and rejects mismatched body UUID', async () => {
  const { controller } = createHarness()
  const first = await runHandler(controller.joinGame, {
    params: { code: 'ROOM1' },
    body: { player_name: 'Rejoin Guest' },
    header: () => undefined
  })
  const { player, guestToken } = first.body.data

  const rejoined = await runHandler(controller.joinGame, {
    params: { code: 'ROOM1' },
    body: { player_name: 'Rejoin Guest' },
    header: name => (name.toLowerCase() === 'x-guest-token' ? guestToken : undefined)
  })
  assert.equal(rejoined.body.data.player.id, player.id)
  assert.equal(rejoined.body.data.player.player_guest_id, player.player_guest_id)
  assert.equal(rejoined.body.data.guestToken, guestToken)

  await assert.rejects(
    runHandler(controller.joinGame, {
      params: { code: 'ROOM1' },
      body: { player_name: 'Rejoin Guest', player_guest_id: '55555555-5555-4555-8555-555555555555' },
      header: name => (name.toLowerCase() === 'x-guest-token' ? guestToken : undefined)
    }),
    { statusCode: 403, code: 'GAME_FORBIDDEN' }
  )

  await assert.rejects(
    runHandler(controller.joinGame, {
      params: { code: 'ROOM1' },
      body: { player_name: 'Bad Token Guest' },
      header: name => (name.toLowerCase() === 'x-guest-token' ? 'invalid-token' : undefined)
    }),
    { statusCode: 401, code: 'GAME_AUTH_REQUIRED' }
  )
})

test('rotate issues new token, extends expiry, and invalidates old token across history/join/rotate', async () => {
  const { controller, service, guestSessions } = createHarness()
  const originalGetPlayHistory = service.getPlayHistory
  let seenViewer = null
  service.getPlayHistory = async viewer => {
    seenViewer = viewer
    return { items: [], nextCursor: null, hasMore: false }
  }

  const joined = await runHandler(controller.joinGame, {
    params: { code: 'ROOM1' },
    body: { player_name: 'Rotate Guest' },
    header: () => undefined
  })
  const guestId = joined.body.data.player.player_guest_id
  const oldToken = joined.body.data.guestToken
  guestSessions.get(guestId).expires_at = new Date(Date.now() + 60_000)

  const rotated = await runHandler(controller.rotateGuestSession, {
    header: name => (name.toLowerCase() === 'x-guest-token' ? oldToken : undefined)
  })
  assert.equal(rotated.statusCode, 200)
  const newToken = rotated.body.data.guestToken
  assert.notEqual(newToken, oldToken)
  assert.ok(new Date(rotated.body.data.expiresAt).getTime() > Date.now() + 60_000)

  // Old token is rejected everywhere
  await assert.rejects(
    runHandler(controller.getHistory, {
      validatedQuery: { role: 'played', limit: 20, include_total: false },
      header: name => (name.toLowerCase() === 'x-guest-token' ? oldToken : undefined)
    }),
    { statusCode: 401, code: 'GAME_AUTH_REQUIRED' }
  )
  await assert.rejects(
    runHandler(controller.rotateGuestSession, {
      header: name => (name.toLowerCase() === 'x-guest-token' ? oldToken : undefined)
    }),
    { statusCode: 401, code: 'GAME_AUTH_REQUIRED' }
  )

  // New token resolves the same guestId
  await runHandler(controller.getHistory, {
    validatedQuery: { role: 'played', limit: 20, include_total: false },
    header: name => (name.toLowerCase() === 'x-guest-token' ? newToken : undefined)
  })
  assert.deepEqual(seenViewer, { userId: null, guestId })
  service.getPlayHistory = originalGetPlayHistory
})

test('revoke marks session revoked and returns 401 on history, join, rotate, and subsequent revoke', async () => {
  const { controller, guestSessions } = createHarness()
  const joined = await runHandler(controller.joinGame, {
    params: { code: 'ROOM1' },
    body: { player_name: 'Revoke Guest' },
    header: () => undefined
  })
  const guestId = joined.body.data.player.player_guest_id
  const guestToken = joined.body.data.guestToken

  const revoked = await runHandler(controller.revokeGuestSession, {
    header: name => (name.toLowerCase() === 'x-guest-token' ? guestToken : undefined)
  })
  assert.equal(revoked.statusCode, 200)
  assert.deepEqual(revoked.body.data, { revoked: true })
  assert.ok(guestSessions.get(guestId).revoked_at instanceof Date)

  const tokenHeader = name => (name.toLowerCase() === 'x-guest-token' ? guestToken : undefined)
  await assert.rejects(
    runHandler(controller.getHistory, {
      validatedQuery: { role: 'played', limit: 20, include_total: false },
      header: tokenHeader
    }),
    { statusCode: 401, code: 'GAME_AUTH_REQUIRED' }
  )
  await assert.rejects(
    runHandler(controller.joinGame, {
      params: { code: 'ROOM1' },
      body: { player_name: 'Revoke Guest' },
      header: tokenHeader
    }),
    { statusCode: 401, code: 'GAME_AUTH_REQUIRED' }
  )
  await assert.rejects(
    runHandler(controller.rotateGuestSession, { header: tokenHeader }),
    { statusCode: 401, code: 'GAME_AUTH_REQUIRED' }
  )
  await assert.rejects(
    runHandler(controller.revokeGuestSession, { header: tokenHeader }),
    { statusCode: 401, code: 'GAME_AUTH_REQUIRED' }
  )

  // Missing token also fails with 401
  await assert.rejects(
    runHandler(controller.rotateGuestSession, { header: () => undefined }),
    { statusCode: 401, code: 'GAME_AUTH_REQUIRED' }
  )
  await assert.rejects(
    runHandler(controller.revokeGuestSession, { header: () => undefined }),
    { statusCode: 401, code: 'GAME_AUTH_REQUIRED' }
  )
})

test('expired guest session is rejected with 401 and removed by cleanupExpiredGuestSessions', async () => {
  const { controller, repo, guestSessions } = createHarness()
  const joined = await runHandler(controller.joinGame, {
    params: { code: 'ROOM1' },
    body: { player_name: 'Expired Guest' },
    header: () => undefined
  })
  const guestId = joined.body.data.player.player_guest_id
  const guestToken = joined.body.data.guestToken

  guestSessions.get(guestId).expires_at = new Date(Date.now() - 1000)

  await assert.rejects(
    runHandler(controller.getHistory, {
      validatedQuery: { role: 'played', limit: 20, include_total: false },
      header: name => (name.toLowerCase() === 'x-guest-token' ? guestToken : undefined)
    }),
    { statusCode: 401, code: 'GAME_AUTH_REQUIRED' }
  )

  await repo.cleanupExpiredGuestSessions()
  assert.equal(guestSessions.has(guestId), false)
})

test('guest-session routes are declared before /:code and hourly cleanup is wired in app.ts', () => {
  const routeSrc = fs.readFileSync(path.join(base, 'src/modules/game/game.route.ts'), 'utf8')
  const rotateIdx = routeSrc.indexOf("'/guest-session/rotate'")
  const revokeIdx = routeSrc.indexOf("'/guest-session/revoke'")
  const codeIdx = routeSrc.indexOf("'/:code'")
  assert.ok(rotateIdx > -1 && revokeIdx > -1 && codeIdx > -1)
  assert.ok(rotateIdx < codeIdx && revokeIdx < codeIdx)

  const appSrc = fs.readFileSync(path.join(base, 'src/app.ts'), 'utf8')
  assert.match(appSrc, /cleanupExpiredGuestSessions/)
})
