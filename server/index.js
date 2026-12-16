import dotenv from 'dotenv'
import express from 'express'
import path from 'path'
import { fileURLToPath } from 'url'

dotenv.config()

const app = express()
const port = Number(process.env.PORT || 8787)
const defaultAiProvider = String(process.env.AI_PROVIDER || 'anthropic').toLowerCase()
const anthropicApiKey = process.env.ANTHROPIC_API_KEY
const anthropicModel = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5'
const openAiApiKey = process.env.OPENAI_API_KEY
const openAiModel = process.env.OPENAI_MODEL || 'gpt-4.1-mini'
const openAiBaseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '')
const isProduction = process.env.NODE_ENV === 'production'
function buildSystemPrompt(houseName) {
  const name = typeof houseName === 'string' && houseName.trim() ? houseName.trim() : 'Goldman Sachs'
  return `You are a senior equity analyst at ${name} with 20 years of experience. You produce detailed, professional equity research screening reports in strict JSON format. You respond ONLY with a valid JSON object - no preamble, no markdown, no backticks. The JSON must be complete and parseable.`
}

function parseMoney(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[^0-9.-]/g, '')
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? parsed : null
}

const CURRENCY_SYMBOLS = { USD: '$', GBP: '£', EUR: '€', JPY: '¥', ILS: '₪', CHF: 'CHF ' }

// Yahoo quotes London and Tel Aviv listings in minor units (pence, agorot).
const MINOR_CURRENCY_UNITS = { GBp: 'GBP', GBX: 'GBP', ILA: 'ILS' }

function toMajorCurrency(price, currency) {
  const code = String(currency || 'USD')
  const major = MINOR_CURRENCY_UNITS[code]
  if (major) return { price: typeof price === 'number' ? price / 100 : price, currency: major }
  return { price, currency: code.toUpperCase() }
}

function formatPrice(value, currency = 'USD') {
  if (!Number.isFinite(value)) return null
  const code = String(currency || 'USD').toUpperCase()
  const symbol = CURRENCY_SYMBOLS[code] ?? `${code} `
  return `${symbol}${value.toFixed(2)}`
}

function getFallbackTargetPercents(rating) {
  const normalized = String(rating || '').trim().toUpperCase()
  if (normalized === 'STRONG BUY') return { up: 0.3, down: 0.15 }
  if (normalized === 'BUY') return { up: 0.2, down: 0.12 }
  return { up: 0.12, down: 0.1 }
}

function reconcileTargetsWithLivePrice(stock, livePrice, currency = 'USD') {
  if (!stock || typeof stock !== 'object' || !Number.isFinite(livePrice) || livePrice <= 0) return stock

  const modelCurrent = parseMoney(stock.currentPrice)
  const modelBull = parseMoney(stock.bullTarget)
  const modelBear = parseMoney(stock.bearTarget)

  let nextBull = modelBull
  let nextBear = modelBear

  // If model targets are coherent around model current price but stale versus live,
  // rescale the same upside/downside ratios around live price.
  const modelIsCoherent =
    Number.isFinite(modelCurrent) &&
    modelCurrent > 0 &&
    Number.isFinite(modelBull) &&
    Number.isFinite(modelBear) &&
    modelBull > modelCurrent &&
    modelBear < modelCurrent

  if (modelIsCoherent) {
    nextBull = livePrice * (modelBull / modelCurrent)
    nextBear = livePrice * (modelBear / modelCurrent)
  }

  // If still not coherent, generate conservative fallback targets from rating.
  if (!(Number.isFinite(nextBull) && Number.isFinite(nextBear) && nextBull > livePrice && nextBear < livePrice)) {
    const fallback = getFallbackTargetPercents(stock.rating)
    nextBull = livePrice * (1 + fallback.up)
    nextBear = livePrice * (1 - fallback.down)
  }

  // Rescale entry zone and stop loss by the same ratio as the price moved.
  let nextEntryLow = parseMoney(stock.entryLow)
  let nextEntryHigh = parseMoney(stock.entryHigh)
  let nextStopLoss = parseMoney(stock.stopLoss)
  if (modelIsCoherent) {
    const scale = livePrice / modelCurrent
    if (Number.isFinite(nextEntryLow) && nextEntryLow > 0) nextEntryLow = nextEntryLow * scale
    if (Number.isFinite(nextEntryHigh) && nextEntryHigh > 0) nextEntryHigh = nextEntryHigh * scale
    if (Number.isFinite(nextStopLoss) && nextStopLoss > 0) nextStopLoss = nextStopLoss * scale
  }

  return {
    ...stock,
    currentPrice: formatPrice(livePrice, currency),
    bullTarget: formatPrice(nextBull, currency),
    bearTarget: formatPrice(nextBear, currency),
    bullPct: 85,
    currentPct: 45,
    bearPct: 10,
    ...(Number.isFinite(nextEntryLow) && nextEntryLow > 0 ? { entryLow: formatPrice(nextEntryLow, currency) } : {}),
    ...(Number.isFinite(nextEntryHigh) && nextEntryHigh > 0 ? { entryHigh: formatPrice(nextEntryHigh, currency) } : {}),
    ...(Number.isFinite(nextStopLoss) && nextStopLoss > 0 ? { stopLoss: formatPrice(nextStopLoss, currency) } : {}),
  }
}

// Yahoo exchange suffixes (CSPX.L, IWDA.AS, TEVA.TA). These must stay as they are.
const YAHOO_EXCHANGE_SUFFIXES = new Set([
  'L', 'IL', 'AS', 'DE', 'F', 'PA', 'MI', 'MC', 'SW', 'BR', 'VI', 'LS', 'IR', 'CO', 'ST', 'HE', 'OL',
  'TO', 'V', 'NE', 'AX', 'NZ', 'HK', 'T', 'SI', 'KS', 'KQ', 'TW', 'SS', 'SZ', 'NS', 'BO', 'TA', 'SA', 'MX', 'JO',
])

function normalizeTickerForYahoo(ticker) {
  const symbol = String(ticker || '').trim().toUpperCase()
  const dot = symbol.lastIndexOf('.')
  if (dot > 0 && YAHOO_EXCHANGE_SUFFIXES.has(symbol.slice(dot + 1))) return symbol
  // US share classes use a dash on Yahoo: BRK.B -> BRK-B.
  return symbol.replace(/\./g, '-')
}

async function fetchYahooQuotes(tickers) {
  const uniqueTickers = [...new Set((tickers || []).map((t) => String(t || '').trim().toUpperCase()).filter(Boolean))]
  if (!uniqueTickers.length) return {}

  const yahooSymbols = uniqueTickers.map(normalizeTickerForYahoo)
  const byYahooSymbol = new Map()

  const quoteUrl = `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(yahooSymbols.join(','))}`
  const quoteResponse = await fetch(quoteUrl).catch(() => null)

  if (quoteResponse?.ok) {
    const payload = await quoteResponse.json().catch(() => ({}))
    const results = payload?.quoteResponse?.result || []
    for (const row of results) {
      const symbol = String(row?.symbol || '').toUpperCase()
      if (!symbol) continue
      byYahooSymbol.set(symbol, {
        price: typeof row?.regularMarketPrice === 'number' ? row.regularMarketPrice : null,
        changePct: typeof row?.regularMarketChangePercent === 'number' ? row.regularMarketChangePercent : null,
        change: typeof row?.regularMarketChange === 'number' ? row.regularMarketChange : null,
        currency: row?.currency || 'USD',
        asOf: row?.regularMarketTime ? new Date(row.regularMarketTime * 1000).toISOString() : null,
        marketState: row?.marketState || null,
      })
    }
  }

  // Fallback: query chart endpoint for symbols missing from quote endpoint.
  const missingSymbols = yahooSymbols.filter((symbol) => {
    const row = byYahooSymbol.get(symbol)
    return !row || typeof row.price !== 'number'
  })

  if (missingSymbols.length) {
    const chartResults = await Promise.all(
      missingSymbols.map(async (symbol) => {
        const chartUrl = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d`
        const chartResponse = await fetch(chartUrl).catch(() => null)
        if (!chartResponse?.ok) return null
        const payload = await chartResponse.json().catch(() => ({}))
        const meta = payload?.chart?.result?.[0]?.meta
        if (!meta || typeof meta.regularMarketPrice !== 'number') return null
        return {
          symbol,
          quote: {
            price: meta.regularMarketPrice,
            changePct:
              typeof meta.regularMarketPrice === 'number' && typeof meta.chartPreviousClose === 'number' && meta.chartPreviousClose !== 0
                ? ((meta.regularMarketPrice - meta.chartPreviousClose) / meta.chartPreviousClose) * 100
                : null,
            change:
              typeof meta.regularMarketPrice === 'number' && typeof meta.chartPreviousClose === 'number'
                ? meta.regularMarketPrice - meta.chartPreviousClose
                : null,
            currency: meta.currency || 'USD',
            asOf: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
            marketState: meta.marketState || null,
          },
        }
      }),
    )

    for (const result of chartResults) {
      if (!result) continue
      byYahooSymbol.set(result.symbol, result.quote)
    }
  }

  const out = {}
  for (const original of uniqueTickers) {
    const normalized = normalizeTickerForYahoo(original)
    out[original] = byYahooSymbol.get(normalized) || null
  }
  return out
}

async function enrichReportWithLiveMarketData(report) {
  if (!report || typeof report !== 'object') return report
  if (!Array.isArray(report.stocks) || !report.stocks.length) return report

  const stockTickers = report.stocks.map((stock) => stock?.ticker).filter(Boolean)
  const benchmarkTickers = ['SPY', 'QQQ', '^VIX', '^TNX']

  const [stockQuotes, benchmarkQuotes] = await Promise.all([
    fetchYahooQuotes(stockTickers),
    fetchYahooQuotes(benchmarkTickers),
  ])

  const enrichedStocks = report.stocks.map((stock) => {
    if (!stock || typeof stock !== 'object') return stock
    const ticker = String(stock.ticker || '').trim().toUpperCase()
    const live = stockQuotes[ticker]
    if (!live) return stock

    let next = { ...stock }
    const { price: livePrice, currency: liveCurrency } = toMajorCurrency(live.price, live.currency)
    if (typeof livePrice === 'number') {
      next.livePrice = livePrice.toFixed(2)
      next = reconcileTargetsWithLivePrice(next, livePrice, liveCurrency)
    }
    if (typeof live.changePct === 'number') {
      next.liveChangePct = live.changePct.toFixed(2)
      next.revGrowthPositive = live.changePct >= 0
    }
    if (typeof live.change === 'number') {
      next.liveChange = toMajorCurrency(live.change, live.currency).price.toFixed(2)
    }
    next.liveCurrency = liveCurrency
    next.liveAsOf = live.asOf
    next.liveMarketState = live.marketState
    next.liveDataSource = 'Yahoo Finance'
    return next
  })

  const benchmark = benchmarkTickers
    .map((ticker) => ({ ticker, quote: benchmarkQuotes[ticker] }))
    .filter((item) => item.quote)
    .map((item) => ({
      ticker: item.ticker,
      price: item.quote.price,
      changePct: item.quote.changePct,
      asOf: item.quote.asOf,
    }))

  return {
    ...report,
    stocks: enrichedStocks,
    marketSnapshot: {
      source: 'Yahoo Finance',
      asOf: new Date().toISOString(),
      benchmarks: benchmark,
    },
  }
}

function isLikelyModelError(errorMessage) {
  if (typeof errorMessage !== 'string') return false
  const msg = errorMessage.toLowerCase()
  return msg.includes('model') && (msg.includes('not found') || msg.includes('invalid') || msg.includes('unknown'))
}

function isLikelyCreditError(errorMessage) {
  if (typeof errorMessage !== 'string') return false
  const msg = errorMessage.toLowerCase()
  return msg.includes('credit') || msg.includes('billing') || msg.includes('insufficient') || msg.includes('quota')
}

function normalizeProviderName(value) {
  const normalized = String(value || '').trim().toLowerCase()
  if (!normalized) return null
  if (normalized === 'auto') return 'auto'
  if (normalized === 'anthropic' || normalized === 'claude') return 'anthropic'
  if (normalized === 'openai' || normalized === 'chatgpt') return 'openai'
  if (normalized === 'other' || normalized === 'custom' || normalized === 'openai-compatible') return 'openai'
  return null
}

async function requestAnthropic(prompt, houseName) {
  if (!anthropicApiKey) {
    return {
      ok: false,
      status: 500,
      error: 'Server is missing ANTHROPIC_API_KEY. Add it to .env before generating reports.',
      provider: 'anthropic',
      modelTried: anthropicModel,
    }
  }

  const modelsToTry = [...new Set([
    anthropicModel,
    'claude-sonnet-5-5',
    'claude-opus-5-5',
    'claude-haiku-5-5',
  ])]

  let response = null
  let payload = {}
  let usedModel = modelsToTry[0]

  for (const model of modelsToTry) {
    usedModel = model
    response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': anthropicApiKey,
        'anthropic-version': '2026-10-21',
      },
      body: JSON.stringify({
        model,
        // Thinking is on by default for current models and counts toward max_tokens,
        // so 4096 truncated the JSON report.
        max_tokens: 16000,
        system: buildSystemPrompt(houseName),
        messages: [{ role: 'user', content: prompt }],
      }),
    })

    payload = await response.json().catch(() => ({}))

    if (response.ok) {
      if (payload?.stop_reason === 'refusal') {
        return {
          ok: false,
          status: 422,
          error: `Claude declined this request${payload?.stop_details?.category ? ` (${payload.stop_details.category})` : ''}.`,
          provider: 'anthropic',
          modelTried: usedModel,
        }
      }
      if (payload?.stop_reason === 'max_tokens') {
        return {
          ok: false,
          status: 502,
          error: 'Claude response was truncated (max_tokens reached). Try a narrower request.',
          provider: 'anthropic',
          modelTried: usedModel,
        }
      }
      return {
        ok: true,
        status: response.status,
        raw: (Array.isArray(payload?.content) ? payload.content : [])
          .filter((b) => b?.type === 'text')
          .map((b) => b.text ?? '')
          .join(''),
        content: payload?.content || [],
        provider: 'anthropic',
        modelUsed: usedModel,
      }
    }

    const upstreamMessage = payload?.error?.message || payload?.error || ''
    const isModelStatus = response.status === 400 || response.status === 404
    if (!(isModelStatus && isLikelyModelError(String(upstreamMessage)))) {
      break
    }
  }

  return {
    ok: false,
    status: response?.status || 502,
    error:
      payload?.error?.message ||
      payload?.error ||
      `Upstream API request failed with status ${response?.status || 502}`,
    provider: 'anthropic',
    modelTried: usedModel,
  }
}

async function requestOpenAiCompatible(prompt, houseName) {
  if (!openAiApiKey) {
    return {
      ok: false,
      status: 500,
      error: 'Server is missing OPENAI_API_KEY. Add it to .env before generating reports.',
      provider: 'openai',
      modelTried: openAiModel,
    }
  }

  const response = await fetch(`${openAiBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${openAiApiKey}`,
    },
    body: JSON.stringify({
      model: openAiModel,
      temperature: 0.2,
      messages: [
        { role: 'system', content: buildSystemPrompt(houseName) },
        { role: 'user', content: prompt },
      ],
    }),
  })

  const payload = await response.json().catch(() => ({}))
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      error:
        payload?.error?.message ||
        payload?.error ||
        `Upstream API request failed with status ${response.status}`,
      provider: 'openai',
      modelTried: openAiModel,
    }
  }

  const raw = payload?.choices?.[0]?.message?.content || ''
  return {
    ok: true,
    status: response.status,
    raw,
    content: [{ type: 'text', text: raw }],
    provider: 'openai',
    modelUsed: openAiModel,
  }
}

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const distPath = path.resolve(__dirname, '..', 'dist')

app.use(express.json({ limit: '1mb' }))

app.get('/api/health', (_req, res) => {
  const normalizedDefault = normalizeProviderName(defaultAiProvider) || 'anthropic'
  res.json({
    ok: true,
    defaultProvider: normalizedDefault,
    providers: ['auto', 'anthropic', 'openai'],
  })
})

app.post('/api/research-report', async (req, res) => {
  try {
    const incomingPrompt = req.body?.prompt
    const incomingSector = req.body?.sector
    const incomingProfile = req.body?.profile
    const incomingHouse = typeof req.body?.house === 'string' ? req.body.house.trim() : ''

    let prompt = typeof incomingPrompt === 'string' ? incomingPrompt.trim() : ''

    if (!prompt && typeof incomingSector === 'string' && incomingSector.trim()) {
      const profileText =
        incomingProfile && typeof incomingProfile === 'object'
          ? `risk=${incomingProfile.risk || 'Moderate'}, horizon=${incomingProfile.horizon || '2 years'}, strategy=${incomingProfile.strategy || 'Growth'}, cap=${incomingProfile.cap || 'Large Cap'}`
          : 'risk=Moderate, horizon=2 years, strategy=Growth, cap=Large Cap'

      prompt = `Generate a comprehensive stock screening report for the ${incomingSector.trim()} sector with profile: ${profileText}. Return valid JSON only.`
    }

    if (!prompt) {
      return res.status(400).json({
        error: 'Request body must include a non-empty prompt string or a sector identifier.',
      })
    }

    const requestedProvider = normalizeProviderName(req.body?.aiProvider)
    if (req.body?.aiProvider && !requestedProvider) {
      return res.status(400).json({
        error: 'Invalid aiProvider. Use auto, anthropic/claude, or openai/other.',
      })
    }

    const fallbackDefaultProvider = normalizeProviderName(defaultAiProvider) || 'anthropic'
    const providerForRequest = requestedProvider || fallbackDefaultProvider

    let upstream

    if (providerForRequest === 'openai') {
      upstream = await requestOpenAiCompatible(prompt, incomingHouse)
    } else if (providerForRequest === 'anthropic') {
      upstream = await requestAnthropic(prompt, incomingHouse)
      const canFallbackToOpenAi =
        !upstream.ok &&
        Boolean(openAiApiKey) &&
        isLikelyCreditError(upstream.error)

      if (canFallbackToOpenAi) {
        upstream = await requestOpenAiCompatible(prompt, incomingHouse)
      }
    } else {
      upstream = await requestAnthropic(prompt, incomingHouse)
      const canFallbackToOpenAi = !upstream.ok && Boolean(openAiApiKey)

      if (canFallbackToOpenAi) {
        upstream = await requestOpenAiCompatible(prompt, incomingHouse)
      }
    }

    if (!upstream.ok) {
      return res.status(upstream.status || 502).json({
        error: upstream.error,
        provider: upstream.provider,
        modelTried: upstream.modelTried,
      })
    }

    const raw = upstream.raw || ''
    let report = null

    try {
      const clean = raw.replace(/^```json\s*/, '').replace(/```\s*$/, '').trim()
      report = JSON.parse(clean)
    } catch {
      const match = raw.match(/\{[\s\S]*\}/)
      if (match) {
        try {
          report = JSON.parse(match[0])
        } catch {
          report = null
        }
      }
    }

    const enrichedReport = await enrichReportWithLiveMarketData(report)

    return res.json({
      report: enrichedReport,
      raw,
      content: upstream.content || [],
      providerUsed: upstream.provider,
      modelUsed: upstream.modelUsed,
    })
  } catch (error) {
    return res.status(500).json({
      error: error instanceof Error ? error.message : 'Unexpected server error',
    })
  }
})

if (isProduction) {
  app.use(express.static(distPath))

  // Serve the React app for non-API routes.
  app.get(/^(?!\/api).*/, (_req, res) => {
    res.sendFile(path.join(distPath, 'index.html'))
  })
}

app.listen(port, () => {
  const mode = isProduction ? 'production' : 'development'
  console.log(`Research API listening on http://localhost:${port} (${mode})`)
})
