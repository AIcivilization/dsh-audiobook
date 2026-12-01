// lib/ming-synth.js — 本机 Ming 的常驻合成进程（python/ming_worker.py）
//
// 模型加载一次（约 10 秒，含预热），之后一句一句合成；请求在这里排队，worker 一次只做一句。
// 闲置 5 分钟就关掉进程，释放约 2 GB 内存；下次要用再开。
// 输出是 16 位单声道 WAV（采样率由模型定，通常 44.1 kHz）。

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { findMing, MING_WORKER } from './ming.js'

const WORKER = MING_WORKER || fileURLToPath(new URL('../python/ming_worker.py', import.meta.url))

/** 16 位 PCM → WAV 文件 */
export async function writePcmWav(file, pcm, rate) {
  const buf = Buffer.alloc(44 + pcm.length)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + pcm.length, 4); buf.write('WAVE', 8)
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34)
  buf.write('data', 36); buf.writeUInt32LE(pcm.length, 40)
  pcm.copy(buf, 44)
  await writeFile(file, buf)
}

/** @param {{ idleMs?: number }} [o] */
export function createMing({ idleMs = 5 * 60 * 1000 } = {}) {
  let child = null
  let loadedFrom = ''
  const waiting = new Map()
  let seq = 0
  let chain = Promise.resolve() // 一次只让一句进 worker
  let idle = null

  const stop = () => {
    clearTimeout(idle)
    if (child) { try { child.kill() } catch { /* 已经退了 */ } }
    child = null
    loadedFrom = ''
  }
  const touch = () => {
    clearTimeout(idle)
    idle = setTimeout(() => { if (!waiting.size) stop() }, idleMs)
    if (idle.unref) idle.unref()
  }

  function start(info) {
    // 和 dsh-her 的 worker 一样：-I（不读当前目录的模块），stdout 只放回复，日志走 stderr
    const c = spawn(info.python, ['-I', WORKER], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1' } })
    let stderr = ''
    c.stderr.on('data', d => { stderr = (stderr + d).slice(-3000) })
    createInterface({ input: c.stdout }).on('line', (line) => {
      let msg
      try { msg = JSON.parse(line) } catch { return }
      const w = waiting.get(msg.id)
      if (!w) return
      waiting.delete(msg.id)
      if (msg.ok) w.resolve(msg)
      else w.reject(new Error(`本机 Ming 合成失败：${msg.error || '未知错误'}`))
    })
    c.on('exit', (code) => {
      if (child === c) { child = null; loadedFrom = '' }
      const why = stderr.trim().split('\n').slice(-1)[0]
      for (const [id, w] of waiting) { w.reject(new Error(`本机 Ming 进程退出了（${code}）${why ? '：' + why : ''}`)); waiting.delete(id) }
    })
    c.stdin.on('error', () => {})
    return c
  }

  function send(body) {
    const id = ++seq
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject })
      child.stdin.write(JSON.stringify({ ...body, id }) + '\n')
    })
  }

  async function ensure(info) {
    if (child && loadedFrom === info.model) return
    stop()
    child = start(info)
    loadedFrom = info.model
    // 加载 + 预热（第一句要慢很多）
    await withTimeout(send({ op: 'load', model: info.model }), 10 * 60 * 1000, '加载本机 Ming 超时')
  }

  function withTimeout(p, ms, msg) {
    let t
    return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms) })]).finally(() => clearTimeout(t))
  }

  return {
    /**
     * 合成一句到 out（WAV）
     * @param {string} text
     * @param {string} voice 内置声音名，如「灵小雅」
     */
    speak(text, voice, out) {
      const job = chain.then(async () => {
        const info = findMing()
        if (!info) throw Object.assign(new Error('还没装本机 Ming：在「文本转音频下载」里点「下载本机 Ming」'), { status: 409 })
        await ensure(info)
        touch()
        const r = await withTimeout(send({ op: 'speak', text, voice }), 5 * 60 * 1000, '本机 Ming 合成超时')
        touch()
        const pcm = Buffer.from(r.pcm16, 'base64')
        await writePcmWav(out, pcm, r.sampleRate || 44100)
        return out
      })
      chain = job.catch(() => {})
      return job
    },
    stop,
    get busy() { return waiting.size > 0 },
  }
}
