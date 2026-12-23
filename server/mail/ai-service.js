// 共享 AI 服务层：管理员全局配置 + 用户个人配置覆盖 + OpenAI 兼容协议调用（含自适应重试）
import crypto from 'node:crypto';
import { q, now, getSetting, setSetting } from '../db.js';
import { config } from '../config.js';

const LEGACY_SECRETS = [
  'change-me-to-a-long-random-string',
  'please-change-me-to-a-random-string',
];
const RETRY_DELAY_MS = 800;
const MAX_REQUESTS = 3;
export const DEFAULT_TIMEOUT_MS = 120000;
export const TEST_TIMEOUT_MS = 30000;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function encKey(secret = config.secret) {
  return crypto.createHash('sha256').update(`openmail-ai:${secret}`).digest();
}

export function encryptAiKey(plain, secret = config.secret) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(secret), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${enc.toString('base64')}`;
}

export function decryptWith(payload, secret) {
  try {
    const [iv, tag, data] = String(payload).split('.').map(s => Buffer.from(s, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey(secret), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch { return null; }
}

function decryptAndMigrate(encVal, onMigrate) {
  if (!encVal) return '';
  let apiKey = decryptWith(encVal, config.secret) ?? '';
  if (!apiKey) {
    for (const legacy of LEGACY_SECRETS) {
      const got = decryptWith(encVal, legacy);
      if (got !== null && got !== '') {
        apiKey = got;
        try { onMigrate && onMigrate(encryptAiKey(got)); } catch {}
        break;
      }
    }
  }
  return apiKey;
}

export function maskKey(k) {
  if (!k) return '';
  return k.length <= 8 ? '****' : k.slice(0, 4) + '****' + k.slice(-4);
}

export function aiErr(message, code) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

function clip(s, n) {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}
const snippet = (text) => clip(text, 300);

export function normalizeBaseUrl(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  s = s.replace(/[?#].*$/, '').replace(/\/+$/, '');
  s = s.replace(/\/chat\/completions$/i, '').replace(/\/models$/i, '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) return s;
  let u;
  try { u = new URL(s); } catch { return s; }
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname.replace(/\/+$/, '');
  const origin = `${u.protocol}//${u.host}`;
  if (!pathname || pathname === '/') {
    if (host === 'api.openai.com' || host === 'api.moonshot.cn') return `${origin}/v1`;
    if (host.includes('api.deepseek.com')) return origin;
    if (u.port === '11434') return `${origin}/v1`;
    if (host === 'open.bigmodel.cn') return `${origin}/api/paas/v4`;
    return s;
  }
  return `${origin}${pathname}`;
}

export function resolveEndpoint(endpointPath) {
  const base = normalizeBaseUrl(endpointPath);
  return base ? `${base}/chat/completions` : '';
}

export function endpointLabel(url) {
  try { const u = new URL(url); return `${u.host}${u.pathname}`; } catch { return String(url || ''); }
}

export function validateBaseUrl(baseUrl) {
  if (!baseUrl) return null;
  if (!/^https?:\/\//i.test(baseUrl)) {
    return '接口地址必须以 http:// 或 https:// 开头。可填服务根地址（如 https://api.deepseek.com）或完整的 …/chat/completions 地址，保存时自动规范化';
  }
  try {
    if (!new URL(baseUrl).hostname) throw new Error('no host');
  } catch {
    return '接口地址格式不正确，请检查后重试（示例：https://api.deepseek.com 或 https://api.openai.com/v1）';
  }
  return null;
}

// ---------- 管理员全局 AI 配置 ----------
export function getGlobalAiConfig() {
  const baseUrl = getSetting('ai_global_base_url', '');
  const model = getSetting('ai_global_model', '');
  const enc = getSetting('ai_global_api_key_enc', '');
  const apiKey = decryptAndMigrate(enc, (reenc) => setSetting('ai_global_api_key_enc', reenc));
  const enabled = getSetting('ai_global_enabled', '0') === '1';
  const antispamEnabled = getSetting('ai_antispam_enabled', '0') === '1';
  const rawMode = getSetting('ai_antispam_mode', 'balanced');
  const antispamMode = ['balanced', 'strict', 'conservative'].includes(rawMode) ? rawMode : 'balanced';
  const antispamSkipTrusted = getSetting('ai_antispam_skip_trusted', '1') !== '0';
  const timeoutParsed = parseInt(getSetting('ai_antispam_timeout_ms', '12000'), 10);
  const antispamTimeoutMs = Number.isFinite(timeoutParsed) ? Math.min(30000, Math.max(3000, timeoutParsed)) : 12000;
  return {
    baseUrl, model, apiKey, enabled,
    antispamEnabled, antispamMode, antispamSkipTrusted, antispamTimeoutMs,
  };
}

export function saveGlobalAiConfig(b = {}) {
  const cur = getGlobalAiConfig();
  const baseUrl = b.baseUrl !== undefined ? normalizeBaseUrl(b.baseUrl) : cur.baseUrl;
  const err = validateBaseUrl(baseUrl);
  if (err) throw aiErr(err, 'AI_INVALID_URL');
  const model = b.model !== undefined ? String(b.model).trim() : cur.model;

  let keyEnc = getSetting('ai_global_api_key_enc', '');
  if (b.apiKey === null) keyEnc = '';
  else if (b.apiKey !== undefined && String(b.apiKey).trim() !== '') keyEnc = encryptAiKey(String(b.apiKey).trim());

  const hadConfig = !!(cur.baseUrl || cur.model || cur.apiKey);
  const enabled = b.enabled === undefined
    ? (hadConfig ? cur.enabled : !!(baseUrl && model && keyEnc))
    : !!b.enabled;

  const antispamEnabled = b.antispamEnabled === undefined ? cur.antispamEnabled : !!b.antispamEnabled;
  const antispamMode = ['balanced', 'strict', 'conservative'].includes(b.antispamMode) ? b.antispamMode : cur.antispamMode;
  const antispamSkipTrusted = b.antispamSkipTrusted === undefined ? cur.antispamSkipTrusted : !!b.antispamSkipTrusted;
  const timeoutVal = b.antispamTimeoutMs !== undefined
    ? Math.min(30000, Math.max(3000, parseInt(b.antispamTimeoutMs, 10) || 12000))
    : cur.antispamTimeoutMs;

  setSetting('ai_global_base_url', baseUrl);
  setSetting('ai_global_model', model);
  setSetting('ai_global_api_key_enc', keyEnc);
  setSetting('ai_global_enabled', enabled ? '1' : '0');
  setSetting('ai_antispam_enabled', antispamEnabled ? '1' : '0');
  setSetting('ai_antispam_mode', antispamMode);
  setSetting('ai_antispam_skip_trusted', antispamSkipTrusted ? '1' : '0');
  setSetting('ai_antispam_timeout_ms', String(timeoutVal));
  return getGlobalAiConfig();
}

export function globalAiSummary(c = getGlobalAiConfig()) {
  const configured = !!(c.baseUrl && c.model && c.apiKey);
  return {
    configured,
    enabled: configured && !!c.enabled,
    model: c.model || '',
    antispamEnabled: configured && !!c.enabled && !!c.antispamEnabled,
    antispamMode: c.antispamMode,
  };
}

export function globalAiAdminResponse(c = getGlobalAiConfig()) {
  const baseUrl = normalizeBaseUrl(c.baseUrl);
  return {
    baseUrl,
    model: c.model || '',
    apiKeyMasked: c.apiKey ? maskKey(c.apiKey) : '',
    hasKey: !!c.apiKey,
    enabled: !!c.enabled,
    endpoint: baseUrl ? `${baseUrl}/chat/completions` : '',
    antispamEnabled: !!c.antispamEnabled,
    antispamMode: c.antispamMode,
    antispamSkipTrusted: !!c.antispamSkipTrusted,
    antispamTimeoutMs: c.antispamTimeoutMs,
  };
}

// ---------- 用户个人 AI 配置 + 全局回退 ----------
export function getUserAiConfig(userId) {
  const row = q.get('SELECT * FROM ai_configs WHERE user_id = ?', userId);
  if (!row) return { mode: 'global', baseUrl: '', model: '', apiKey: '', enabled: false, isDefault: true };
  const apiKey = decryptAndMigrate(row.api_key_enc, (reenc) => {
    q.run('UPDATE ai_configs SET api_key_enc = ?, updated_at = ? WHERE user_id = ?', reenc, now(), userId);
    console.log(`[ai] 已使用兼容密钥迁移用户 #${userId} 的 AI API Key 加密数据`);
  });
  const mode = row.mode === 'custom' ? 'custom' : 'global';
  return { mode, baseUrl: row.base_url || '', model: row.model || '', apiKey, enabled: !!row.enabled, isDefault: false };
}

export function userAiConfigResponse(userId) {
  const u = getUserAiConfig(userId);
  const g = getGlobalAiConfig();
  const baseUrl = normalizeBaseUrl(u.baseUrl);
  const globalSum = globalAiSummary(g);
  const effectiveSource = u.mode === 'global' ? 'global' : 'custom';
  const effectiveReady = u.mode === 'global'
    ? globalSum.enabled
    : !!(u.baseUrl && u.model && u.apiKey && u.enabled);
  return {
    mode: u.mode,
    baseUrl,
    model: u.model || '',
    apiKeyMasked: u.apiKey ? maskKey(u.apiKey) : '',
    hasKey: !!u.apiKey,
    enabled: !!u.enabled,
    endpoint: baseUrl ? `${baseUrl}/chat/completions` : '',
    global: globalSum,
    effectiveSource,
    effectiveReady,
    effectiveModel: u.mode === 'global' ? globalSum.model : (u.model || ''),
  };
}

function missingFields(c) {
  const missing = [];
  if (!c || !c.baseUrl) missing.push('接口地址');
  if (!c || !c.model) missing.push('模型');
  if (!c || !c.apiKey) missing.push('API Key');
  return missing;
}

export function ensureGlobalReady({ allowDisabled = false } = {}) {
  const c = getGlobalAiConfig();
  const missing = missingFields(c);
  if (missing.length) {
    throw aiErr(`全局 AI 配置不完整，缺少：${missing.join('、')}。请在 管理后台 → AI 助手 填写接口地址、模型与 API Key 后保存`, 'AI_NOT_CONFIGURED');
  }
  if (!allowDisabled && !c.enabled) {
    throw aiErr('全局 AI 功能未启用。请在 管理后台 → AI 助手 打开「启用全局 AI 服务」开关并保存', 'AI_DISABLED');
  }
  return { ...c, source: 'global' };
}

export function ensureUserReady(userId, { allowDisabled = false, forceCustom = false } = {}) {
  const u = getUserAiConfig(userId);
  if (!forceCustom && u.mode === 'global') {
    const g = getGlobalAiConfig();
    const missing = missingFields(g);
    if (missing.length) {
      throw aiErr('管理员尚未配置全局 AI 服务。请联系管理员在 管理后台 → AI 助手 配置，或在 设置 → AI 助手 中切换为使用自己的 API 服务', 'AI_NOT_CONFIGURED');
    }
    if (!allowDisabled && !g.enabled) {
      throw aiErr('管理员已暂停全局 AI 服务。请联系管理员启用，或在 设置 → AI 助手 中切换为使用自己的 API 服务', 'AI_DISABLED');
    }
    return { ...g, source: 'global' };
  }
  const missing = missingFields(u);
  if (missing.length) {
    throw aiErr(`AI 配置不完整，缺少：${missing.join('、')}。请到 设置 → AI 助手 填写接口地址、模型与 API Key 后保存（或切换为沿用管理员全局配置）`, 'AI_NOT_CONFIGURED');
  }
  if (!allowDisabled && !u.enabled) {
    throw aiErr('AI 功能已关闭（未启用）。请到 设置 → AI 助手 → 启用 AI 功能，打开开关并保存后再使用', 'AI_DISABLED');
  }
  return { ...u, source: 'custom' };
}

export function failAi(res, err) {
  const code = err.code || 'AI_UPSTREAM_ERROR';
  const status = (code === 'AI_NOT_CONFIGURED' || code === 'AI_INVALID_URL') ? 400 : code === 'AI_DISABLED' ? 403 : 502;
  return res.status(status).json({ error: err.message || 'AI 调用失败', code });
}

// ---------- 上游错误抽取与响应解析 ----------
function extractUpstreamError(text) {
  if (!text) return '';
  const s = String(text).trim();
  try {
    const j = JSON.parse(s);
    if (j && typeof j === 'object') {
      const e = j.error;
      if (typeof e === 'string' && e) return clip(e, 500);
      if (e && typeof e === 'object') return clip(e.message || e.msg || e.detail || JSON.stringify(e), 500);
      if (typeof j.message === 'string' && j.message) return clip(j.message, 500);
      if (typeof j.detail === 'string' && j.detail) return clip(j.detail, 500);
    }
  } catch {}
  return clip(s, 500);
}

function buildHttpError(endpoint, status, providerMessage) {
  const where = endpointLabel(endpoint);
  const detail = providerMessage ? `：${clip(providerMessage, 500)}` : '';
  let hint;
  if (status === 401 || status === 403) hint = 'API Key 无效或无权限，请检查 Key 是否填写正确、账户是否已开通该模型/接口';
  else if (status === 404) hint = '接口地址不正确（应指向 …/v1 或服务根地址，程序会自动补 /chat/completions），请核对后重新保存';
  else if (status === 429) hint = '请求过于频繁或额度不足（上游限流），请稍后重试或检查账户余额';
  else if (status >= 500) hint = '上游 AI 服务异常，请稍后重试';
  else hint = '请求被上游服务拒绝';
  const err = aiErr(`AI 调用失败（HTTP ${status}，${where}）—— ${hint}${detail}`, 'AI_UPSTREAM_ERROR');
  err.status = status;
  err.upstream = providerMessage || '';
  return err;
}

function contentToText(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') {
        if (typeof part.text === 'string') return part.text;
        if (part.type === 'text' && part.text !== undefined) return String(part.text);
      }
      return '';
    }).join('');
  }
  if (typeof content === 'object' && typeof content.text === 'string') return content.text;
  return String(content);
}

function reasoningOnlyError(finishReason) {
  const fr = finishReason ? `（finish_reason=${finishReason}）` : '';
  return aiErr(`模型只返回了推理内容（reasoning_content）${fr}，没有返回最终回答。可能原因：max_tokens 太小（推理过程占满了额度）或该模型需要关闭思考模式；请调大 max_tokens 或换用非推理模型（如 deepseek-chat / gpt-4o-mini）。`, 'AI_ONLY_REASONING');
}

function parseSSEReply(text, endpoint) {
  const contentParts = [];
  const reasoningParts = [];
  let finishReason = '';
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let chunk;
    try { chunk = JSON.parse(payload); } catch { continue; }
    if (chunk && chunk.error) {
      throw aiErr(`AI 服务返回错误（${endpointLabel(endpoint)}）：${extractUpstreamError(payload) || '未知错误'}`, 'AI_UPSTREAM_ERROR');
    }
    const choice = chunk?.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || choice.message || {};
    const c = contentToText(delta.content);
    if (c) contentParts.push(c);
    const r = contentToText(delta.reasoning_content) || contentToText(delta.reasoning);
    if (r) reasoningParts.push(r);
  }
  const content = contentParts.join('');
  if (finishReason === 'length' && content.trim()) throw aiErr('AI 输出被截断，请缩短内容后重试', 'AI_TRUNCATED');
  if (content.trim()) return content;
  if (reasoningParts.join('').trim()) throw reasoningOnlyError(finishReason);
  throw aiErr(`AI 服务以流式（SSE）返回但未解析到任何内容（${endpointLabel(endpoint)}）：${snippet(text)}`, 'AI_BAD_RESPONSE');
}

function parseCompletion(resp, endpoint) {
  const text = resp.text || '';
  const ctype = String(resp.contentType || '').toLowerCase();
  if (ctype.includes('text/event-stream') || (!ctype.includes('json') && /^\s*(?:data|event):/.test(text))) {
    return parseSSEReply(text, endpoint);
  }
  let data;
  try { data = JSON.parse(text); }
  catch {
    throw aiErr(`AI 服务返回了无法解析的内容（${endpointLabel(endpoint)}，HTTP ${resp.status}）：${snippet(text)}`, 'AI_BAD_RESPONSE');
  }
  if (data && typeof data === 'object' && data.error) {
    throw aiErr(`AI 服务返回错误（${endpointLabel(endpoint)}）：${extractUpstreamError(text) || '未知错误'}`, 'AI_UPSTREAM_ERROR');
  }
  const choices = data?.choices;
  if (!Array.isArray(choices) || !choices.length) {
    throw aiErr(`AI 服务未返回 choices（${endpointLabel(endpoint)}）：${snippet(text)}`, 'AI_BAD_RESPONSE');
  }
  const choice = choices[0] || {};
  const message = choice.message || {};
  let content = contentToText(message.content);
  if (!content.trim()) content = contentToText(choice.text);
  if (choice.finish_reason === 'length' && content.trim()) throw aiErr('AI 输出被截断，请缩短内容后重试', 'AI_TRUNCATED');
  if (content.trim()) return content;
  const reasoning = contentToText(message.reasoning_content) || contentToText(message.reasoning);
  if (reasoning.trim()) throw reasoningOnlyError(choice.finish_reason);
  const finish = choice.finish_reason ? `（finish_reason=${choice.finish_reason}）` : '';
  throw aiErr(`AI 服务返回内容为空${finish}（${endpointLabel(endpoint)}）。请检查模型名称是否正确、max_tokens 是否太小，或稍后重试。`, 'AI_EMPTY');
}

async function postChatCompletion(endpoint, apiKey, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, contentType: res.headers.get('content-type') || '', text };
  } finally {
    clearTimeout(timer);
  }
}

export async function callOpenAIWithConfig(c, messages, opts = {}) {
  const endpoint = resolveEndpoint(c.baseUrl);
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const maxReq = opts.maxRequests || MAX_REQUESTS;
  const body = { model: c.model, messages, stream: false };
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
  if (opts.jsonMode) body.response_format = { type: 'json_object' };

  let requests = 0;
  let retriedNetwork = false;
  let retriedRateLimit = false;
  let swappedMaxTokens = false;
  let droppedTemperature = false;
  let droppedResponseFormat = false;
  let droppedThinkingParam = false;

  while (true) {
    requests++;
    let resp;
    try {
      resp = await postChatCompletion(endpoint, c.apiKey, body, timeoutMs);
    } catch (err) {
      if (err.name === 'AbortError') {
        throw aiErr(`AI 请求超时（${Math.round(timeoutMs / 1000)} 秒）：${endpointLabel(endpoint)} 未在限定时间内响应。请检查接口地址、网络/代理，或稍后重试`, 'AI_TIMEOUT');
      }
      if (!retriedNetwork && requests < maxReq) {
        retriedNetwork = true;
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      throw aiErr(`无法连接 AI 服务 ${endpointLabel(endpoint)}：${err.message}。请检查接口地址、网络或代理设置`, 'AI_NETWORK');
    }

    if (resp.ok) return parseCompletion(resp, endpoint);

    const providerMsg = extractUpstreamError(resp.text);
    const lower = providerMsg.toLowerCase();
    const status = resp.status;

    if (status === 400) {
      const unsupportedMaxTokens = /max_tokens/.test(lower) && /max_completion_tokens/.test(lower)
        && body.max_tokens !== undefined;
      if (unsupportedMaxTokens && !swappedMaxTokens) {
        swappedMaxTokens = true;
        const limit = body.max_tokens;
        delete body.max_tokens;
        body.max_completion_tokens = limit;
        if (requests < maxReq) continue;
      }
      const unsupportedTemperature = body.temperature !== undefined && /temperature/.test(lower)
        && /(unsupport|not\s*support|unrecogni|unknown|invalid|does\s*not\s*support|不支持|无效|不允许)/.test(lower);
      if (unsupportedTemperature && !droppedTemperature) {
        droppedTemperature = true;
        delete body.temperature;
        if (requests < maxReq) continue;
      }
      if (!droppedThinkingParam && /(^|[^a-z])(thinking|reasoning_effort)([^a-z]|$)/.test(lower)) {
        const keys = ['thinking', 'reasoning_effort'].filter(k => k in body);
        if (keys.length && /(unrecogni|unknown|unexpected|unsupported|not\s*support|extra)/.test(lower)) {
          droppedThinkingParam = true;
          for (const k of keys) delete body[k];
          if (requests < maxReq) continue;
        }
      }
      if (body.response_format && /response_format/.test(lower) && !droppedResponseFormat) {
        droppedResponseFormat = true;
        delete body.response_format;
        if (requests < maxReq) continue;
      }
    }

    if ((status === 429 || status >= 500) && !retriedRateLimit && requests < maxReq) {
      retriedRateLimit = true;
      await sleep(RETRY_DELAY_MS);
      continue;
    }

    throw buildHttpError(endpoint, status, providerMsg);
  }
}

export async function callOpenAI(userId, messages, opts = {}) {
  const c = ensureUserReady(userId, { allowDisabled: !!opts.allowDisabled, forceCustom: !!opts.forceCustom });
  return callOpenAIWithConfig(c, messages, opts);
}

export async function callGlobalOpenAI(messages, opts = {}) {
  const c = ensureGlobalReady({ allowDisabled: !!opts.allowDisabled });
  return callOpenAIWithConfig(c, messages, opts);
}

export async function fetchModelsWithConfig(c) {
  const endpoint = `${normalizeBaseUrl(c.baseUrl)}/models`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  let resp, text;
  try {
    resp = await fetch(endpoint, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json', Authorization: `Bearer ${c.apiKey}` },
    });
    text = await resp.text();
  } catch (err) {
    if (err.name === 'AbortError') throw aiErr(`获取模型列表超时（20 秒）：${endpointLabel(endpoint)}，请检查接口地址与网络`, 'AI_TIMEOUT');
    throw aiErr(`无法连接 AI 服务 ${endpointLabel(endpoint)}：${err.message}。请检查接口地址、网络或代理设置`, 'AI_NETWORK');
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) throw buildHttpError(endpoint, resp.status, extractUpstreamError(text));
  let data;
  try { data = JSON.parse(text); }
  catch { throw aiErr(`AI 服务返回了无法解析的模型列表（${endpointLabel(endpoint)}）：${snippet(text)}`, 'AI_BAD_RESPONSE'); }
  const raw = Array.isArray(data?.data) ? data.data
    : Array.isArray(data?.models) ? data.models
      : Array.isArray(data) ? data : [];
  const ids = [...new Set(raw.map(item => {
    if (typeof item === 'string') return item.trim();
    if (item && typeof item === 'object') return String(item.id || item.name || item.model || '').trim();
    return '';
  }).filter(Boolean))];
  if (!ids.length) throw aiErr(`AI 服务未返回可用的模型列表（${endpointLabel(endpoint)}）：${snippet(text)}`, 'AI_BAD_RESPONSE');
  return ids;
}

export function parseJsonLoose(s) {
  try { return JSON.parse(s); } catch {}
  const m = String(s).match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return null;
}

export function escapeHtmlMin(s) {
  return String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}
