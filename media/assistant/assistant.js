/* Eamon 的 AI 分身：右下角的对话入口。
 * 和作品集主脚本互相独立：页面加载完、浏览器空闲时才创建；只读取页面状态（是否进入作品页、当前章节、
 * 打开的详情），不调用也不修改主脚本。收起时不挂观察器和全局监听，展开时才开始跟随页面变化。 */
(() => {
  'use strict'
  const BASE = new URL('.', document.currentScript?.src || new URL('media/assistant/', location.href)).href

  const PANEL_OF_VIEW = { 'project-intro': 'profile', 'view-internships': 'intern', 'view-projects': 'project', 'view-about': 'about' }
  const TITLES = { home: '首页', profile: '个人介绍', intern: '实习经历', project: '个人项目', about: '关于我' }
  const PROMPTS = {
    home: ['你是谁？', '有哪些作品？'],
    profile: ['介绍一下自己', '怎么联系你？'],
    intern: ['你的实习经历？', '你会做什么？'],
    project: ['介绍蜂鸟', '介绍静食', '介绍 Tide', '介绍小剪', '介绍天地缓缓', '介绍零号群岛', '介绍小间', '介绍 Vibe Coding 小技巧'],
    about: ['你怎么做产品？', '有哪些作品？'],
  }
  // 按项目详情或书架上选中的封面推荐问题。服务端只知道当前章节。
  const DETAIL_PROMPTS = {
    '蜂鸟 Hummingbird': ['蜂鸟的产品路线图', '蜂鸟的记忆怎么工作？'],
    '静食': ['静食怎么测拍照记餐？', '小满怎么避免误拦？'],
    'Tide': ['Tide 怎么验收？', 'Tide 的网页端怎么做？'],
    '小剪': ['小剪解决什么问题？', '小剪的快捷键怎么用？'],
    '天地缓缓': ['天地缓缓获了什么奖？', '天地缓缓的四枚徽章有什么寓意？'],
    '零号群岛': ['零号群岛怎么玩？', '零号群岛能接哪些 Agent？'],
    '小间': ['小间是为谁做的？', '小间怎么核对饰品细节？'],
    'Vibe Coding 小技巧': ['Vibe Coding 短片怎么做动画？', '口播和字幕怎么对齐？'],
    'Wellcee': ['小Cee 解决什么问题？', '小Cee 的评测怎么做？'],
    'SkyReels': ['五维评分是怎么评的？', '错例修复率怎么提升的？'],
    'CreatiBI': ['商品复刻怎么设计的？', '为什么把复刻放到首页？'],
    'README': ['你怎么做产品？', '为什么做 AI 产品？'],
  }

  // 入场动画在字体和首图就绪后开始，助手等页面加载完再空闲创建，不和它抢主线程。
  // 网络很慢时 load 可能很久才触发，最多等 6 秒，那时入场动画早已结束。
  let started = false
  const start = () => {
    if (started) return
    started = true
    const idle = window.requestIdleCallback || (run => setTimeout(run, 1))
    setTimeout(() => idle(init, { timeout: 3000 }), 1200)
  }
  if (document.readyState === 'complete') start()
  else {
    addEventListener('load', start, { once: true })
    setTimeout(start, 4800)
  }

  function init() {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = BASE + 'assistant.css'
    link.onload = build
    link.onerror = () => console.error('Eamon AI 分身：样式加载失败，入口没有显示。')
    document.head.append(link)
  }

  function build() {
    const root = document.createElement('div')
    root.id = 'eamon-dock'
    root.lang = 'zh-CN'
    root.innerHTML = `<div class="ed-dock" data-folded>
<section class="ed-sheet" id="ed-sheet" aria-label="与 Eamon 的 AI 分身对话">
<div class="ed-head"><div class="ed-name"><i class="ed-dot" aria-hidden="true"></i>Eamon · AI 分身</div><span class="ed-context"></span>
<button class="ed-history" type="button" aria-controls="ed-thread" aria-expanded="false" hidden></button>
<button class="ed-min" type="button" aria-label="收起对话"><svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M2 7h10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button></div>
<div class="ed-thread" id="ed-thread" role="region" aria-label="对话内容" tabindex="0"></div>
<div class="ed-suggest" role="group" aria-label="推荐问题"></div>
</section>
<div class="ed-bottom">
<form class="ed-form" aria-label="提问"><textarea name="question" rows="1" maxlength="300" aria-label="向 Eamon 提问" placeholder="问问 Eamon…" enterkeyhint="send"></textarea>
<button class="ed-send" type="submit" aria-label="发送问题" disabled><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button></form>
<button class="ed-actor" type="button" aria-controls="ed-sheet" aria-expanded="false" aria-label="打开 Eamon 的 AI 分身"><img alt="" width="88" height="88" decoding="async" draggable="false"></button>
</div>
<span class="ed-sr" role="status"></span>
</div>`
    const q = s => root.querySelector(s)
    const dock = q('.ed-dock'), actor = q('.ed-actor'), form = q('.ed-form'), input = q('textarea'), send = q('.ed-send'),
      thread = q('.ed-thread'), suggest = q('.ed-suggest'), contextEl = q('.ed-context'), historyBtn = q('.ed-history'),
      status = q('.ed-sr')
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    const sessionId = crypto.randomUUID?.()
    const shade = document.getElementById('pd-shade')
    let panel = '', detail = '', pinned = false, pending = false, restoringFocus = false
    let hideTimer, openTimer, writing = null, lastPointer = ''
    q('.ed-actor img').src = BASE + 'avatar.webp'
    document.body.append(root)

    const button = (label, className, run) => {
      const el = document.createElement('button')
      el.type = 'button'
      el.className = className
      el.textContent = label
      el.onclick = run
      return el
    }
    const shown = () => !dock.hasAttribute('data-folded')
    const toEnd = () => { thread.scrollTop = thread.scrollHeight }

    // 详情弹窗的显隐由主脚本写在内联样式上，读内联值不会触发样式计算。
    function readContext() {
      if (shade?.style.visibility === 'visible') {
        const kicker = document.getElementById('pd-kicker')?.textContent || ''
        const p = kicker.startsWith('个人项目') ? 'project' : kicker.startsWith('关于我') ? 'about' : ''
        if (p) return [p, p === 'about' ? 'README' : (document.getElementById('pd-name')?.textContent || '').trim()]
      }
      if (!document.body.classList.contains('is-case')) return ['home', '']
      const view = document.querySelector('#display .view.show')
      const current = PANEL_OF_VIEW[view?.id] || 'home'
      return [current, current === 'intern' ? view.querySelector('.selected .caption b')?.textContent || '' : '']
    }
    function update() {
      const [p, d] = readContext()
      if (p === panel && d === detail) return
      panel = p
      detail = d
      contextEl.textContent = d ? TITLES[p] + ' · ' + d : TITLES[p]
      suggest.replaceChildren(...((d && DETAIL_PROMPTS[d]) || PROMPTS[p]).map(label => button(label, '', () => ask(label))))
      syncInput()
    }
    function syncInput() {
      send.disabled = pending || !input.value.trim()
      for (const chip of suggest.children) chip.disabled = pending
      input.rows = 1
      if (input.value) input.rows = Math.min(dock.hasAttribute('data-short') ? 2 : 4, Math.max(1, Math.ceil((input.scrollHeight - 6) / 22)))
    }

    // 键盘弹起时，visualViewport 比布局视口矮，把助手抬到键盘上方。只在数值变化时写样式。
    let fitKey = ''
    function fit() {
      const vv = window.visualViewport, height = Math.round(vv ? vv.height : innerHeight)
      const keyboard = Math.round(Math.max(0, innerHeight - height - (vv ? vv.offsetTop : 0)))
      const typing = keyboard > 80
      const key = height + ',' + (typing ? keyboard : 0)
      if (key === fitKey) return
      fitKey = key
      root.style.setProperty('--ed-vh', height + 'px')
      root.style.setProperty('--ed-kb', (typing ? keyboard : 0) + 'px')
      root.toggleAttribute('data-keyboard', typing)
      dock.toggleAttribute('data-short', typing || height < 520)
    }

    let observer = null, frame = 0
    const schedule = () => { frame ||= requestAnimationFrame(() => { frame = 0; update(); fit() }) }
    const outsidePointer = e => { if (!root.contains(e.target)) close() }
    const outsideEscape = e => {
      if (e.key !== 'Escape' || e.isComposing || root.contains(e.target)) return
      e.stopPropagation() // 先收起助手，再按一次 Esc 才关闭作品详情
      close()
    }
    function watch(on) {
      const method = on ? 'addEventListener' : 'removeEventListener'
      if (on) {
        observer = new MutationObserver(schedule)
        observer.observe(document.body, { attributes: true, attributeFilter: ['class'] })
        for (const view of document.querySelectorAll('#display .view')) observer.observe(view, { attributes: true, attributeFilter: ['class'] })
        for (const book of document.querySelectorAll('#view-internships .volume')) observer.observe(book, { attributes: true, attributeFilter: ['class'] })
        if (shade) observer.observe(shade, { attributes: true, attributeFilter: ['style'] })
      } else {
        observer?.disconnect()
        observer = null
        cancelAnimationFrame(frame)
        frame = 0
      }
      window[method]('resize', schedule)
      window.visualViewport?.[method]('resize', schedule)
      window.visualViewport?.[method]('scroll', schedule)
      document[method]('pointerdown', outsidePointer, true)
      document[method]('keydown', outsideEscape, true)
    }

    function open(lock) {
      clearTimeout(hideTimer)
      clearTimeout(openTimer)
      if (lock) pinned = true
      if (shown()) return
      dock.removeAttribute('data-folded')
      actor.setAttribute('aria-expanded', 'true')
      actor.setAttribute('aria-label', '聚焦提问框')
      update()
      fit()
      watch(true)
      syncInput()
      toEnd()
    }
    function close(restore = false) {
      clearTimeout(hideTimer)
      clearTimeout(openTimer)
      pinned = false
      if (!shown()) return
      dock.setAttribute('data-folded', '')
      actor.setAttribute('aria-expanded', 'false')
      actor.setAttribute('aria-label', '打开 Eamon 的 AI 分身')
      watch(false)
      fitKey = ''
      root.style.setProperty('--ed-kb', '0px')
      root.removeAttribute('data-keyboard')
      if (restore) {
        restoringFocus = true
        actor.focus({ preventScroll: true })
        restoringFocus = false
      } else if (root.contains(document.activeElement)) document.activeElement.blur()
    }

    // 逐字显示回复。回复堆积较多时加快，避免读者干等。
    function render(turn, replay = '') {
      if (writing) writing()
      const line = turn.querySelector('.ed-answer'), more = turn.querySelector('.ed-more'), chars = Array.from(replay)
      const text = document.createTextNode('')
      let i = 0, timer = null, stick = true, complete = !!replay, instant = reduced.matches
      const onScroll = () => { stick = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 24 }
      const follow = () => { if (stick && turn === thread.lastElementChild) toEnd() }
      function stop() {
        clearTimeout(timer)
        timer = null
        thread.removeEventListener('scroll', onScroll)
        line.classList.remove('ed-writing')
        actor.removeAttribute('data-typing')
        status.textContent = line.textContent
        writing = null
      }
      function tick() {
        timer = null
        if (instant) {
          text.data = chars.join('')
          i = chars.length
        } else if (i < chars.length) text.appendData(chars[i++])
        if (i < chars.length) {
          const backlog = chars.length - i
          timer = setTimeout(tick, backlog > 60 ? 12 : '，。？！、；：'.includes(chars[i - 1]) ? 140 : 40)
        } else if (complete) {
          stop()
          more.hidden = false
          more.textContent = '↻ 重播'
          more.onclick = () => { if (!pending) render(turn, chars.join('')) }
        }
        follow()
      }
      writing = () => { clearTimeout(timer); instant = true; more.hidden = true; tick() }
      line.replaceChildren(text)
      line.classList.add('ed-writing')
      actor.setAttribute('data-typing', '')
      more.className = 'ed-more'
      more.textContent = '显示全文'
      more.hidden = instant
      more.onclick = writing
      thread.addEventListener('scroll', onScroll, { passive: true })
      tick()
      return {
        append(part) { chars.push(...Array.from(part)); if (!timer) tick() },
        finish() { complete = true; if (!timer) tick() },
        fail(message, retry) {
          line.textContent = message
          stop()
          more.hidden = !retry
          more.className = 'ed-more ed-retry'
          more.textContent = '重试'
          more.onclick = retry || null
          follow()
        },
      }
    }
    function historyView(all) {
      const count = thread.childElementCount
      historyBtn.hidden = count < 2
      historyBtn.setAttribute('aria-expanded', String(all))
      historyBtn.textContent = all ? '只看最新' : '上文 ' + Math.max(0, count - 1)
      thread.classList.toggle('ed-all', all)
      if (all && count > 1) thread.scrollTop = thread.children[count - 2].offsetTop - thread.firstElementChild.offsetTop
      else toEnd()
    }
    function createTurn(question) {
      thread.querySelector('.ed-retry')?.remove()
      const turn = document.createElement('div')
      turn.className = 'ed-turn'
      for (const name of ['ed-ask', 'ed-answer', 'ed-tools']) {
        const el = document.createElement('div')
        el.className = name
        turn.append(el)
      }
      turn.firstChild.textContent = question
      turn.lastChild.append(button('显示全文', 'ed-more', null))
      thread.append(turn)
      historyView(false)
      return { turn, question, panel, requestId: crypto.randomUUID?.() }
    }

    class ChatError extends Error {}
    async function readReply(response, append) {
      if (!response.headers.get('Content-Type')?.startsWith('text/event-stream') || !response.body)
        throw new ChatError('没有收到回复，请稍后重试。')
      const reader = response.body.getReader(), decoder = new TextDecoder()
      let buffer = '', received = false
      for (;;) {
        const { value, done } = await reader.read()
        if (done) throw new ChatError('回复中断了，请重试。')
        buffer += decoder.decode(value, { stream: true })
        const events = buffer.split(/\r?\n\r?\n/)
        buffer = events.pop()
        for (const event of events) {
          const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n')
          if (!data) continue
          const message = JSON.parse(data)
          if (message.type === 'error' && typeof message.error === 'string' && message.error) throw new ChatError(message.error)
          if (message.type === 'delta' && typeof message.text === 'string') {
            if (message.text.trim()) received = true
            append(message.text)
          } else if (message.type === 'done' && received) return
          else throw new ChatError('收到的回复不完整，请重试。')
        }
      }
    }
    async function postChat(payload, append) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 60000)
      try {
        const response = await fetch('/api/chat', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error', signal: controller.signal,
          body: JSON.stringify({ sessionId, ...payload }),
        })
        if (!response.ok) {
          const { error } = await response.json().catch(() => ({}))
          throw new ChatError(typeof error === 'string' && error ? error : '对话服务暂时不可用，请稍后重试。')
        }
        return await readReply(response, append)
      } finally {
        clearTimeout(timer)
        controller.abort()
      }
    }
    async function ask(question, retry) {
      if (pending) return
      open(true)
      if (!retry) update()
      const item = retry || createTurn(question)
      const output = render(item.turn)
      if (location.protocol === 'file:') return output.fail('请通过网址打开作品集后再提问。')
      if (!sessionId || !item.requestId) return output.fail('当前浏览器不支持对话，请换用新版浏览器。')
      pending = true
      syncInput()
      try {
        await postChat({ requestId: item.requestId, question: item.question, panel: item.panel }, output.append)
        output.finish()
      } catch (error) {
        const message = error instanceof ChatError ? error.message
          : error?.name === 'AbortError' ? '等待回复超时，请重试。' : '连接对话服务失败，请重试。'
        output.fail(message, () => ask(question, item))
      } finally {
        pending = false
        syncInput()
      }
    }

    actor.addEventListener('pointerdown', e => { lastPointer = e.pointerType })
    actor.addEventListener('pointerenter', e => {
      if (e.pointerType !== 'mouse' || shown()) return
      clearTimeout(openTimer)
      openTimer = setTimeout(() => open(false), 140)
    })
    actor.addEventListener('focus', () => { if (!restoringFocus && actor.matches(':focus-visible')) open(true) })
    actor.addEventListener('click', e => {
      const touch = (e.pointerType || lastPointer) === 'touch'
      lastPointer = ''
      open(true)
      if (!touch) input.focus({ preventScroll: true }) // 手机上点开先看推荐问题，不直接弹键盘
    })
    dock.addEventListener('pointerenter', () => clearTimeout(hideTimer))
    dock.addEventListener('pointerleave', e => {
      clearTimeout(openTimer)
      if (e.pointerType === 'mouse' && !pinned && shown()) hideTimer = setTimeout(() => close(), 360)
    })
    q('.ed-min').onclick = () => close(true)
    historyBtn.onclick = () => historyView(!thread.classList.contains('ed-all'))
    input.addEventListener('focus', () => open(true))
    input.addEventListener('input', syncInput)
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault()
        form.requestSubmit()
      }
    })
    form.addEventListener('submit', e => {
      e.preventDefault()
      if (send.disabled) return
      const question = input.value.trim()
      input.value = ''
      syncInput()
      ask(question)
    })

    // 作品集在 window 上用滚轮、方向键、空格和滑动翻章节。助手里的输入、滚动和点按不能传出去。
    root.addEventListener('keydown', e => {
      if (!shown()) return // 收起时只剩头像按钮，按键照常交给作品集，和页面上其他按钮一致
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault()
        close(true)
      }
      e.stopPropagation()
    })
    root.addEventListener('pointerdown', e => { if (shown() && e.target.closest('.ed-sheet, .ed-form')) pinned = true })
    const scrollable = e => e.target instanceof Element && e.target.closest('.ed-thread, textarea')
    root.addEventListener('wheel', e => { if (!scrollable(e)) e.preventDefault(); e.stopPropagation() }, { passive: false })
    root.addEventListener('touchmove', e => { if (!scrollable(e) && e.cancelable) e.preventDefault(); e.stopPropagation() }, { passive: false })
    for (const type of ['touchstart', 'touchend', 'touchcancel']) root.addEventListener(type, e => e.stopPropagation(), { passive: true })
  }
})()
