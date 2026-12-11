/** @file 管理面板中唯一的详情故障提示及全站验证阈值。 */
import { type DetailAlert, visibleIncident } from "../services/detail_alert.ts";
import type { Messages } from "../locales/types.ts";
import { escapeHtml as e } from "./html.ts";
import {
  materialSymbolIcon as icon,
  type MaterialSymbolName,
} from "./icons.ts";

/**
 * @param {Messages} m 当前界面文案。
 * @param {DetailAlert} state 全站状态。
 * @param {string} csrf 已转义的防伪字段。
 * @param {string} requested 从通知打开的事件。
 * @return {string} 提醒独立于帖子与历史，隐藏时仍可修改阈值。
 */
export function renderVerification(
  m: Messages,
  state: DetailAlert,
  csrf: string,
  requested: string,
): string {
  const i = visibleIncident(state), r = state.rules;
  /**
   * @param {string} name 开关名。
   * @param {string} label 本地化名称。
   * @param {number} value 启用时的阈值。
   * @param {string} field 数值字段名。
   * @param {number} max 输入上限。
   * @param {MaterialSymbolName} symbol 设置项图标。
   * @return {string} 同行开关与阈值。
   */
  function threshold(
    name: string,
    label: string,
    value: number,
    field: string,
    max: number,
    symbol: MaterialSymbolName,
  ) {
    return `<div class="settings-compact-row">
  <dt id="verification-${name}-label" class="settings-label-with-icon">${
      icon(symbol, "settings-label-icon")
    }<span>${e(label)}</span></dt>
  <dd class="settings-row-switch-cell verification-threshold-controls">
    <input type="number" name="${field}" aria-labelledby="verification-${name}-label" min="1" max="${max}" required value="${
      value || (name === "time" ? 15 : 3)
    }" ${value ? "" : "disabled"}>
    <label class="switch-control"><input name="${name}" type="checkbox" aria-labelledby="verification-${name}-label" ${
      value ? "checked" : ""
    }></label>
  </dd></div>`;
  }
  return `<section class="settings-group verification" data-verification data-requested="${
    e(requested)
  }" data-ended="${e(m.verificationEnded)}" data-error="${
    e(m.verificationError)
  }" data-loading="${e(m.verificationLoading)}">
 <p role="status" data-verification-status hidden></p>
 <a href="/admin" data-reunlock hidden>${e(m.adminConfirmIdentity)}</a>
 <article class="admin-card verification-alert" data-incident="${
    i?.id ?? ""
  }" data-since="${i?.since ?? 0}" ${i ? "" : "hidden"}>
 <a href="/admin?verify=${i?.id ?? ""}" data-verify-link><h2>${
    icon("info", "settings-label-icon")
  }${e(m.notificationSourceFailureTitle)}</h2>
 <span>${e(m.verificationBody)}</span></a>
 <details><summary>${e(m.matchDetails)}</summary><dl>
 <div><dt>${e(m.scheduleStart)}</dt><dd><time></time></dd></div>
 <div><dt>${
    e(m.verificationDuration)
  }</dt><dd dir="ltr" data-duration></dd></div>
 <div><dt>${e(m.verificationRounds)}</dt><dd data-rounds>${
    i?.count ?? 0
  }</dd></div>
 </dl></details>
 </article>
 <div class="admin-card verification-view" hidden><div><bdi></bdi><button type="button" class="icon-button text-icon-button" data-quit aria-label="${
    e(m.accountCancel)
  }">×</button></div><canvas width="960" height="720" tabindex="0" aria-label="${
    e(m.verificationStart)
  }"></canvas></div>
 <h2 id="verification-rules-heading">${e(m.verificationTitle)}</h2>
 <form class="verification-rules" method="post" action="/admin/verification/settings" aria-labelledby="verification-rules-heading"
  data-autosave-saving="${e(m.autoSaveSaving)}" data-autosave-saved="${
    e(m.autoSaveSaved)
  }"
  data-autosave-error="${e(m.autoSaveError)}" data-autosave-invalid="${
    e(m.adminInputInvalid)
  }">${csrf}
 <dl class="settings-list">
 ${
    threshold(
      "time",
      m.verificationMinutes,
      r.minutes,
      "minutes",
      10080,
      "timer",
    )
  }
 ${
    threshold(
      "count",
      m.verificationRounds,
      r.rounds,
      "rounds",
      10000,
      "numbers",
    )
  }
 <div data-mode ${
    r.minutes && r.rounds ? "" : "hidden"
  }><dt hidden></dt><dd class="settings-radio-options" role="group" aria-labelledby="verification-time-label verification-count-label">
  <label><input type="radio" name="mode" value="any" ${
    r.all ? "" : "checked"
  }>${
    e(m.verificationAny)
  }</label><label><input type="radio" name="mode" value="all" ${
    r.all ? "checked" : ""
  }>${e(m.verificationAll)}</label></dd></div>
 <div class="settings-compact-row">
  <dt id="verification-notify-label" class="settings-label-with-icon">${
    icon("notifications", "settings-label-icon")
  }<span>${e(m.applicationNotifications)}</span></dt>
  <dd class="settings-row-switch-cell"><label class="switch-control"><input type="checkbox" name="notify" aria-labelledby="verification-notify-label" ${
    r.notify ? "checked" : ""
  }></label></dd></div>
 </dl>
 <div class="form-actions"><span class="autosave-status" data-autosave-status role="status"></span></div>
 </form></section>`;
}
