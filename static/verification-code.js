/** @file 仅在明确的一次性码输入完整时走原表单验证流程，密码不参与。 */
// @ts-check
(() => {
  /** 每个表单独立取消待提交动作，兼容页面局部替换。 */
  const timers = new WeakMap();
  /** 普通导航表单在离开前只能提交一次。 */
  let navigating = new WeakSet();

  /**
   * 只接受明确的动态码和一次性恢复码，不从密码长度推断输入进度。
   * @param {HTMLInputElement} input 一次性验证码输入框。
   * @return {boolean} 格式与本表单声明的位数是否匹配。
   */
  function complete(input) {
    if (input.type !== 'text' || input.getAttribute('autocomplete') !== 'one-time-code') return false;
    if (input.matches('[data-mfa-recovery-code-input], [data-reauth-recovery-code-form] input[name="code"]')) {
      return /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$/.test(input.value.replace(/[-\s]/g, '').toUpperCase());
    }
    return ['code', 'totpCode'].includes(input.name) && input.inputMode === 'numeric' &&
        /^\[0-9\]\{[678]\}$/.test(input.pattern) && /^[0-9]+$/.test(input.value) && input.validity.valid;
  }

  /**
   * 合并输入法、粘贴与自动填充事件，手动提交优先，未发送邮件时不尝试验证。
   * @param {Event} event 输入事件。
   */
  function schedule(event) {
    const input = event.target;
    // 部分 Android WebView 会把不认识的自动填充类型映射为空字符串，直接核对页面声明。
    if (!(input instanceof HTMLInputElement) || input.type !== 'text' ||
        input.getAttribute('autocomplete') !== 'one-time-code' || !input.form) return;
    const form = input.form;
    clearTimeout(timers.get(form));
    if ((event instanceof InputEvent && event.isComposing) || !complete(input)) return;
    const value = input.value;
    timers.set(form, setTimeout(() => {
      if (input.form !== form || !input.isConnected || !input.getClientRects().length ||
          input.closest('[hidden], [inert]') || input.disabled || input.readOnly || input.value !== value ||
          !complete(input) || navigating.has(form) || form.dataset.codePending ||
          form.dataset.totpBindingPending || !form.checkValidity()) return;
      if (form.method !== 'post' && !form.dataset.codeReady) return;
      const verification = form.querySelector('input[name="verificationId"]');
      if (verification instanceof HTMLInputElement && !verification.value.trim()) return;
      const button = Array.from(form.elements).find((item) =>
        item instanceof HTMLButtonElement && item.type === 'submit');
      if (button instanceof HTMLButtonElement && button.disabled) return;
      if (typeof form.requestSubmit === 'function') form.requestSubmit(button instanceof HTMLButtonElement ? button : undefined);
      else if (button instanceof HTMLButtonElement) button.click();
      else form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    }, 120));
  }
  document.addEventListener('input', schedule);
  document.addEventListener('compositionend', schedule);
  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.querySelector('input[autocomplete="one-time-code"]')) return;
    clearTimeout(timers.get(form));
    if (event.defaultPrevented || form.method !== 'post') return;
    if (navigating.has(form)) event.preventDefault();
    else {
      navigating.add(form);
      queueMicrotask(() => {
        if (event.defaultPrevented) navigating.delete(form);
      });
    }
  });
  addEventListener('pageshow', () => navigating = new WeakSet());
})();
