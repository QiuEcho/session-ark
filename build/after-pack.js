'use strict';
// 打包后、做安装包前：给 Mac 版整体重新做一次「临时签名」（ad-hoc）。
// 不做的话，Electron 自带的签名和改过的 App 对不上，别的电脑打开会提示「已损坏」。
// 临时签名不需要开发者账号；用户第一次打开时仍需右键「打开」（或在「隐私与安全性」里点「仍要打开」）。
const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function afterPack(ctx) {
  if (ctx.electronPlatformName !== 'darwin') return;
  const app = path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
};
