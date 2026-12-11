# 开发时先在本文件夹里执行：source env.sh
# npm、Electron 打包工具的下载缓存都放在本文件夹的 .cache/ 里，不写到电脑全局。
if [ ! -f "$PWD/package.json" ] || ! grep -q '"session-ark"' "$PWD/package.json"; then
  echo "请先进入会话方舟的源码文件夹（有 package.json 的那个），再 source env.sh"
  return 1 2>/dev/null || exit 1
fi
export npm_config_cache="$PWD/.cache/npm"
export ELECTRON_CACHE="$PWD/.cache/electron"
export ELECTRON_BUILDER_CACHE="$PWD/.cache/electron-builder"
# 连不上 GitHub（下载 Electron 报 503）时，打包前再执行下面这行，改从国内镜像下载：
# export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
