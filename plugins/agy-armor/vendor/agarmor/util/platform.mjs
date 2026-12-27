// 平台抽象（裁剪版：仅保留 CLI 副本补丁与 divert 代理所需能力）
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'

export const IS_MAC = process.platform === 'darwin'
export const IS_WIN = process.platform === 'win32'
export const IS_LINUX = process.platform === 'linux'
export const IS_POSIX = !IS_WIN
export const HOME = homedir()

/** 单个 Mach-O 文件 ad-hoc 签名（macOS arm64 上改过字节的二进制必须重签，否则内核 AMFI 会直接 SIGKILL）。 */
export function adhocSignFile(file) {
  if (!IS_MAC || !file) return { ok: false, skipped: true }
  try {
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', file], { stdio: 'ignore', timeout: 120000 })
    return { ok: true }
  } catch (e) {
    return { ok: false, err: e.message }
  }
}
