/** @file 测试进程统一关闭音频输出，保留页面内真实播放、解码和时间推进。 */
const assert = require('node:assert/strict');
/** 只在隔离的 Electron 测试进程内初始化。 */
const electron = require('electron');

electron.app.commandLine.appendSwitch('mute-audio');
electron.app.on('web-contents-created', muteTestContents);

/**
 * 在加载页面前将所有测试窗口静音，包括重新创建的窗口。
 *
 * @param {Electron.Event} _event 页面创建事件。
 * @param {Electron.WebContents} contents 新建的测试页面。
 */
function muteTestContents(_event, contents) {
  contents.setAudioMuted(true);
  assert.ok(contents.isAudioMuted(), '测试页面必须静音');
}

module.exports = electron;
