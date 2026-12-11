/** @file 隔离浏览器中的固定官方验证页面。 */
/**
 * @param {string} appId 上游挑战的公开应用号。
 * @return {string} 仅提供用户手动作答的页面。
 */
export function officialPage(appId: string): string {
  if (!/^\d{4,20}$/.test(appId)) throw new Error("Invalid application");
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>小黑盒官方安全验证</title>
<style>body{font:18px sans-serif;background:#f5f5f5;text-align:center;padding:30px}button{padding:14px 24px;font-size:18px}</style>
<p>此页面在服务器的隔离浏览器中运行。</p><p>请亲自完成下方官方人机验证。</p><button id="show">打开验证</button>
<script src="https://turing.captcha.qcloud.com/TCaptcha.js"></script><script>
let widget;
document.getElementById('show').onclick=()=>{widget=new TencentCaptcha(${
    JSON.stringify(appId)
  },result=>{
if(result.ret===0&&!String(result.ticket).startsWith('trerror_')){window.captchaCallback(result).then(()=>{document.getElementById('show').textContent='回执已收到，等待服务器验证';}).catch(()=>{document.getElementById('show').textContent='回执保存失败，请检查服务';});}
},{userLanguage:'zh-cn'});widget.show();};
</script>`;
}
