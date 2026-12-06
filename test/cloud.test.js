// API 语音（自己的 API Key）：用一个假的「兼容 OpenAI」语音服务测，不联网
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'audiobook-cloud-'))
process.env.DSH_AUDIOBOOK_HOME = home

const cloud = await import('../lib/cloud.js')
const { createHandler } = await import('../lib/server.js')
const { createSpeech } = await import('../lib/speech.js')

const MP3 = Buffer.concat([Buffer.from([0xff, 0xf3, 0x64, 0xc0]), Buffer.alloc(400, 1)])
/** 假服务：Key 是 good 才给声音；voice=busy 回 429，voice=wav 回 WAV，voice=json 回 200 的 JSON */
const seen = []
const fake = createServer((req, res) => {
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
    seen.push({ url: req.url, auth: req.headers.authorization, apiKey: req.headers['api-key'], body: raw ? JSON.parse(raw) : null })
    if (req.url === '/v1/chat/completions') return mimo(req, res)
    if (req.headers.authorization !== 'Bearer good') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Incorrect API key"}}') }
    if (req.url === '/v1/audio/voices') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"voices":["zf_xiaoxiao","zm_yunxi"]}') }
    const { voice } = JSON.parse(raw)
    if (voice === 'busy') { res.writeHead(429); return res.end('slow down') }
    if (voice === 'json') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"message":"no audio"}') }
    if (voice === 'wav') { const w = Buffer.alloc(500); w.write('RIFF', 0); res.writeHead(200, { 'content-type': 'audio/wav' }); return res.end(w) }
    res.writeHead(200, { 'content-type': 'audio/mpeg' })
    res.end(MP3)
  })
})
/** 假的小米 MiMo：api-key 头；回 base64 的 WAV（32 位浮点、双声道、流式头里长度是 0xFFFFFFFF） */
function floatWav(frames, rate = 24000) {
  const head = Buffer.alloc(44)
  head.write('RIFF', 0); head.writeUInt32LE(0xffffffff, 4); head.write('WAVE', 8)
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(3, 20); head.writeUInt16LE(2, 22)
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 8, 28); head.writeUInt16LE(8, 32); head.writeUInt16LE(32, 34)
  head.write('data', 36); head.writeUInt32LE(0xffffffff, 40)
  const data = Buffer.alloc(frames * 8)
  for (let i = 0; i < frames * 2; i++) data.writeFloatLE(0.5, i * 4)
  return Buffer.concat([head, data])
}
function mimo(req, res) {
  if (req.headers['api-key'] !== 'mimo-good') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Invalid API Key"}}') }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', audio: { data: floatWav(2400).toString('base64') } } }] }))
}

let BASE
before(async () => {
  await new Promise(r => fake.listen(0, '127.0.0.1', r))
  BASE = `http://127.0.0.1:${fake.address().port}/v1`
})
after(async () => {
  fake.close()
  await rm(home, { recursive: true, force: true })
})

test('填的内容：缺什么说清楚；改的时候 Key 留空就沿用；给网页的不带 Key', async () => {
  assert.throws(() => cloud.normalizeConn({ provider: 'openai' }), /要填 OpenAI 的 API Key/)
  assert.throws(() => cloud.normalizeConn({ provider: 'custom', model: 'kokoro' }), /要填接口地址/)
  assert.throws(() => cloud.normalizeConn({ provider: 'custom', baseUrl: 'ftp://x', model: 'm' }), /http/)
  assert.throws(() => cloud.normalizeConn({ provider: 'azure', key: 'abc' }), /区域/)
  assert.throws(() => cloud.normalizeConn({ provider: 'nope' }), /不认识/)
  const c = cloud.normalizeConn({ provider: 'custom', baseUrl: BASE + '/audio/speech/', model: 'kokoro', key: 'good' })
  assert.equal(c.baseUrl, BASE, '去掉多填的 /audio/speech 和结尾的斜杠')
  assert.equal(c.name, '其他（兼容 OpenAI 接口）')
  const saved = await cloud.saveConn(c)
  assert.match(saved.id, /^k[0-9a-f]{8}$/)
  if (process.platform !== 'win32') assert.equal(statSync(join(home, 'cloud-voices.json')).mode & 0o777, 0o600, 'Key 文件只有自己能读')
  const edited = cloud.normalizeConn({ provider: 'custom', baseUrl: BASE, model: 'kokoro', key: '' }, saved)
  assert.equal(edited.key, 'good', 'Key 留空 = 不改')
  const pub = cloud.listConns()[0]
  assert.equal(pub.key, undefined)
  assert.equal(pub.keyHint, '已填')
  assert.equal(cloud.publicConn({ ...saved, key: 'sk-1234567890abcd' }).keyHint, '…abcd')
  await cloud.deleteConn(saved.id)
  assert.deepEqual(cloud.listConns(), [])
})

test('合成：Bearer Key、模型和声音发对；Key 不对、限流、不给声音都报清楚；WAV 也认', async () => {
  const c = await cloud.saveConn(cloud.normalizeConn({ provider: 'custom', baseUrl: BASE, model: 'kokoro', key: 'good', name: '我的服务' }))
  const out = join(home, 'seg')
  assert.equal(await cloud.cloudSpeak(`${c.id}:zf_xiaoxiao`, '你好', out), '.mp3')
  assert.deepEqual(readFileSync(out + '.mp3'), MP3)
  const last = seen.at(-1)
  assert.equal(last.url, '/v1/audio/speech')
  assert.deepEqual(last.body, { model: 'kokoro', input: '你好', voice: 'zf_xiaoxiao', response_format: 'mp3' })
  assert.equal(await cloud.cloudSpeak(`${c.id}:wav`, '你好', out), '.wav')
  await assert.rejects(cloud.cloudSpeak(`${c.id}:busy`, '你好', out), e => e.status === 503 && /太频繁/.test(e.message))
  await assert.rejects(cloud.cloudSpeak(`${c.id}:json`, '你好', out), /没有返回声音.*no audio/)
  await assert.rejects(cloud.cloudSpeak('k00000000:x', '你好', out), /已经删了/)
  const bad = await cloud.saveConn(cloud.normalizeConn({ provider: 'custom', baseUrl: BASE, model: 'kokoro', key: 'wrong' }))
  await assert.rejects(cloud.cloudSpeak(`${bad.id}:zf_xiaoxiao`, '你好', out), e => e.status === 400 && /API Key 不对.*Incorrect API key/.test(e.message))
  // 声音列表：兼容服务有 /audio/voices 就用它
  assert.deepEqual((await cloud.connVoices(c)).map(v => v.id), ['zf_xiaoxiao', 'zm_yunxi'])
  // 缓存目录：换了模型就是另一个
  const t1 = cloud.cloudTag(`${c.id}:zf_xiaoxiao`)
  await cloud.saveConn({ ...c, model: 'kokoro-v2' })
  assert.notEqual(cloud.cloudTag(`${c.id}:zf_xiaoxiao`), t1)
  await cloud.saveConn(c)
  await cloud.deleteConn(bad.id)
})

test('朗读、问 AI 的回答都能用 API 语音合成（走缓存，第二次不再请求）', async () => {
  const [c] = cloud.listConns()
  const speech = createSpeech({ ffmpeg: () => null })
  try {
    const n = seen.length
    const f = await speech.say('今天读到第三章。', 'cloud', `${c.id}:zm_yunxi`)
    assert.match(f, /\.mp3$/)
    assert.deepEqual(readFileSync(f), MP3)
    assert.equal(await speech.say('今天读到第三章。', 'cloud', `${c.id}:zm_yunxi`), f)
    assert.equal(seen.length, n + 1)
    await assert.rejects(speech.say('你好', 'cloud', 'k00000000:x'), /已经删了/)
  } finally { speech.stop() }
})

test('接口：添加前先试一次，试不通不存；网页拿到的没有 Key；删了正在用的就清掉设置', async () => {
  const handle = createHandler({ prefix: '/api', pkgRoot: join(import.meta.dirname, '..'), speech: {} })
  const srv = createServer(handle)
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const url = p => `http://127.0.0.1:${srv.address().port}/api/${p}`
  const post = (p, body) => fetch(url(p), { method: 'POST', headers: { 'content-type': 'application/json', 'x-audiobook': '1' }, body: JSON.stringify(body) })
  try {
    for (const c of cloud.listConns()) await cloud.deleteConn(c.id)
    // 没填声音、Key 又不对：要说 Key 不对，不能说成「要填声音」
    let r = await post('cloud/save', { provider: 'custom', baseUrl: BASE, model: 'kokoro', key: 'wrong' })
    assert.equal(r.status, 422)
    const j = await r.json()
    assert.equal(j.testFailed, true)
    assert.match(j.error, /API Key 不对/)
    assert.equal(cloud.listConns().length, 0, '试不通就不存')
    r = await post('cloud/save', { provider: 'custom', baseUrl: BASE, model: 'kokoro', key: 'wrong', voice: 'zm_yunxi', force: true })
    assert.equal(r.status, 200, '「不试，直接保存」')
    r = await post('cloud/save', { id: (await r.json()).conn.id, provider: 'custom', baseUrl: BASE, model: 'kokoro', key: 'good', voice: '' })
    const ok = await r.json()
    assert.equal(ok.ok, true)
    assert.equal(ok.voice, `${ok.conn.id}:zf_xiaoxiao`, '没填声音：记下列表里的第一个')
    const list = await (await fetch(url('cloud'))).json()
    assert.ok(!JSON.stringify(list).includes('good'), '网页拿不到 Key')
    assert.ok(list.providers.siliconflow && list.providers.azure.region)
    const st = await (await fetch(url('status'))).json()
    assert.deepEqual(st.cloud, { ready: true, ids: [ok.conn.id], first: ok.voice })
    const vs = await (await fetch(url('voices'))).json()
    assert.ok(vs.cloud.voices.some(v => v.id === `${ok.conn.id}:zm_yunxi` && /zm_yunxi/.test(v.label)))
    await post('settings', { engine: 'cloud', voices: { cloud: ok.voice } })
    await post('cloud/delete', { id: ok.conn.id })
    const s = await (await fetch(url('settings'))).json()
    assert.equal(s.voices.cloud, '')
    assert.equal((await (await fetch(url('status'))).json()).cloud.ready, false)
  } finally { srv.close() }
})

test('小米 MiMo：api-key 头、chat/completions 格式；不标准的 WAV 理成 16 位单声道；Key 不对提醒要普通 API Key', async () => {
  const { wavDuration } = await import('../lib/exporter.js')
  const c = await cloud.saveConn(cloud.normalizeConn({ provider: 'mimo', key: 'mimo-good', baseUrl: BASE }))
  assert.equal(c.model, 'mimo-v2.5-tts')
  assert.equal(c.name, '小米 MiMo')
  assert.ok((await cloud.connVoices(c)).some(v => v.id === '冰糖'))
  const out = join(home, 'mimo')
  assert.equal(await cloud.cloudSpeak(`${c.id}:冰糖`, '你好', out), '.wav')
  const last = seen.at(-1)
  assert.equal(last.apiKey, 'mimo-good')
  assert.equal(last.auth, undefined, 'MiMo 的 Key 放在 api-key 头里')
  assert.deepEqual(last.body, { model: 'mimo-v2.5-tts', messages: [{ role: 'assistant', content: '你好' }], audio: { format: 'wav', voice: '冰糖' }, stream: false })
  const wav = readFileSync(out + '.wav')
  assert.equal(wav.readUInt16LE(20), 1, 'PCM')
  assert.equal(wav.readUInt16LE(22), 1, '单声道')
  assert.equal(wav.readUInt16LE(34), 16, '16 位')
  assert.equal(wav.readUInt32LE(40), 2400 * 2, '长度写实')
  assert.equal(wavDuration(wav), 0.1)
  assert.equal(wav.readInt16LE(44), Math.round(0.5 * 32767))
  // 朗读走 speech：WAV（没有 ffmpeg 时）照样缓存
  const speech = createSpeech({ ffmpeg: () => null })
  try { assert.match(await speech.say('第二句。', 'cloud', `${c.id}:茉莉`), /\.wav$/) } finally { speech.stop() }
  const bad = await cloud.saveConn({ ...c, id: '', key: 'token-plan' })
  await assert.rejects(cloud.cloudSpeak(`${bad.id}:冰糖`, '你好', out), /API Key 不对.*Token Plan 的 Key 不行/)
  await cloud.deleteConn(c.id)
  await cloud.deleteConn(bad.id)
})
