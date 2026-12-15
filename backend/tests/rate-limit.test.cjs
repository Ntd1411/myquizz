const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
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

function createMockRedis({ status = 'ready' } = {}) {
  const counts = new Map()
  return {
    status,
    counts,
    eval: async (_script, _numKeys, key) => {
      const nextCount = (counts.get(key) || 0) + 1
      counts.set(key, nextCount)
      return nextCount
    },
    pttl: async () => 60_000,
    decr: async key => {
      const current = counts.get(key) || 0
      const nextCount = Math.max(0, current - 1)
      counts.set(key, nextCount)
      return nextCount
    }
  }
}

function loadRateLimiters(redis) {
  return load('shared/middlewares/rate.limit.middleware.ts', {
    '../../infrastructure/cache/redis.client.js': {
      __esModule: true,
      default: { getInstance: () => redis }
    }
  })
}

async function runLimiter(middleware, { ip = '203.0.113.10', statusCode = 200 } = {}) {
  const req = { ip, socket: { remoteAddress: ip } }
  const res = new EventEmitter()
  res.statusCode = statusCode
  res.headers = {}
  res.setHeader = (name, value) => {
    res.headers[name] = value
  }

  const err = await new Promise(resolve => {
    middleware(req, res, resolve)
  })
  if (!err) {
    res.emit('finish')
    await new Promise(resolve => setImmediate(resolve))
  }
  return { err, res }
}

test('auth routes bind independent limiters and preserve authRateLimiter alias', () => {
  const redis = createMockRedis()
  const limiters = loadRateLimiters(redis)
  assert.equal(limiters.authRateLimiter, limiters.authLoginRateLimiter)

  const noop = () => {}
  const { authRouter } = load('modules/auth/auth.route.ts', {
    '../../shared/validators/validator.js': { validateBody: () => noop },
    './auth.schema.js': { loginSchema: {}, registerSchema: {} },
    './auth.controller.js': {
      login: noop,
      register: noop,
      refreshToken: noop,
      logout: noop,
      googleCallback: noop,
      googleRedirect: noop,
      googleOneTap: noop
    },
    '../../shared/middlewares/rate.limit.middleware.js': limiters,
    './auth.middleware.js': { authMiddleware: noop }
  })

  const handlersByRoute = new Map()
  for (const layer of authRouter.stack) {
    if (!layer.route) continue
    for (const [method, enabled] of Object.entries(layer.route.methods)) {
      if (!enabled) continue
      handlersByRoute.set(
        `${method.toUpperCase()} ${layer.route.path}`,
        layer.route.stack.map(entry => entry.handle)
      )
    }
  }

  assert.ok(handlersByRoute.get('POST /login').includes(limiters.authLoginRateLimiter))
  assert.ok(handlersByRoute.get('POST /register').includes(limiters.authLoginRateLimiter))
  assert.ok(handlersByRoute.get('POST /refresh').includes(limiters.authRefreshRateLimiter))
  assert.ok(handlersByRoute.get('GET /google/callback').includes(limiters.authOAuthRateLimiter))
  assert.ok(handlersByRoute.get('POST /google/one-tap').includes(limiters.authOAuthRateLimiter))
})

test('login and refresh use separate buckets so exhausting login does not block refresh', async () => {
  const redis = createMockRedis()
  const { authLoginRateLimiter, authRefreshRateLimiter, authOAuthRateLimiter } = loadRateLimiters(redis)

  for (let i = 0; i < 15; i++) {
    const { err } = await runLimiter(authLoginRateLimiter, { statusCode: 401 })
    assert.equal(err, undefined)
  }

  const blockedLogin = await runLimiter(authLoginRateLimiter, { statusCode: 401 })
  assert.equal(blockedLogin.err.statusCode, 429)
  assert.equal(blockedLogin.err.code, 'RATE_LIMITED')

  const refreshResult = await runLimiter(authRefreshRateLimiter, { statusCode: 200 })
  assert.equal(refreshResult.err, undefined)

  const oauthResult = await runLimiter(authOAuthRateLimiter, { statusCode: 200 })
  assert.equal(oauthResult.err, undefined)
})

test('successful 2xx login requests do not consume login quota while failed attempts lock at 429', async () => {
  const redis = createMockRedis()
  const { authLoginRateLimiter } = loadRateLimiters(redis)

  for (let i = 0; i < 20; i++) {
    const { err } = await runLimiter(authLoginRateLimiter, { statusCode: 200 })
    assert.equal(err, undefined)
  }

  for (let i = 0; i < 15; i++) {
    const { err } = await runLimiter(authLoginRateLimiter, { statusCode: 401 })
    assert.equal(err, undefined)
  }

  const blocked = await runLimiter(authLoginRateLimiter, { statusCode: 401 })
  assert.equal(blocked.err.statusCode, 429)
  assert.equal(blocked.err.code, 'RATE_LIMITED')
})

test('refresh and oauth limiters enforce their own thresholds with 429 RATE_LIMITED', async () => {
  const redis = createMockRedis()
  const { authRefreshRateLimiter, authOAuthRateLimiter } = loadRateLimiters(redis)

  for (let i = 0; i < 30; i++) {
    const { err } = await runLimiter(authRefreshRateLimiter, { statusCode: 200 })
    assert.equal(err, undefined)
  }
  const blockedRefresh = await runLimiter(authRefreshRateLimiter, { statusCode: 200 })
  assert.equal(blockedRefresh.err.statusCode, 429)
  assert.equal(blockedRefresh.err.code, 'RATE_LIMITED')

  for (let i = 0; i < 20; i++) {
    const { err } = await runLimiter(authOAuthRateLimiter, { statusCode: 200 })
    assert.equal(err, undefined)
  }
  const blockedOAuth = await runLimiter(authOAuthRateLimiter, { statusCode: 200 })
  assert.equal(blockedOAuth.err.statusCode, 429)
  assert.equal(blockedOAuth.err.code, 'RATE_LIMITED')
})

test('when Redis is down, fallback RAM counters stay isolated, rollback 2xx logins, and return 429', async () => {
  let redisCalls = 0
  const redis = {
    status: 'reconnecting',
    eval: async () => {
      redisCalls++
      throw new Error('Redis is down')
    }
  }
  const { authLoginRateLimiter, authRefreshRateLimiter } = loadRateLimiters(redis)

  // 2xx responses roll back the fallback attempt counter when skipSuccessfulRequests is true
  for (let i = 0; i < 20; i++) {
    const { err } = await runLimiter(authLoginRateLimiter, { statusCode: 200 })
    assert.equal(err, undefined)
  }

  // 15 failed logins succeed, 16th returns 429 RATE_LIMITED
  for (let i = 0; i < 15; i++) {
    const { err } = await runLimiter(authLoginRateLimiter, { statusCode: 401 })
    assert.equal(err, undefined)
  }
  const blockedLogin = await runLimiter(authLoginRateLimiter, { statusCode: 401 })
  assert.equal(blockedLogin.err.statusCode, 429)
  assert.equal(blockedLogin.err.code, 'RATE_LIMITED')

  // Refresh bucket remains unaffected and enforces its 30-request limit in RAM
  for (let i = 0; i < 30; i++) {
    const { err } = await runLimiter(authRefreshRateLimiter, { statusCode: 200 })
    assert.equal(err, undefined)
  }
  const blockedRefresh = await runLimiter(authRefreshRateLimiter, { statusCode: 200 })
  assert.equal(blockedRefresh.err.statusCode, 429)
  assert.equal(blockedRefresh.err.code, 'RATE_LIMITED')

  assert.equal(redisCalls, 0)
})
