// electron-builder 的 afterPack：把 .stage/ 里的运行时原样复制进应用的 Resources。
// extraResources 会丢掉其中的 node_modules（即使写了 filter），所以不用它。
const { cpSync, existsSync, readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')

const ARCH_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }

exports.default = async function afterPack(context) {
  const stage = resolve(__dirname, '..', '.stage')
  for (const dir of ['catbus', 'node']) {
    if (!existsSync(join(stage, dir))) throw new Error(`缺少 .stage/${dir}：先执行 npm run stage`)
  }

  // Verify target.json matches the current electron-builder target
  const targetPath = join(stage, 'target.json')
  if (!existsSync(targetPath)) throw new Error('缺少 .stage/target.json：先执行 npm run stage')
  const target = JSON.parse(readFileSync(targetPath, 'utf8'))
  if (target.platform !== context.electronPlatformName) {
    throw new Error(
      `.stage 的目标系统 "${target.platform}" 与当前打包系统 "${context.electronPlatformName}" 不匹配：`
      + `重新执行 npm run stage -- --platform ${context.electronPlatformName}`,
    )
  }
  const packArch = ARCH_NAMES[context.arch] ?? String(context.arch)
  if (target.arch !== packArch) {
    throw new Error(
      `.stage 的目标架构 "${target.arch}" 与当前打包架构 "${packArch}" 不匹配：`
      + `重新执行 npm run stage -- --arch ${packArch}`,
    )
  }

  const res = context.electronPlatformName === 'darwin'
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : join(context.appOutDir, 'resources')
  for (const dir of ['catbus', 'node']) {
    cpSync(join(stage, dir), join(res, dir), { recursive: true, verbatimSymlinks: true })
  }
}
