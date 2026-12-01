// web/ming.js — 本机 Ming 的安装框：「文本转音频下载」和朗读的声音里共用
//
// 没装：一个「下载本机 Ming」按钮（约 2 GB，只要一次；装过 dsh-her / 听懂 的直接可用）；
// 装的时候显示步骤和进度，两秒问一次；装好或者失败就刷新外面的界面。

const MB = n => `${Math.round((n || 0) / 1048576)} MB`
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/** @param {object} st /status 里的 ming 字段 */
export function mingBox(st) {
  if (!st) return '<p class="note">正在看本机 Ming…</p>'
  if (!st.supported) return `<p class="note">${esc(st.reason)}。可以用微软 Edge 或本地离线。</p>`
  if (st.installing) {
    const i = st.installing
    const pct = i.total ? Math.round((i.done / i.total) * 100) : 0
    return `<p class="note">${esc(i.step)}${i.total ? `：${pct}%（${MB(i.done)} / ${MB(i.total)}）` : '…'}</p>
      <div class="bar"><i style="width:${pct}%"></i></div>
      <p class="note faint">可以关掉这里，装好了会自动可用。</p>`
  }
  if (st.ready) {
    return `<p class="note">本机 Ming 已就绪${st.shared ? '（用的是别的插件装好的模型，不用再下）' : ''}。离线合成，文字不联网。
      ${st.own ? '<br><button class="link-btn danger" data-ming="uninstall">卸载（释放约 2 GB）</button>' : ''}</p>`
  }
  return `<p class="note">${st.error ? `<span style="color:var(--bad)">${esc(st.error)}</span><br>` : ''}本机 Ming 是离线的中文男女声（十几个可选），在这台 Mac 上合成，<b>文字不联网</b>。
    第一次要下载约 2 GB（模型和运行环境，只要一次）。</p>
    <button class="btn primary" data-ming="install">${st.error ? '重试下载' : '下载本机 Ming'}</button>`
}

/**
 * 给安装框接上按钮和进度（框的内容在这里面换，不用整个界面重画）
 * @param {HTMLElement} root 框所在的容器
 * @param {{ api: Function, onChange: () => void, toast: (msg: string) => void }} o onChange：装好或者失败了，请外面重新取状态再画
 * @returns {() => void} 停止（界面重画时调用）
 */
export function wireMing(root, { api, onChange, toast }) {
  let timer = null
  const stop = () => { clearInterval(timer); timer = null }
  const bind = () => {
    root.querySelector('[data-ming="install"]')?.addEventListener('click', async () => {
      try { await api('ming/install', {}) } catch (e) { toast(e.message); return }
      render({ supported: true, installing: { step: '准备中（第一次约 1 分钟）' } })
      start()
    })
    root.querySelector('[data-ming="uninstall"]')?.addEventListener('click', async () => {
      if (!confirm('卸载本机 Ming？下次要用再下载。')) return
      try { await api('ming/uninstall', {}) } catch (e) { toast(e.message); return }
      onChange()
    })
  }
  const render = (st) => { root.innerHTML = mingBox(st); bind() }
  const tick = async () => {
    if (!root.isConnected) return stop()
    let st
    try { st = (await api('status')).ming } catch { return }
    if (st && st.installing) return render(st)
    stop()
    onChange()
  }
  const start = () => { stop(); timer = setInterval(tick, 2000) }
  bind()
  if (root.dataset.installing === '1') start()
  return stop
}
