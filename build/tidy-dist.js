// 打包完收拾 dist/：只留当前版本的安装包（.dmg / .exe），其余（旧版本、blockmap、
// 解包出来的 mac/ 文件夹、调试文件）挪到废纸篓。只动 dist/ 里面的东西。
// 用法：node build/tidy-dist.js（npm run dist:mac / dist:win 打包完会自动跑）
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');
const { version, build } = require(path.join(root, 'package.json'));
const keep = name => name.startsWith(`${build.productName}-${version}`) && /\.(dmg|exe)$/i.test(name);

if (!fs.existsSync(dist)) process.exit(0);
const junk = fs.readdirSync(dist).filter(n => !keep(n)).map(n => path.join(dist, n));
if (!junk.length) { console.log('dist/ 已经只有当前版本'); process.exit(0); }

for (const p of junk) {
  if (path.dirname(p) !== dist) throw new Error('不在 dist/ 里：' + p);
  if (process.platform === 'darwin') execFileSync('/usr/bin/trash', [p]);
  else fs.rmSync(p, { recursive: true, force: true });
}
console.log(`dist/ 收拾好了：挪走 ${junk.length} 项，留下 ${fs.readdirSync(dist).join('、')}`);
