// lib/cloud.js — 用自己的 API Key 接别家的语音合成（云端服务，或自己在别处搭的语音服务）
//
// 支持：
//   mimo         小米 MiMo（MiMo-V2.5-TTS，官方标的是限时免费；接口照 chat/completions，返回 base64 的 WAV）
//   openai       OpenAI（gpt-4o-mini-tts / tts-1）
//   siliconflow  硅基流动（CosyVoice2，国内直接能用，中文自然）
//   elevenlabs   ElevenLabs
//   azure        微软 Azure 语音（正式接口：声音和「微软 Edge」那些一样，要密钥 + 区域）
//   custom       其他兼容 OpenAI「/audio/speech」接口的服务（Kokoro-FastAPI、CosyVoice、LocalAI、各种中转……）
//
// 一个「连接」= 服务商 + Key（+ 接口地址、模型、区域）。存在 dataRoot()/cloud-voices.json（权限 600），
// Key 只在服务器上用，发给网页时只给末四位。
// 朗读时 engine = 'cloud'，voice = '<连接编号>:<声音>'（声音本身也可能带冒号，只按第一个冒号分）。

import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dataRoot } from './paths.js'

const MAX_CONNS = 10
const MAX_AUDIO = 20 * 1024 * 1024 // 一段的音频最多 20 MB（一段只有几十到几百字）

const SF_VOICES = [
  ['alex', '沉稳男声'], ['benjamin', '低沉男声'], ['charles', '磁性男声'], ['david', '欢快男声'],
  ['anna', '沉稳女声'], ['bella', '激情女声'], ['claire', '温柔女声'], ['diana', '欢快女声'],
]
// 小米 MiMo 自带的音色（和 dsh-voice-engine 的一样）；mimo_default 由服务端决定
const MIMO_VOICES = [
  ['mimo_default', '默认，服务端决定'], ['冰糖', '中文'], ['茉莉', '中文'], ['苏打', '中文'], ['白桦', '中文'],
  ['Mia', '英文女声'], ['Chloe', '英文女声'], ['Milo', '英文男声'], ['Dean', '英文男声'],
]
const OPENAI_VOICES = [
  ['coral', '女声'], ['nova', '女声'], ['shimmer', '女声'], ['sage', '女声'], ['alloy', '中性'],
  ['ash', '男声'], ['echo', '男声'], ['onyx', '低沉男声'], ['fable', '男声，英式'], ['ballad', '男声，只有 gpt-4o-mini-tts'], ['verse', '男声，只有 gpt-4o-mini-tts'],
]

/** 服务商：网页上「添加 API Key」用的说明也在这里 */
export const PROVIDERS = {
  mimo: {
    name: '小米 MiMo',
    baseUrl: 'https://api.xiaomimimo.com/v1', base: 'optional', key: 'required',
    models: ['mimo-v2.5-tts'],
    keyUrl: 'https://platform.xiaomimimo.com/console/api-keys',
    note: '小米 MiMo-V2.5-TTS，官方标的是限时免费（没说到什么时候）。用小米账号登录开放平台，新建一个普通 API Key（不是 Token Plan 的 Key），完整的 Key 只显示一次。不能调语速，由播放器加速。',
  },
  openai: {
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1', base: 'optional', key: 'required',
    models: ['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd'],
    keyUrl: 'https://platform.openai.com/api-keys',
    note: '按用量收费，文字会发到 OpenAI。国内一般要用中转：把中转地址填在「接口地址」（到 /v1 为止）。',
  },
  siliconflow: {
    name: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1', base: 'optional', key: 'required',
    models: ['FunAudioLLM/CosyVoice2-0.5B'],
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    note: '国内直接能用，CosyVoice2 读中文很自然。按用量收费，文字会发到硅基流动。自己上传的声音，把它的编号（speech:…）填在声音里。',
  },
  elevenlabs: {
    name: 'ElevenLabs',
    baseUrl: 'https://api.elevenlabs.io/v1', base: 'optional', key: 'required',
    models: ['eleven_multilingual_v2', 'eleven_flash_v2_5', 'eleven_turbo_v2_5'],
    keyUrl: 'https://elevenlabs.io/app/settings/api-keys',
    note: '声音很像真人，有每月免费额度。读中文用 multilingual / flash / turbo 模型。声音列表就是你账号「My Voices」里的。',
  },
  azure: {
    name: '微软 Azure 语音', short: 'Azure',
    base: false, key: 'required', region: true,
    models: [],
    keyUrl: 'https://portal.azure.com/#create/Microsoft.CognitiveServicesSpeechServices',
    note: '微软的正式接口：声音和「微软 Edge」那些一样，更稳，免费档（F0）每月有额度。在 Azure 建一个「语音服务」，填它的密钥和区域（例如 eastasia）。',
  },
  custom: {
    name: '其他（兼容 OpenAI 接口）', short: '其他兼容',
    base: 'required', key: 'optional',
    models: [],
    note: '兼容 OpenAI「/audio/speech」接口的服务都行：自己搭的 Kokoro-FastAPI、CosyVoice、LocalAI，或别家的中转。接口地址填到 /v1 为止；本机或局域网里的服务可以不填 Key。',
  },
}

function err(status, msg) { return Object.assign(new Error(msg), { status }) }
const bad = msg => err(400, msg)

// ———————————————————— 存取 ————————————————————

const filePath = () => join(dataRoot(), 'cloud-voices.json')
let cache = null // { path, conns }

/** 读连接（同步：合成时算缓存目录要用；文件很小） */
function load() {
  const p = filePath()
  if (cache && cache.path === p) return cache.conns
  let conns = []
  try { conns = JSON.parse(readFileSync(p, 'utf8')).conns || [] } catch { /* 没有 */ }
  cache = { path: p, conns }
  return conns
}

async function store(conns) {
  const p = filePath()
  await mkdir(dataRoot(), { recursive: true })
  const tmp = `${p}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify({ conns }, null, 1), { mode: 0o600 })
  await rename(tmp, p)
  cache = { path: p, conns }
}

const mask = k => (!k ? '' : k.length > 8 ? `…${k.slice(-4)}` : '已填')

/** 给网页看的：不带 Key */
export function publicConn(c) {
  const { key, ...rest } = c
  return { ...rest, keyHint: mask(key), providerName: (PROVIDERS[c.provider] || {}).name || c.provider }
}
export function listConns() { return load().map(publicConn) }
export function getConn(id) { return load().find(c => c.id === id) || null }

/** 检查、整理网页填的连接；Key 留空 = 沿用原来的 */
export function normalizeConn(x, old) {
  x = x || {}
  const provider = String(x.provider || (old && old.provider) || '')
  const P = PROVIDERS[provider]
  if (!P) throw bad('不认识的服务商')
  const key = String(x.key || '').trim() || (old && old.provider === provider ? old.key : '')
  if (P.key === 'required' && !key) throw bad(`要填 ${P.name} 的 API Key`)
  if (/\s/.test(key) || key.length > 500) throw bad('API Key 的格式不对（不能有空格）')
  let baseUrl = String(x.baseUrl || '').trim().replace(/\/+$/, '')
  if (baseUrl) {
    let u
    try { u = new URL(baseUrl) } catch { throw bad('接口地址不是网址') }
    if (!/^https?:$/.test(u.protocol)) throw bad('接口地址只能是 http 或 https')
    if (u.username || u.password) throw bad('接口地址里不要带用户名密码，Key 填在 API Key 里')
    baseUrl = baseUrl.replace(/\/audio\/speech$/, '')
  }
  if (P.base === 'required' && !baseUrl) throw bad('要填接口地址，例如 http://127.0.0.1:8880/v1')
  if (!P.base) baseUrl = ''
  const region = P.region ? String(x.region || '').trim().toLowerCase() : ''
  if (P.region && !/^[a-z0-9]{2,30}$/.test(region)) throw bad('要填区域，例如 eastasia、eastus（在 Azure 语音服务的「密钥和终结点」里能看到）')
  const model = String(x.model || '').trim().slice(0, 100) || P.models[0] || ''
  if (provider === 'custom' && !model) throw bad('要填模型，例如 tts-1、kokoro')
  const voice = String(x.voice || '').trim().slice(0, 200)
  const name = String(x.name || '').trim().slice(0, 20) || P.name
  return { id: old ? old.id : '', name, provider, key, baseUrl, model, region, voice }
}

/** 新增或修改一个连接（id 为空 = 新增） */
export async function saveConn(conn) {
  const conns = [...load()]
  const k = conns.findIndex(c => c.id === conn.id)
  if (k >= 0) conns[k] = conn
  else {
    if (conns.length >= MAX_CONNS) throw bad(`最多 ${MAX_CONNS} 个 API 语音`)
    conn = { ...conn, id: 'k' + randomBytes(4).toString('hex') }
    conns.push(conn)
  }
  await store(conns)
  voiceCache.delete(conn.id)
  return conn
}

export async function deleteConn(id) {
  await store(load().filter(c => c.id !== id))
  voiceCache.delete(id)
}

// ———————————————————— 声音 ————————————————————

/** 'k1a2b3c4:alloy' → { conn, voice }；连接删了就报错 */
export function cloudVoice(v) {
  const s = String(v || '')
  const i = s.indexOf(':')
  const conn = i > 0 ? getConn(s.slice(0, i)) : null
  if (!conn) throw bad('这个 API 语音已经删了：在「声音 → API 语音」里重新选一个')
  return { conn, voice: s.slice(i + 1) }
}

/** 缓存目录名：连接 + 地址、模型、声音的短哈希（换了模型或地址，旧缓存就不用了） */
export function cloudTag(v) {
  const { conn, voice } = cloudVoice(v)
  const h = createHash('sha1').update([conn.provider, conn.baseUrl, conn.region, conn.model, voice].join('|')).digest('hex').slice(0, 10)
  return `${conn.id}-${h}`
}

const base = c => c.baseUrl || PROVIDERS[c.provider].baseUrl
const azureHost = c => `https://${c.region}.tts.speech.microsoft.com`
const authHeaders = c => (c.provider === 'elevenlabs' ? { 'xi-api-key': c.key }
  : c.provider === 'mimo' ? { 'api-key': c.key }
  : c.provider === 'azure' ? { 'Ocp-Apim-Subscription-Key': c.key }
    : c.key ? { authorization: `Bearer ${c.key}` } : {})

/** 服务商报错的 JSON 里挑出人能看懂的那句 */
function errText(t) {
  try {
    const j = JSON.parse(t)
    const m = (j.error && (j.error.message || j.error)) || j.message || (j.detail && (j.detail.message || j.detail)) || ''
    if (typeof m === 'string') return m.slice(0, 200)
  } catch { /* 不是 JSON */ }
  return String(t || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
}

/** 按 HTTP 状态说清楚哪里不对；4xx 的重试也没用（状态码 < 500），限流、服务方出错的可以重试 */
function httpError(status, label, msg, provider) {
  const why = msg ? `（${label}说：${msg}）` : ''
  if (status === 401 || status === 403) return err(400, `${label}：API Key 不对或没有权限${why}${provider === 'mimo' ? '。要用开放平台的普通 API Key，Token Plan 的 Key 不行' : ''}`)
  if (status === 402 || /quota|balance|insufficient|credit|余额|额度/i.test(msg)) return err(400, `${label}：账户余额或额度不够${why}`)
  if (status === 404) return err(400, `${label}：接口地址、模型或声音不对${why}`)
  if (status === 429) return err(503, `${label}：请求太频繁，稍后再试${why}`)
  if (status < 500) return err(400, `${label}：不接受这个请求（HTTP ${status}）${why}`)
  return err(502, `${label}那边出错了（HTTP ${status}）${why}`)
}

async function call(c, url, init = {}, timeout = 60000) {
  const label = c.name || PROVIDERS[c.provider].name
  let res
  try {
    res = await fetch(url, { ...init, headers: { 'user-agent': 'dsh-audiobook', ...authHeaders(c), ...(init.headers || {}) }, redirect: 'follow', signal: AbortSignal.timeout(timeout) })
  } catch (e) {
    const why = e.name === 'TimeoutError' ? '等了太久没有回应' : (e.cause && (e.cause.code || e.cause.message)) || e.message
    throw err(502, `连不上${label}（${why}）`)
  }
  if (!res.ok) {
    let t = ''
    try { t = await res.text() } catch { /* 读不到 */ }
    throw httpError(res.status, label, errText(t), c.provider)
  }
  return res
}

const fixed = (list, id = x => x) => list.map(([v, label]) => ({ id: id(v), label: `${v}（${label}）` }))

/** 兼容服务的 /audio/voices（Kokoro-FastAPI 等有；格式各家不一样） */
async function listedVoices(c) {
  const j = await (await call(c, `${base(c)}/audio/voices`, {}, 8000)).json()
  const arr = Array.isArray(j) ? j : j.voices || j.data || []
  return arr.map(v => (typeof v === 'string' ? { id: v, label: v } : { id: v.id || v.voice_id || v.name, label: v.name || v.id })).filter(v => v.id)
}

const voiceCache = new Map() // 连接编号 → { at, voices }

/**
 * 一个连接能用的声音：OpenAI、硅基流动是固定的；ElevenLabs、Azure 用 Key 去取（顺便验证 Key）；
 * 其他兼容服务试一下 /audio/voices（Kokoro-FastAPI 有），没有就只有连接里填的那个
 * @returns {Promise<{id: string, label: string}[]>}
 */
export async function connVoices(c, { fresh = false } = {}) {
  const hit = c.id && voiceCache.get(c.id)
  if (!fresh && hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.voices
  let voices = []
  if (c.provider === 'openai') voices = fixed(OPENAI_VOICES)
  else if (c.provider === 'mimo') voices = fixed(MIMO_VOICES)
  else if (c.provider === 'siliconflow') voices = /CosyVoice2/i.test(c.model) ? fixed(SF_VOICES, v => `${c.model}:${v}`) : []
  else if (c.provider === 'elevenlabs') {
    const j = await (await call(c, `${base(c)}/voices`, {}, 20000)).json()
    voices = (j.voices || []).map(v => ({ id: v.voice_id, label: [v.name, v.labels && v.labels.gender, v.labels && v.labels.accent].filter(Boolean).join(' · ') }))
  } else if (c.provider === 'azure') {
    const list = await (await call(c, `${azureHost(c)}/cognitiveservices/voices/list`, {}, 20000)).json()
    const zh = l => /^(zh|yue|wuu)/i.test(l)
    voices = (Array.isArray(list) ? list : [])
      .filter(v => v.ShortName && (zh(v.Locale) || /^en-(US|GB)/.test(v.Locale)))
      .sort((a, b) => zh(b.Locale) - zh(a.Locale) || a.Locale.localeCompare(b.Locale))
      .map(v => ({ id: v.ShortName, label: `${v.LocalName || v.DisplayName}（${v.Locale}，${v.Gender === 'Female' ? '女' : v.Gender === 'Male' ? '男' : '中性'}）` }))
  } else {
    try { voices = await listedVoices(c) } catch { /* 没有声音列表的接口 */ }
  }
  if (c.voice && !voices.some(v => v.id === c.voice)) voices.unshift({ id: c.voice, label: c.voice })
  if (c.id) voiceCache.set(c.id, { at: Date.now(), voices }) // 还没保存的连接不记
  return voices
}

/** 所有连接的声音，平铺成「连接编号:声音」；取不到（或 6 秒没取到）的连接只给它自己的默认声音 */
export async function allCloudVoices() {
  const out = []
  await Promise.all(load().map(async (c) => {
    let list = []
    try {
      list = await Promise.race([connVoices(c), new Promise((_, reject) => setTimeout(() => reject(new Error('超时')), 6000).unref())])
    } catch { list = c.voice ? [{ id: c.voice, label: c.voice }] : [] }
    out.push(...list.map(v => ({ id: `${c.id}:${v.id}`, label: `${c.name} · ${v.label}`, conn: c.id })))
  }))
  const order = new Map(load().map((c, k) => [c.id, k]))
  return out.sort((a, b) => order.get(a.conn) - order.get(b.conn))
}

/** 连接默认用的声音：填过的 > 列表第一个 */
export async function defaultVoice(c) {
  if (c.voice) return c.voice
  if (c.provider === 'openai') return 'coral'
  if (c.provider === 'mimo') return 'mimo_default'
  if (c.provider === 'siliconflow') return `${c.model}:anna`
  const list = await connVoices(c).catch(() => [])
  return list[0] ? list[0].id : ''
}

// ———————————————————— 合成 ————————————————————

const xmlEsc = s => s.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch]))

async function request(c, voice, text) {
  if (c.provider === 'mimo') {
    // 照 dsh-voice-engine：要念的字放在 assistant 消息里，返回 choices[0].message.audio.data（base64 的 WAV）
    return call(c, `${base(c)}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: c.model, messages: [{ role: 'assistant', content: text }], audio: { format: 'wav', voice: voice || 'mimo_default' }, stream: false }),
    })
  }
  if (c.provider === 'elevenlabs') {
    return call(c, `${base(c)}/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: c.model }),
    })
  }
  if (c.provider === 'azure') {
    const lang = (/^([a-z]{2,3}-[A-Za-z]{2,4})/.exec(voice) || [null, 'zh-CN'])[1]
    return call(c, `${azureHost(c)}/cognitiveservices/v1`, {
      method: 'POST',
      headers: { 'content-type': 'application/ssml+xml', 'x-microsoft-outputformat': 'audio-24khz-48kbitrate-mono-mp3' },
      body: `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}"><voice name="${xmlEsc(voice)}">${xmlEsc(text)}</voice></speak>`,
    })
  }
  // OpenAI、硅基流动、其他兼容服务：同一个 /audio/speech
  const body = { model: c.model, input: text, voice, response_format: 'mp3' }
  if (/^gpt-4o/.test(c.model)) body.instructions = '像有声书一样，用平稳、自然的语气朗读。'
  return call(c, `${base(c)}/audio/speech`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

/**
 * 合成一段，写到 out + '.mp3'（少数自建服务只给 WAV：写到 out + '.wav'）
 * @returns {Promise<'.mp3'|'.wav'>}
 */
export async function cloudSpeak(v, text, out) {
  const { conn, voice } = cloudVoice(v)
  return speakWith(conn, voice || await defaultVoice(conn), text, out)
}

/**
 * 任意 WAV（流式头里长度是 0xFFFFFFFF、浮点、24 位、多声道……）→ 标准 16 位单声道 WAV。
 * MiMo 给的 WAV 不一定标准；不理顺的话没有 ffmpeg 时算时长、拼接都会出错
 * @returns {Buffer|null}
 */
export function normalizeWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null
  let off = 12
  let fmt = null
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    const body = off + 8
    if (id === 'fmt ') fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) }
    if (id === 'data') {
      if (!fmt || !fmt.channels) return null
      const raw = buf.subarray(body, size === 0xffffffff || body + size > buf.length ? buf.length : body + size)
      const width = fmt.bits / 8
      const frames = Math.floor(raw.length / (width * fmt.channels))
      const pcm = Buffer.alloc(frames * 2)
      for (let i = 0; i < frames; i++) {
        let sum = 0
        for (let ch = 0; ch < fmt.channels; ch++) {
          const at = (i * fmt.channels + ch) * width
          if (fmt.format === 3 && fmt.bits === 32) sum += raw.readFloatLE(at)
          else if (fmt.bits === 16) sum += raw.readInt16LE(at) / 32768
          else if (fmt.bits === 24) sum += raw.readIntLE(at, 3) / 8388608
          else if (fmt.bits === 32) sum += raw.readInt32LE(at) / 2147483648
          else return null
        }
        pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sum / fmt.channels)) * 32767), i * 2)
      }
      const head = Buffer.alloc(44)
      head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVE', 8)
      head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22)
      head.writeUInt32LE(fmt.rate, 24); head.writeUInt32LE(fmt.rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34)
      head.write('data', 36); head.writeUInt32LE(pcm.length, 40)
      return Buffer.concat([head, pcm])
    }
    off = body + size + (size % 2)
  }
  return null
}

/** MiMo：JSON 里 choices[0].message.audio.data 是 base64 的 WAV */
async function mimoAudio(res, label) {
  const t = await res.text()
  if (t.length > MAX_AUDIO * 1.4) throw err(502, `${label}返回的声音太大`)
  let data = null
  try { data = JSON.parse(t)?.choices?.[0]?.message?.audio?.data } catch { /* 不是 JSON */ }
  const wav = typeof data === 'string' ? normalizeWav(Buffer.from(data, 'base64')) : null
  if (!wav || wav.length <= 44 + 200) throw err(502, `${label}没有返回声音${data ? '' : `（${errText(t) || '回复里没有 audio'}）`}`)
  return wav
}

async function speakWith(conn, voice, text, out) {
  const label = conn.name
  const res = await request(conn, voice, text)
  if (conn.provider === 'mimo') {
    await writeFile(out + '.wav', await mimoAudio(res, label))
    return '.wav'
  }
  if (Number(res.headers.get('content-length') || 0) > MAX_AUDIO) throw err(502, `${label}返回的声音太大`)
  const type = res.headers.get('content-type') || ''
  const buf = Buffer.from(await res.arrayBuffer())
  if (/json|text\/(plain|html)/i.test(type)) throw err(502, `${label}没有返回声音（${errText(buf.toString('utf8')) || type}）`)
  if (buf.length > MAX_AUDIO) throw err(502, `${label}返回的声音太大`)
  if (buf.length < 200) throw err(502, `${label}返回的声音是空的：这个声音可能用不了，换一个试试`)
  const ext = buf.toString('ascii', 0, 4) === 'RIFF' ? '.wav' : '.mp3'
  await writeFile(out + ext, buf)
  return ext
}

/**
 * 保存前试一下：ElevenLabs、Azure 取声音列表（能验证 Key 和区域），其他的合成一句短话
 * @returns {Promise<{voices: number}>}
 */
export async function testConn(c, out) {
  if (c.provider === 'elevenlabs' || c.provider === 'azure') {
    const list = await connVoices(c, { fresh: true })
    return { voices: list.length }
  }
  let voice = c.voice
  if (!voice && c.provider === 'custom') {
    // 没填声音：看看有没有声音列表，取第一个；Key 不对要照实说，不能说成「要填声音」
    try { voice = ((await listedVoices(c))[0] || {}).id || '' } catch (e) { if (e.status === 400 && !/404|地址、模型或声音不对/.test(e.message)) throw e }
  }
  if (!voice) voice = await defaultVoice(c).catch(() => '')
  if (!voice) throw bad('要填一个默认声音才能试，例如 alloy（看这个服务的说明）')
  const ext = await speakWith(c, voice, '你好。', out)
  return { voices: 0, file: out + ext }
}
