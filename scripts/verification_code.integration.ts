/** @file 用隔离浏览器验证固定格式验证码自动提交和密码手动确认，不连接正式服务。 */
import { chromium } from "npm:playwright@1.64.0";
import { assertEquals } from "@std/assert";

Deno.test("验证码按格式提交一次，密码、隐藏表单和未发送的邮箱验证码不提交", async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(
      `<form method="post"><input name="code" type="text" autocomplete="one-time-code" inputmode="numeric" required pattern="[0-9]{6}"><button type="submit">验证</button></form>
    <script>document.querySelector('form').onsubmit = e => { e.preventDefault(); document.title += 'x'; };</script>`,
    );
    await page.addScriptTag({ path: "static/verification-code.js" });
    const field = page.locator("input[name=code], input[name=totpCode]");
    /** @param {number} count 已发生的表单提交数。 @return {Promise<void>} 断言延迟动作已结束。 */
    const check = async (count: number) => {
      await page.waitForTimeout(210);
      assertEquals(await page.title(), "x".repeat(count));
    };
    await field.fill("12345");
    await check(0);
    await field.fill("012345");
    await check(1);
    await field.fill("012346");
    await page.locator("button").click();
    await check(2);
    await field.evaluate((el) => el.setAttribute("pattern", "[0-9]{8}"));
    await field.fill("123456");
    await check(2);
    await field.fill("12345678");
    await check(3);
    await field.evaluate((el) => el.setAttribute("type", "password"));
    await field.fill("11223344");
    await check(3);
    await field.evaluate((el) => {
      el.setAttribute("type", "text");
      el.insertAdjacentHTML(
        "afterend",
        '<input type="hidden" name="verificationId">',
      );
    });
    await field.fill("12345678");
    await check(3);
    await page.locator("[name=verificationId]").evaluate((el) =>
      el.setAttribute("value", "sent")
    );
    await field.fill("11112222");
    await field.evaluate((el) => el.setAttribute("hidden", ""));
    await check(3);
    await field.evaluate((el) => el.removeAttribute("hidden"));
    await field.fill("11112223");
    await check(4);
    // WebView 83 保留 HTML 声明，但不识别 one-time-code 对应的 DOM 属性值。
    await field.evaluate((el) => {
      el.setAttribute("name", "totpCode");
      el.setAttribute("pattern", "[0-9]{6}");
      Object.defineProperty(el, "autocomplete", { value: "" });
    });
    await field.fill("001234");
    await check(5);
    await field.evaluate((el) => el.removeAttribute("autocomplete"));
    await field.fill("123456");
    await check(5);
  } finally {
    await browser.close();
  }
});
