// 准备桌面版要附带的运行时，放进 desktop/.stage/：
//   .stage/catbus/  用 npm pack 出的 catbus-cli 包按目标系统装好生产依赖（和 npm i -g 的用户拿到的一样）
//   .stage/node/    nodejs.org 的官方 Node（校验 SHASUMS256），只留可执行文件和许可证
//
// 用法：node scripts/stage.mjs [--platform darwin|win32|linux] [--arch arm64|x64]
// 默认是本机的系统和架构。仓库根目录要先 npm run build && npm run build:web。

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { glob } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

/** 附带的 Node：要满足 catbus-cli 的 engines（^22.22.2 || ^24.15.0 || >=26） */
const NODE_VERSION = '24.15.0'

const { values } = parseArgs({
  options: { platform: { type: 'string', default: process.platform }, arch: { type: 'string', default: process.arch } },
})
const platform = values.platform
const arch = values.arch
if (!['darwin', 'win32', 'linux'].includes(platform)) throw new Error(`不支持的系统：${platform}`)
if (!['arm64', 'x64'].includes(arch)) throw new Error(`不支持的架构：${arch}`)

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = resolve(desktop, '..')
const stage = join(desktop, '.stage')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const shell = process.platform === 'win32'

if (!existsSync(join(root, 'dist', 'cli', 'main.js')) || !existsSync(join(root, 'dist', 'webui', 'app', 'index.html'))) {
  throw new Error('先在仓库根目录执行 npm run build && npm run build:web')
}

rmSync(stage, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })

// 1. catbus-cli + assets 包：npm pack 后按目标系统安装
console.error(`[stage] 打包 catbus-cli`)
const packDir = join(stage, 'pack')
mkdirSync(packDir)
const packOut = execFileSync(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', packDir], {
  cwd: root, encoding: 'utf8', shell,
})
const tarball = join(packDir, JSON.parse(packOut)[0].filename)

console.error(`[stage] 打包 @cv-cat/catbus-assets-jd`)
const packJdOut = execFileSync(npm, ['pack', '--ignore-scripts', '--json', '-w', 'packages/assets-jd', '--pack-destination', packDir], {
  cwd: root, encoding: 'utf8', shell,
})
const tarballJd = join(packDir, JSON.parse(packJdOut)[0].filename)

console.error(`[stage] 打包 @cv-cat/catbus-assets-ocr`)
const packOcrOut = execFileSync(npm, ['pack', '--ignore-scripts', '--json', '-w', 'packages/assets-ocr', '--pack-destination', packDir], {
  cwd: root, encoding: 'utf8', shell,
})
const tarballOcr = join(packDir, JSON.parse(packOcrOut)[0].filename)

console.error(`[stage] 安装 catbus-cli（${platform}-${arch}）`)
const catbusDir = join(stage, 'catbus')
mkdirSync(catbusDir)
writeFileSync(join(catbusDir, 'package.json'), JSON.stringify({
  name: 'catbus-desktop-runtime', private: true, dependencies: {
    'catbus-cli': `file:${tarball}`,
    '@cv-cat/catbus-assets-jd': `file:${tarballJd}`,
    '@cv-cat/catbus-assets-ocr': `file:${tarballOcr}`,
  },
}, null, 2))

// Copy root lockfile so npm can resolve deterministically
cpSync(join(root, 'package-lock.json'), join(catbusDir, 'package-lock.json'))

execFileSync(npm, [
  'install', '--omit=dev', '--no-audit', '--no-fund', '--install-links',
  `--os=${platform}`, `--cpu=${arch}`,
], { cwd: catbusDir, stdio: 'inherit', shell })
rmSync(packDir, { recursive: true, force: true })

// Prune unnecessary files from node_modules
const nm = join(catbusDir, 'node_modules')
console.error(`[stage] 裁剪 node_modules`)

// Remove .bin and @types
rmSync(join(nm, '.bin'), { recursive: true, force: true })
rmSync(join(nm, '@types'), { recursive: true, force: true })

// Remove *.d.ts, *.d.mts, *.d.cts, *.map files recursively
for await (const f of glob('**/*.{d.ts,d.mts,d.cts,map}', { cwd: nm })) {
  rmSync(join(nm, f), { force: true })
}

// Remove browser-only onnxruntime-web dist files
const ortDist = join(nm, 'onnxruntime-web', 'dist')
if (existsSync(ortDist)) {
  for await (const f of glob('ort-wasm-*.{jsep,asyncify,jspi}.wasm', { cwd: ortDist })) {
    rmSync(join(ortDist, f), { force: true })
  }
  for await (const f of glob('ort.{all,webgl,webgpu}.*', { cwd: ortDist })) {
    rmSync(join(ortDist, f), { force: true })
  }
}

// 2. 官方 Node：缓存或下载，校验后只取可执行文件
const ext = platform === 'win32' ? 'zip' : 'tar.gz'
const os = platform === 'win32' ? 'win' : platform
const name = `node-v${NODE_VERSION}-${os}-${arch}`
const mirror = process.env.NODEJS_ORG_MIRROR || 'https://nodejs.org/dist'
const base = `${mirror}/v${NODE_VERSION}`
const cacheDir = join(desktop, '.cache', 'node', NODE_VERSION)
mkdirSync(cacheDir, { recursive: true })
const cachedArchive = join(cacheDir, `${name}.${ext}`)
const cachedSums = join(cacheDir, 'SHASUMS256.txt')

// Fetch or read cached SHASUMS256.txt
let sums
if (existsSync(cachedSums)) {
  sums = readFileSync(cachedSums, 'utf8')
} else {
  console.error(`[stage] 下载 SHASUMS256.txt`)
  const sumsRes = await fetch(`${base}/SHASUMS256.txt`)
  if (!sumsRes.ok) throw new Error(`SHASUMS256.txt 下载失败：HTTP ${sumsRes.status}`)
  sums = await sumsRes.text()
  writeFileSync(cachedSums, sums)
}
const want = sums.split('\n').find((l) => l.endsWith(`  ${name}.${ext}`))?.split(/\s+/)[0]
if (!want) throw new Error(`SHASUMS256.txt 里没有 ${name}.${ext}`)

// Use cached archive if sha256 matches, otherwise download
let archivePath = cachedArchive
if (existsSync(cachedArchive)) {
  const got = createHash('sha256').update(readFileSync(cachedArchive)).digest('hex')
  if (got === want) {
    console.error(`[stage] 使用缓存 ${name}.${ext}`)
  } else {
    console.error(`[stage] 缓存校验失败，重新下载 ${name}.${ext}`)
    rmSync(cachedArchive, { force: true })
    archivePath = null
  }
} else {
  archivePath = null
}

if (!archivePath) {
  console.error(`[stage] 下载 ${name}.${ext}`)
  const res = await fetch(`${base}/${name}.${ext}`)
  if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  const got = createHash('sha256').update(buf).digest('hex')
  if (got !== want) throw new Error(`sha256 不符：${got} ≠ ${want}`)
  writeFileSync(cachedArchive, buf)
  archivePath = cachedArchive
}

const dl = mkdtempSync(join(tmpdir(), 'catbus-node-'))
try {
  const out = join(dl, 'x')
  mkdirSync(out)
  // bsdtar（macOS、Windows 10+ 自带）能解 zip 和 tar.gz
  execFileSync('tar', ['-xf', archivePath, '-C', out])

  const nodeDir = join(stage, 'node')
  const src = join(out, name)
  if (platform === 'win32') {
    mkdirSync(nodeDir)
    cpSync(join(src, 'node.exe'), join(nodeDir, 'node.exe'))
  } else {
    mkdirSync(join(nodeDir, 'bin'), { recursive: true })
    cpSync(join(src, 'bin', 'node'), join(nodeDir, 'bin', 'node'))
  }
  cpSync(join(src, 'LICENSE'), join(nodeDir, 'LICENSE'))
} finally {
  rmSync(dl, { recursive: true, force: true })
}

const pkg = JSON.parse(readFileSync(join(catbusDir, 'node_modules', 'catbus-cli', 'package.json'), 'utf8'))

// Write target metadata
writeFileSync(join(stage, 'target.json'), JSON.stringify({ platform, arch, node: NODE_VERSION, version: pkg.version }, null, 2))

console.error(`[stage] 完成：catbus-cli ${pkg.version} + Node v${NODE_VERSION}（${platform}-${arch}）`)
console.error(`[stage] node_modules：${readdirSync(join(catbusDir, 'node_modules')).length} 项`)
