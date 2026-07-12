import { generateText, NoObjectGeneratedError, Output } from 'ai'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { ZodError } from 'zod'
import { SYSTEM_PROMPTS } from '../../shared/ai-prompts'
import {
  FIT_ANALYSIS_RESPONSE_SCHEMA_NAME,
  fitAssessmentResultSchema,
  type FitAssessmentErrorCode,
} from '../../shared/fit-analysis'
import {
  DEFAULT_CHAT_MODEL,
  FIT_ANALYSIS_MODELS,
  getChatModelFallbackChain,
} from '../../shared/models'
import type { Env } from '../core-utils'
import {
  createGatewayChatStructuredModel,
  createTextGatewayModel,
  logAiFailure,
  resolveAiGatewayProviderConfig,
  withModelFallback,
  type AiGatewayProviderConfig,
} from '../model-utils'
import {
  applyResponseHeaders,
  evaluateRateLimit,
  getAiIpRateLimit,
  getAiTenantRateLimit,
  getFitAnalyzeBodyLimitBytes,
  getRateLimitWindowSeconds,
  getTenantContextFromRequest,
  hasValidChatChallengeLease,
  parseJsonBodyWithLimit,
  secureCompare,
  verifyTurnstileToken,
  type TenantSecurityContext,
} from '../security'

type AppContext = Context<{ Bindings: Env }>
type ErrorStatusCode = 400 | 403 | 404 | 413 | 429 | 500 | 503
type ParsedBodyErrorStatusCode = 400 | 413

const getParsedBodyErrorStatus = (status: number | undefined): ParsedBodyErrorStatusCode =>
  status === 413 ? 413 : 400

interface AiRouteGuardOptions {
  bodyLimit: number
  rateLimitKey: 'analyze-fit'
  missingSecurityCode?: FitAssessmentErrorCode
  invalidRequestCode?: FitAssessmentErrorCode
  requestTooLargeCode?: FitAssessmentErrorCode
}

interface AiRouteFailure {
  status: ErrorStatusCode
  error: string
  code?: FitAssessmentErrorCode
}

type AiRouteGuardResult<TBody> =
  | {
      ok: true
      body: TBody
    }
  | {
      ok: false
      failure: AiRouteFailure
    }

type AiProviderResult =
  | {
      ok: true
      config: AiGatewayProviderConfig
    }
  | {
      ok: false
      failure: AiRouteFailure
    }

type TenantContextResult =
  | {
      ok: true
      context: TenantSecurityContext
    }
  | {
      ok: false
      failure: AiRouteFailure
    }

const createAiRouteFailure = (
  status: ErrorStatusCode,
  error: string,
  code?: FitAssessmentErrorCode
): AiRouteFailure => ({
  status,
  error,
  code,
})

const jsonAiRouteFailure = (c: AppContext, failure: AiRouteFailure, includeCode = false) =>
  c.json(
    includeCode && failure.code
      ? { success: false, code: failure.code, error: failure.error }
      : { success: false, error: failure.error },
    failure.status
  )

const requireTenantContext = (
  c: AppContext,
  missingSecurityCode?: FitAssessmentErrorCode
): TenantContextResult => {
  const context = getTenantContextFromRequest(c)
  if (!context) {
    return {
      ok: false,
      failure: createAiRouteFailure(500, 'Missing security context', missingSecurityCode),
    }
  }

  return {
    ok: true,
    context,
  }
}

const guardAiRouteRequest = async <TBody>(
  c: AppContext,
  options: AiRouteGuardOptions
): Promise<AiRouteGuardResult<TBody>> => {
  const tenantContextResult = requireTenantContext(c, options.missingSecurityCode)
  if (tenantContextResult.ok === false) {
    return {
      ok: false,
      failure: tenantContextResult.failure,
    }
  }
  const { context: tenantContext } = tenantContextResult

  const turnstile = await verifyTurnstileToken(c.env, tenantContext.clientIp, {
    // Browser rides the shared challenge lease (cookie); the per-request token
    // stays as a fallback for direct/non-browser callers.
    verified: await hasValidChatChallengeLease(c, tenantContext.tenantId),
    token: c.req.header('x-turnstile-token')?.trim(),
  })
  if (turnstile.ok === false) {
    return {
      ok: false,
      failure: createAiRouteFailure(turnstile.status, turnstile.error, turnstile.code),
    }
  }

  const rateLimit = await evaluateRateLimit(c.env, tenantContext.tenantId, tenantContext.clientIp, {
    key: options.rateLimitKey,
    perTenant: getAiTenantRateLimit(c.env),
    perIp: getAiIpRateLimit(c.env),
    windowSeconds: getRateLimitWindowSeconds(c.env),
  })
  applyResponseHeaders(c, rateLimit.headers)
  if (rateLimit.ok === false) {
    return {
      ok: false,
      failure: createAiRouteFailure(rateLimit.status, rateLimit.error, rateLimit.code),
    }
  }

  const parsed = await parseJsonBodyWithLimit<TBody>(c.req.raw, options.bodyLimit)
  if (!parsed.ok) {
    const status = getParsedBodyErrorStatus(parsed.status)
    return {
      ok: false,
      failure: createAiRouteFailure(
        status,
        parsed.error ?? 'Invalid request body',
        status === 413 ? options.requestTooLargeCode : options.invalidRequestCode
      ),
    }
  }

  return {
    ok: true,
    body: parsed.data as TBody,
  }
}

const getAiProvider = (
  c: AppContext,
  unavailableCode?: FitAssessmentErrorCode
): AiProviderResult => {
  const apiKey = c.env.CF_AI_API_KEY?.trim()
  const baseURL = c.env.CF_AI_BASE_URL?.trim()
  const providerConfig = resolveAiGatewayProviderConfig({ apiKey, baseURL })
  if (!providerConfig) {
    return {
      ok: false,
      failure: createAiRouteFailure(503, 'AI integration is not configured', unavailableCode),
    }
  }

  return {
    ok: true,
    config: providerConfig,
  }
}

const createRetryableError = (message: string): Error & { isRetryable: true } =>
  Object.assign(new Error(message), {
    isRetryable: true as const,
  })

// One-shot AI calls should never hang on a slow model. Gemini answers in well
// under this; a slower model fails over (or fails fast on the last attempt) so the
// recruiter UX degrades gracefully instead of stalling.
const ONE_SHOT_MODEL_TIMEOUT_MS = 15_000

const isStructuredFitAssessmentError = (error: unknown): boolean =>
  NoObjectGeneratedError.isInstance(error) || error instanceof ZodError

export const getStructuredFitAssessment = async (provider: AiGatewayProviderConfig, jd: string) => {
  // Keep helper-route fallback app-side and disable AI SDK internal retries so
  // one-shot requests still fail over across the shared model order predictably.
  return withModelFallback(
    undefined,
    async (model, abortSignal) => {
      const result = await generateText({
        model: createGatewayChatStructuredModel(provider, model, {
          supportsStructuredOutputs: true,
        }),
        system: SYSTEM_PROMPTS.FIT_ASSESSOR,
        prompt: `Analyze fit for this JD:\n${jd}`,
        abortSignal,
        maxRetries: 0,
        output: Output.object({
          schema: fitAssessmentResultSchema,
          name: FIT_ANALYSIS_RESPONSE_SCHEMA_NAME,
        }),
      })

      if (result.finishReason !== 'stop') {
        throw createRetryableError(
          `Fit analysis returned non-stop finish reason: ${result.finishReason}`
        )
      }

      return result.output
    },
    {
      candidates: FIT_ANALYSIS_MODELS,
      isRetriableError: isStructuredFitAssessmentError,
      perAttemptTimeoutMs: ONE_SHOT_MODEL_TIMEOUT_MS,
    }
  )
}

// Liveness probe for the AI gateway auth path. A real 1-token completion is the
// only fully representative check that CF_AI_API_KEY still authenticates; a
// SUCCESS is cached so repeated monitor/smoke hits cost at most one probe per TTL.
const AI_HEALTH_CACHE_TTL_MS = 60_000
const AI_HEALTH_PROBE_TIMEOUT_MS = 8_000

type AiHealthSnapshot = {
  at: number
  body: Record<string, unknown>
}

// Best-effort per-isolate cache of the last SUCCESSFUL probe only. Failures are
// never cached: they cost no model tokens (auth rejection / timeout), and caching
// them would make the deploy smoke's retries reuse a stale 503 from the same
// isolate instead of re-probing, and would stretch a fixed key's recovery window.
let cachedAiHealth: AiHealthSnapshot | null = null

// Probe the SAME ordered model chain production traffic uses (gateway-side
// fallback), not just the primary: a primary-model-only outage that chat and
// fit analysis survive via fallback must not read as "AI down" — and must
// not fail deploys. A gateway-auth drift still fails identically either way,
// because the key gates every model behind the gateway.
const probeAiGatewayHealth = async (
  provider: AiGatewayProviderConfig
): Promise<{ latencyMs: number; model: string }> => {
  const startedAt = Date.now()
  const result = await generateText({
    model: createTextGatewayModel(provider, getChatModelFallbackChain(DEFAULT_CHAT_MODEL)),
    prompt: 'ping',
    maxOutputTokens: 1,
    maxRetries: 0,
    abortSignal: AbortSignal.timeout(AI_HEALTH_PROBE_TIMEOUT_MS),
  })
  return {
    latencyMs: Date.now() - startedAt,
    model: result.response.modelId || DEFAULT_CHAT_MODEL,
  }
}

const isAiHealthTokenAuthorized = (c: AppContext): boolean => {
  const expectedToken = c.env.AI_HEALTH_TOKEN?.trim()
  if (!expectedToken) {
    // Unset → open probe (cost-bounded by the cache). Set the secret to require a token.
    return true
  }

  const providedToken = (c.req.header('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim()
  return providedToken.length > 0 && secureCompare(providedToken, expectedToken)
}

export const registerAiRoutes = (
  app: Hono<{ Bindings: Env }>,
  withTenantSecurity: MiddlewareHandler<{ Bindings: Env }>
): void => {
  // No tenant/Turnstile gate: an external uptime monitor carries neither. Its own
  // optional bearer token guards it, and it must never be CDN-cached.
  app.get('/api/health/ai', async (c) => {
    c.header('Cache-Control', 'no-store')

    if (!isAiHealthTokenAuthorized(c)) {
      return c.json({ success: false, error: 'Unauthorized' }, 401)
    }

    const now = Date.now()
    if (cachedAiHealth && now - cachedAiHealth.at < AI_HEALTH_CACHE_TTL_MS) {
      return c.json(cachedAiHealth.body, 200)
    }

    const provider = resolveAiGatewayProviderConfig({
      apiKey: c.env.CF_AI_API_KEY?.trim(),
      baseURL: c.env.CF_AI_BASE_URL?.trim(),
    })
    if (!provider) {
      // Config-shape problem (missing/malformed key or base URL), not a live-auth failure.
      return c.json(
        {
          success: false,
          code: 'AI_NOT_CONFIGURED',
          error: 'AI integration is not configured',
        },
        503
      )
    }

    try {
      const { latencyMs, model } = await probeAiGatewayHealth(provider)
      const body = { success: true, data: { ok: true, model, latencyMs } }
      cachedAiHealth = { at: now, body }
      return c.json(body, 200)
    } catch (error) {
      const authFailure = logAiFailure('health probe', error, '[AI_HEALTH_PROBE_FAILED]')
      return c.json(
        {
          success: false,
          code: authFailure ? 'AI_GATEWAY_AUTH_FAILURE' : 'AI_PROBE_FAILED',
          error: authFailure ? 'AI gateway authentication failed' : 'AI health probe failed',
        },
        503
      )
    }
  })

  app.use('/api/analyze-fit', withTenantSecurity)

  app.post('/api/analyze-fit', async (c) => {
    try {
      const bodyLimit = getFitAnalyzeBodyLimitBytes(c.env)
      const prepared = await guardAiRouteRequest<{ jd?: unknown }>(c, {
        bodyLimit,
        rateLimitKey: 'analyze-fit',
        missingSecurityCode: 'ANALYSIS_UNAVAILABLE',
        invalidRequestCode: 'INVALID_REQUEST',
        requestTooLargeCode: 'REQUEST_TOO_LARGE',
      })
      if (prepared.ok === false) {
        return jsonAiRouteFailure(c, prepared.failure, true)
      }

      const jd = typeof prepared.body.jd === 'string' ? prepared.body.jd.trim() : ''
      if (!jd) {
        return jsonAiRouteFailure(
          c,
          createAiRouteFailure(400, 'jd is required', 'MISSING_JOB_DESCRIPTION'),
          true
        )
      }

      const provider = getAiProvider(c, 'ANALYSIS_UNAVAILABLE')
      if (provider.ok === false) {
        return jsonAiRouteFailure(c, provider.failure, true)
      }

      const fitAssessment = await getStructuredFitAssessment(provider.config, jd)
      return c.json({
        success: true,
        data: fitAssessment,
      })
    } catch (error) {
      logAiFailure('analyze-fit', error, 'Fit analysis error:')
      return jsonAiRouteFailure(
        c,
        createAiRouteFailure(500, 'Failed to analyze fit', 'ANALYSIS_FAILED'),
        true
      )
    }
  })
}
