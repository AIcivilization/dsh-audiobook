// web/cloud.js — 「声音 → API 语音」：用自己的 API Key 接别家的语音合成
//
// 没添加过：直接显示添加表单（选服务商、填 Key……）。添加过：选哪个 Key、哪个声音，下面能改、能删、能再添加。
// 保存前服务器会用这个 Key 试一次（合成一句「你好」或取声音列表），不对就说清楚哪里不对；也可以不试直接存。
// Key 只存在服务器上，网页只看得到末四位。

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const ORDER = ['mimo', 'siliconflow', 'openai', 'elevenlabs', 'azure', 'custom']
const OTHER = '__other__'

/**
 * @param {HTMLElement} root 放这一块的容器
 * @param {object} o
 * @param {Function} o.api panel.js 的 api
 * @param {(msg: string) => void} o.toast
 * @param {{ engine: string, voice: string }} o.active 正在用的朗读方式和声音
 * @param {(voice: string) => Promise<void>} o.onUse 选了一个声音（'连接编号:声音'）
 * @param {() => Promise<void>} o.onChanged 添加、改、删了 Key：外面重新取状态
 */
export async function wireCloud(root, o) {
  let data
  let form = null // 正在填的表单：{ id?, provider, ... }；null = 显示列表
  let conn = '' // 列表里选中的连接
  const voices = new Map() // 连接编号 → 声音列表

  root.innerHTML = '<div class="empty">正在读…</div>'
  try { data = await o.api('cloud') } catch (e) { root.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return }
  const activeConn = o.active.engine === 'cloud' ? o.active.voice.split(':')[0] : ''
  conn = data.conns.some(c => c.id === activeConn) ? activeConn : (data.conns[0] || {}).id || ''
  if (!data.conns.length) form = { provider: 'mimo' }
  draw()

  async function loadVoices(id, fresh) {
    if (!fresh && voices.has(id)) return
    try { voices.set(id, (await o.api(`cloud/voices?id=${encodeURIComponent(id)}${fresh ? '&fresh=1' : ''}`)).voices) } catch (e) { voices.set(id, []); o.toast(e.message) }
    if (root.isConnected && !form && conn === id) draw()
  }

  function draw() {
    if (!root.isConnected) return
    if (form) return drawForm()
    const c = data.conns.find(x => x.id === conn)
    if (!voices.has(conn)) loadVoices(conn)
    const list = voices.get(conn)
    const cur = o.active.engine === 'cloud' && o.active.voice.startsWith(conn + ':') ? o.active.voice.slice(conn.length + 1) : c.voice
    const known = list && list.some(v => v.id === cur)
    root.innerHTML = `
      <div class="field"><label>用哪个 API Key</label>
        <select class="input" id="c-conn">${data.conns.map(x => `<option value="${esc(x.id)}" ${x.id === conn ? 'selected' : ''}>${esc(x.name)}（${esc(x.providerName)}${x.keyHint ? ' · Key ' + esc(x.keyHint) : ''}）</option>`).join('')}</select></div>
      <div class="field"><label>声音</label>
        ${list ? `<select class="input" id="c-voice">
          ${!known && cur ? `<option value="${esc(cur)}" selected>${esc(cur)}</option>` : ''}
          ${list.map(v => `<option value="${esc(v.id)}" ${v.id === cur ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}
          <option value="${OTHER}">填别的声音编号…</option></select>
          <input class="input" id="c-voice-x" placeholder="声音编号（看这个服务的说明）" style="margin-top:6px" hidden>`
        : '<div class="faint">正在取声音列表…</div>'}</div>
      <div class="row"><button class="btn primary" id="c-use" ${list ? '' : 'disabled'}>用这个声音</button>
        <button class="btn" id="c-add">＋ 添加 API Key</button></div>
      <p class="note">${esc(c.providerName)}${c.model ? ' · 模型 ' + esc(c.model) : ''}${c.baseUrl ? ' · ' + esc(c.baseUrl) : ''}
        <button class="link-btn" id="c-edit">修改</button> <button class="link-btn danger" id="c-del">删除</button>
        ${['elevenlabs', 'azure', 'custom'].includes(c.provider) ? '<button class="link-btn" id="c-reload">刷新声音列表</button>' : ''}</p>
      <p class="note">朗读的文字会发到这个服务商合成，按它的价格收费。合成好的每一段会缓存下来，重听、导出不再花钱。也能在「文本转音频下载」里用。</p>`
    const sel = root.querySelector('#c-conn')
    sel.onchange = () => { conn = sel.value; draw() }
    const vs = root.querySelector('#c-voice')
    const vx = root.querySelector('#c-voice-x')
    if (vs) vs.onchange = () => { vx.hidden = vs.value !== OTHER; if (!vx.hidden) vx.focus() }
    root.querySelector('#c-use').onclick = async () => {
      const v = vs && vs.value === OTHER ? vx.value.trim() : vs ? vs.value : ''
      if (!v) { o.toast('先填声音编号'); return }
      await o.onUse(`${conn}:${v}`)
    }
    root.querySelector('#c-add').onclick = () => { form = { provider: 'mimo' }; draw() }
    root.querySelector('#c-edit').onclick = () => { form = { ...c }; draw() }
    root.querySelector('#c-reload')?.addEventListener('click', () => { voices.delete(conn); draw(); loadVoices(conn, true) })
    root.querySelector('#c-del').onclick = async () => {
      if (!confirm(`删除「${c.name}」这个 API Key？用它合成好的缓存不会马上删，以后会自动清掉。`)) return
      try { data.conns = (await o.api('cloud/delete', { id: conn })).conns } catch (e) { o.toast(e.message); return }
      conn = (data.conns[0] || {}).id || ''
      if (!data.conns.length) form = { provider: 'mimo' }
      await o.onChanged()
      draw()
    }
  }

  function drawForm(error = '') {
    const P = data.providers[form.provider]
    const editing = Boolean(form.id)
    const field = (id, label, input, hint = '') => `<div class="field"><label for="${id}">${label}</label>${input}${hint ? `<div class="faint" style="margin-top:3px">${hint}</div>` : ''}</div>`
    const val = k => esc(form[k] || '')
    const baseInput = `<input class="input" id="f-base" value="${val('baseUrl')}" placeholder="${esc(P.baseUrl || 'http://127.0.0.1:8880/v1')}">`
    root.innerHTML = `
      ${data.conns.length || editing ? `<p class="note" style="margin-top:0"><button class="link-btn" id="f-back">← 返回</button></p>` : '<p class="note" style="margin-top:0">用你自己在别家语音服务申请的 API Key 朗读、转音频。</p>'}
      <div class="field"><label>服务商</label>
        <div class="seg-tabs" style="flex-wrap:wrap">${ORDER.map(p => `<button data-p="${p}" class="${p === form.provider ? 'on' : ''}" style="flex:1 1 30%;white-space:nowrap">${esc(data.providers[p].short || data.providers[p].name)}</button>`).join('')}</div></div>
      <p class="note">${esc(P.note)}${P.keyUrl ? ` <a href="${esc(P.keyUrl)}" target="_blank" rel="noopener noreferrer">去拿 Key ↗</a>` : ''}</p>
      ${field('f-key', `API Key${P.key === 'optional' ? '（可以不填）' : ''}`, `<input class="input" id="f-key" type="password" autocomplete="off" spellcheck="false" value="${val('key')}" placeholder="${editing && form.keyHint ? `留空 = 不改（现在是 ${esc(form.keyHint)}）` : '粘贴到这里'}">`, 'Key 只存在运行插件的这台电脑上，网页里只显示末四位。')}
      ${P.region ? field('f-region', '区域', `<input class="input" id="f-region" value="${val('region')}" placeholder="例如 eastasia、eastus">`) : ''}
      ${P.base === 'required' ? field('f-base', '接口地址', baseInput, '填到 /v1 为止，插件会在后面接 /audio/speech') : ''}
      ${P.models.length || form.provider === 'custom' ? field('f-model', '模型', `<input class="input" id="f-model" list="f-models" value="${val('model') || esc(P.models[0] || '')}" placeholder="例如 tts-1、kokoro"><datalist id="f-models">${P.models.map(m => `<option value="${esc(m)}">`).join('')}</datalist>`) : ''}
      ${field('f-voice', `默认声音${form.provider === 'custom' ? '' : '（可以不填）'}`, `<input class="input" id="f-voice" value="${val('voice')}" placeholder="${form.provider === 'custom' ? '例如 alloy、zf_xiaoxiao' : '不填就用列表里的第一个'}">`)}
      ${field('f-name', '名字（可以不填）', `<input class="input" id="f-name" value="${val('name')}" placeholder="${esc(P.name)}">`)}
      ${P.base === 'optional' ? `<details ${form.baseUrl ? 'open' : ''}><summary class="faint">接口地址（用中转或代理时才填）</summary>${field('f-base', '接口地址', baseInput)}</details>` : ''}
      ${error ? `<p class="note" style="color:var(--bad)">${esc(error)}</p>` : ''}
      <div class="row"><button class="btn primary" id="f-save">${editing ? '保存' : '添加'}并试一下</button>
        ${error ? '<button class="btn" id="f-force">不试，直接保存</button>' : ''}</div>`
    const read = () => {
      const v = id => { const el = root.querySelector('#' + id); return el ? el.value.trim() : '' }
      Object.assign(form, { key: v('f-key'), region: v('f-region'), baseUrl: v('f-base'), model: v('f-model'), voice: v('f-voice'), name: v('f-name') })
    }
    for (const b of root.querySelectorAll('[data-p]')) {
      b.onclick = () => {
        read()
        if (b.dataset.p === form.provider) return
        // 换服务商：Key、地址、模型、声音都是那一家的，清掉
        form = { id: form.id, keyHint: form.keyHint, provider: b.dataset.p, name: '' }
        drawForm()
      }
    }
    root.querySelector('#f-back')?.addEventListener('click', () => { form = null; draw() })
    const save = async (force) => {
      read()
      const btn = root.querySelector('#f-save')
      btn.disabled = true
      btn.textContent = force ? '正在保存…' : '正在试…'
      let r
      try {
        r = await o.api('cloud/save', { id: form.id || '', provider: form.provider, key: form.key, region: form.region, baseUrl: form.baseUrl, model: form.model, voice: form.voice, name: form.name, force })
      } catch (e) { drawForm(e.message); return }
      data.conns = r.conns
      conn = r.conn.id
      voices.delete(conn)
      form = null
      o.toast(force ? '保存好了' : '试过了，能用')
      await o.onChanged()
      await o.onUse(r.voice)
    }
    root.querySelector('#f-save').onclick = () => save(false)
    root.querySelector('#f-force')?.addEventListener('click', () => save(true))
  }
}
