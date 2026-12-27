/** @file 隔离浏览器中的固定官方验证页面。 */
/**
 * @param {string} appId 上游挑战的公开应用号。
 * @return {string} 先交付可显示的页面，再异步加载官方组件供用户手动作答。
 */
export function officialPage(appId: string): string {
  if (!/^\d{4,20}$/.test(appId)) throw new Error("Invalid application");
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>小黑盒官方安全验证</title>
<style>body{font:18px sans-serif;background:#f5f5f5;text-align:center;padding:30px}button{padding:14px 24px;font-size:18px}</style>
<p>此页面在服务器的隔离浏览器中运行。</p><p>请亲自完成下方官方人机验证。</p><button id="show" disabled>正在加载验证组件…</button>
<script>
/** 只在官方组件就绪后允许打开验证。 */
const button = document.getElementById('show');
let widget;
/** 加载固定的官方脚本，允许在同一隔离会话内手动重试。 */
function loadWidget() {
  button.disabled = true;
  button.textContent = '正在加载验证组件…';
  const script = document.createElement('script');
  const timer = setTimeout(failed, 20000);
  /** 清除本次监听器，忽略超时后才到达的加载事件。 */
  function clear() {
    clearTimeout(timer);
    script.onload = script.onerror = null;
    script.remove();
  }
  /** 加载失败时保留原挑战，等待用户重试。 */
  function failed() {
    clear();
    button.textContent = '验证组件加载失败，点击重试';
    button.disabled = false;
    button.onclick = loadWidget;
  }
  script.onload = () => {
    if (typeof TencentCaptcha !== 'function') return failed();
    clear();
    button.textContent = '打开验证';
    button.onclick = showWidget;
    button.disabled = false;
  };
  script.onerror = failed;
  script.src = 'https://turing.captcha.qcloud.com/TCaptcha.js';
  document.head.appendChild(script);
}
/** 用户主动打开官方验证后，仅向同机服务传递成功回调。 */
function showWidget() {
  widget = new TencentCaptcha(${
    JSON.stringify(appId)
  },result=>{
if(result.ret===0&&!String(result.ticket).startsWith('trerror_')){window.captchaCallback(result).then(()=>{document.getElementById('show').textContent='回执已收到，等待服务器验证';}).catch(()=>{document.getElementById('show').textContent='回执保存失败，请检查服务';});}
},{userLanguage:'zh-cn'});
  widget.show();
}
loadWidget();
</script>`;
}
