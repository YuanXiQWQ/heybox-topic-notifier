/** @file 管理表单的本地时间转换与重复提交反馈。 */
/** 成功反馈与设置页保持相同的展示时间。 */
const adminSuccessDurationMs = 3000;
/** 服务端表单跳转后呈现的成功提示。 */
const savedFeedback = document.querySelector('.admin-panel > .inline-action-status[role="status"]');
if (savedFeedback) setTimeout(() => savedFeedback.remove(), adminSuccessDurationMs);

for (const form of document.querySelectorAll('.admin-panel form')) {
  form.addEventListener('submit', () => {
    const expires = form.querySelector('input[name="expiresAt"]');
    if (expires instanceof HTMLInputElement && expires.value) {
      const value = new Date(expires.value).toISOString();
      expires.type = 'hidden';
      expires.value = value;
    }
    for (const button of form.querySelectorAll('button[type="submit"]')) {
      if (button instanceof HTMLButtonElement) button.disabled = true;
    }
  });
}

/** 恢复浏览器返回页面时的提交按钮，表单仍由服务器重新验证。 */
addEventListener('pageshow', () => {
  for (
      const button of document.querySelectorAll(
      '.admin-panel button[type="submit"]',
  )
      ) {
    if (button instanceof HTMLButtonElement) button.disabled = false;
  }
});

/**
 * 自动保存全站提醒规则，按编辑顺序提交有效的设置。
 * @param {HTMLFormElement} form 管理员规则表单。
 * @param {() => Promise<void>} refresh 保存后刷新当前提醒。
 * @param {() => Promise<void>} start 在当前面板启动验证。
 */
function initVerificationSettings(form, refresh, start) {
  const fields = form.elements;
  const status = form.querySelector('[data-autosave-status]');
  const mode = form.querySelector('[data-mode]');
  let timer, statusTimer, pending, navigationRevision = 0;

  /** @return {string} 当前可提交字段的快照。 */
  function snapshot() {
    return new URLSearchParams(new FormData(form)).toString();
  }

  /** 两个阈值独立启用，组合方式只在两者同时启用时显示。 */
  function syncControls() {
    fields.minutes.disabled = !fields.time.checked;
    fields.rounds.disabled = !fields.count.checked;
    mode.hidden = fields.minutes.disabled || fields.rounds.disabled;
  }

  syncControls();
  let saved = snapshot();

  /**
   * @param {string} text 本地化保存反馈。
   * @param {string} state 反馈的视觉状态。
   */
  function showStatus(text, state) {
    clearTimeout(statusTimer);
    status.textContent = text;
    status.dataset.state = state;
    if (state === 'success') statusTimer = setTimeout(() => showStatus('', ''), adminSuccessDurationMs);
  }

  /**
   * 在浏览器关闭或重新加载前提示尚未保存的修改。
   * @param {BeforeUnloadEvent} event 离开页面事件。
   */
  function guardUnload(event) {
    if (form.hidden || (!pending && snapshot() === saved)) return;
    event.preventDefault();
    event.returnValue = '';
  }

  /** @return {Promise<boolean>} 当前表单已收到服务端保存确认。 */
  async function persist() {
    let body = snapshot();
    if (body === saved) {
      if (status.dataset.state !== 'success') showStatus('', '');
      return true;
    }
    while (body !== saved) {
      if (!form.checkValidity()) {
        showStatus(form.dataset.autosaveInvalid, 'error');
        return false;
      }
      showStatus(form.dataset.autosaveSaving, 'pending');
      try {
        const response = await fetch(form.action, {
          method: 'POST',
          headers: {'x-autosave': '1', 'content-type': 'application/x-www-form-urlencoded'},
          body,
          redirect: 'error',
          keepalive: true,
        });
        if (response.status !== 204) throw new Error();
        saved = body;
      } catch {
        saved = undefined;
        const latest = snapshot();
        if (latest !== body) {
          body = latest;
          continue;
        }
        showStatus(form.dataset.autosaveError, 'error');
        return false;
      }
      body = snapshot();
    }
    showStatus(form.dataset.autosaveSaved, 'success');
    void refresh();
    return true;
  }

  /** @return {Promise<boolean>} 合并防抖和导航触发的保存请求。 */
  function flush() {
    clearTimeout(timer);
    if (!pending) {
      pending = persist().finally(() => {
        pending = undefined;
        if (snapshot() === saved) removeEventListener('beforeunload', guardUnload);
      });
    }
    return pending;
  }

  /** 同步控件后合并连续输入，避免逐字符提交。 */
  function schedule() {
    syncControls();
    if (snapshot() !== saved) showStatus(form.dataset.autosaveSaving, 'pending');
    addEventListener('beforeunload', guardUnload);
    clearTimeout(timer);
    timer = setTimeout(flush, 450);
  }

  form.addEventListener('input', schedule);
  form.addEventListener('change', schedule);

  /**
   * 保存编辑后再导航。验证卡片在当前面板启动，重复点击不会重建页面或抢占会话。
   * @param {MouseEvent} event 页面点击。
   * @return {Promise<void>} 保存完成后才打开目标。
   */
  async function guardLink(event) {
    if (form.hidden || event.defaultPrevented || event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link || link.hasAttribute('download') ||
        (link.target && link.target !== '_self') || link.origin !== location.origin) return;
    const verify = link.hasAttribute('data-verify-link');
    const dirty = pending || snapshot() !== saved;
    if (!verify && !dirty) return;
    event.preventDefault();
    const revision = ++navigationRevision;
    if ((dirty && !await flush()) || revision !== navigationRevision) return;
    if (verify) await start();
    else location.assign(link.href);
  }

  /**
   * 同步处理快捷导航表单和设置表单的隐式提交。
   * @param {SubmitEvent} event 页面表单提交。
   * @return {Promise<void>} 保留原生导航和表单参数。
   */
  async function guardSubmit(event) {
    if (event.target === form) {
      event.preventDefault();
      await flush();
      return;
    }
    const target = event.target;
    if (form.hidden || event.defaultPrevented || !(target instanceof HTMLFormElement) ||
        !target.matches('form.nav-item') || target.method !== 'get' ||
        (!pending && snapshot() === saved)) return;
    event.preventDefault();
    const revision = ++navigationRevision;
    if (await flush() && revision === navigationRevision) {
      target.requestSubmit(event.submitter ?? undefined);
    }
  }

  document.addEventListener('click', guardLink);
  document.addEventListener('submit', guardSubmit);
}

/**
 * 管理全站提醒和临时画面，不在浏览器保存挑战或回执。
 * @param {HTMLElement} root 解锁后的验证区域。
 */
function initVerification(root) {
  const rules = root.querySelector('.verification-rules');
  const card = root.querySelector('[data-incident]');
  const link = card.querySelector('[data-verify-link]');
  const view = root.querySelector('.verification-view');
  const canvas = view.querySelector('canvas');
  const message = root.querySelector('[data-verification-status]');
  const csrfToken = rules.elements.csrfToken.value;
  let active, timer, checking = false;
  initVerificationSettings(rules, refresh, start);
  const panel = root.closest('[data-admin-remaining]');
  /**
   * 授权结束后收起敏感内容，并在独立页面重新验证。
   */
  function lockPanel() {
    const verify = active?.id || new URLSearchParams(location.search).get('verify');
    rules.hidden = true;
    if (panel) panel.hidden = true;
    location.replace('/admin/unlock' + (verify ? '?verify=' + encodeURIComponent(verify) : ''));
  }
  if (panel) {
    const deadline = Date.now() + Number(panel.dataset.adminRemaining);
    setTimeout(lockPanel, Math.max(0, deadline - Date.now()));
    addEventListener('pageshow', event => {
      if (event.persisted) location.reload();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && Date.now() >= deadline) lockPanel();
    });
  }
  /** @param {string} text 独立于卡片的操作反馈。 */
  function feedback(text) {
    message.hidden = !text;
    message.textContent = text;
  }
  /** 按用户设备时区显示首次发生时间和累计时长。 */
  function clock() {
    if (card.hidden) return;
    const start = Number(card.dataset.since);
    const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
    card.querySelector('time').textContent = new Date(start).toLocaleString(document.documentElement.lang);
    card.querySelector('[data-duration]').textContent = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map(n => String(n).padStart(2, '0')).join(':');
  }
  /**
   * @param {object} session 仅本标签页持有的随机标识。
   * @param {string} op 操作名。
   * @param {object} [input] 受限的人工输入。
   * @return {Promise<Response>} 同源状态或截图。
   */
  function send(session, op, input) {
    return fetch('/admin/verification/control', {method: 'POST', redirect: 'error', cache: 'no-store',
      keepalive: op === 'stop', body: new URLSearchParams({csrfToken, op, tab: session.tab,
        node: session.node, id: session.id, input: JSON.stringify(input || {})})});
  }
  /** @param {string} [text] 结束时的反馈。 */
  function stop(text = '') {
    const old = active;
    active = undefined;
    clearTimeout(timer);
    view.hidden = true;
    canvas.getContext('2d').clearRect(0, 0, 960, 720);
    if (old) void send(old, 'stop').catch(() => {});
    feedback(text);
    if (location.search.includes('verify=')) history.replaceState(null, '', '/admin');
  }
  /** @return {Promise<void>} 只刷新单个故障，不覆盖尚未保存的设置。 */
  async function refresh() {
    if (checking || document.hidden) return;
    checking = true;
    try {
      const response = await fetch('/admin/verification/status', {cache: 'no-store', redirect: 'error'});
      if (response.status === 403) {
        lockPanel();
        stop();
        clearInterval(poll);
        return;
      }
      if (!response.ok) return;
      const i = await response.json();
      if (active && active.id !== i?.id) stop(root.dataset.ended);
      card.hidden = !i;
      card.dataset.incident = i?.id || '';
      if (!i) return;
      card.dataset.since = String(i.since);
      card.querySelector('[data-rounds]').textContent = i.count;
      link.href = '/admin?verify=' + i.id;
      clock();
    } catch { /* 短暂断网保留最近状态，服务端为每次操作重新鉴权。 */ }
    finally { checking = false; }
  }
  /**
   * @param {object} session 当前验证会话。
   * @return {Promise<void>} 绘制单帧或处理 SDK 确认结果。
   */
  async function frame(session) {
    try {
      const response = await send(session, 'frame');
      if (active !== session) return;
      if (response.status === 410) { stop(root.dataset.ended); await refresh(); return; }
      if (!response.ok) throw new Error();
      if (response.headers.get('content-type') !== 'image/png') {
        const data = await response.json();
        if (active !== session) return;
        if (!data.accepted) throw new Error();
        card.hidden = true;
        stop(root.dataset.ended);
        await refresh();
        return;
      }
      const bitmap = await createImageBitmap(await response.blob());
      if (active === session) {
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        timer = setTimeout(() => frame(session), 420);
      }
      bitmap.close();
    } catch { if (active === session) stop(root.dataset.error); }
  }
  /** @return {Promise<void>} 通知和卡片共用同一入口，启动期间保留当前标签页的会话。 */
  async function start() {
    if (active || card.hidden) return;
    const session = {id: card.dataset.incident, tab: crypto.randomUUID(), node: '', queue: Promise.resolve()};
    active = session;
    feedback(root.dataset.loading);
    try {
      const response = await send(session, 'start');
      if (!response.ok) {
        if (active !== session) return;
        // 明确被拒绝的启动没有取得节点，授权是否到期由只读状态请求复核。
        if (response.status < 500) active = undefined;
        stop(response.status === 410 ? root.dataset.ended : root.dataset.error + ' (HTTP ' + response.status + ')');
        if (response.status === 403 || response.status === 410) await refresh();
        return;
      }
      session.node = (await response.json()).node;
      if (active !== session) { await send(session, 'stop'); return; }
      feedback('');
      view.hidden = false;
      view.querySelector('bdi').textContent = session.node;
      canvas.focus();
      await frame(session);
    } catch { if (active === session) stop(root.dataset.error); }
  }
  /**
   * 串行发送用户操作，移动事件只保留最新待发坐标。
   * @param {object} input 指针或按键。
   */
  function enqueue(input) {
    const session = active;
    if (!session?.node) return;
    if (input.kind === 'move' && session.move) { Object.assign(session.move, input); return; }
    session.move = input.kind === 'move' ? input : undefined;
    session.queue = session.queue.then(async () => {
      if (session.move === input) session.move = undefined;
      if (active === session && !(await send(session, 'input', input)).ok) throw new Error();
    }).catch(() => { if (active === session) stop(root.dataset.error); });
  }
  for (const kind of ['down', 'move', 'up', 'cancel']) {
    canvas.addEventListener('pointer' + kind, event => {
      if (!event.isPrimary) return;
      if (kind === 'down') { canvas.focus(); canvas.setPointerCapture(event.pointerId); }
      else if (!canvas.hasPointerCapture(event.pointerId)) return;
      event.preventDefault();
      const r = canvas.getBoundingClientRect();
      enqueue({kind: kind === 'cancel' ? 'up' : kind, x: Math.max(0, Math.min(959, (event.clientX-r.left)*960/r.width)),
        y: Math.max(0, Math.min(719, (event.clientY-r.top)*720/r.height))});
    });
  }
  canvas.addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey && event.key === 'Tab') return;
    if (event.key.length === 1 || ['Enter','Tab','Backspace','ArrowLeft','ArrowRight','Escape'].includes(event.key)) {
      event.preventDefault();
      enqueue({kind: 'key', key: event.key});
    }
  });
  view.querySelector('[data-quit]').addEventListener('click', () => stop());
  addEventListener('pagehide', () => stop());
  document.addEventListener('visibilitychange', refresh);
  clock();
  setInterval(clock, 1000);
  const poll = setInterval(refresh, 15000);
  if (root.dataset.requested) {
    if (root.dataset.requested === card.dataset.incident) void start();
    else stop(root.dataset.ended);
  }
}

/** 未通过二次认证时不创建状态请求或浏览器。 */
const verification = document.querySelector('[data-verification]');
if (verification instanceof HTMLElement) initVerification(verification);
