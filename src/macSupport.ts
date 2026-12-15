import { execFile } from 'node:child_process';
import { release } from 'node:os';
import { SrtError } from './errors.js';

/**
 * このMacで文字起こしができるか。同梱の fluidaudiocli は Apple Silicon（arm64）専用で、macOS 14 以降を求める。
 * 拡張のマニフェストでは CPU と macOS の版を指定できないので、transcribe_start の最初に確かめる
 * （Intel の Mac で 4.3GB のモデルをダウンロードしてから失敗しないように）
 */
export interface MacFacts {
  /** process.platform */
  readonly platform: string;
  /** process.arch（Node の種類。Apple Siliconでも Rosetta の x64 の Node なら x64） */
  readonly arch: string;
  /** Darwin の版の大きい数字（macOS 14 は 23） */
  readonly darwinMajor: number;
  /** ハードウェアが Apple Siliconか（sysctl hw.optional.arm64） */
  readonly armHardware: () => Promise<boolean>;
}

/** macOS 14（Sonoma）の Darwin の版 */
const MIN_DARWIN_MAJOR = 23;
const REQUIREMENT = 'jp-srt は、Apple Silicon（M1 以降）で macOS 14（Sonoma）以降の Mac で動きます';
const SYSCTL = '/usr/sbin/sysctl';

export function systemFacts(): MacFacts {
  return {
    platform: process.platform,
    arch: process.arch,
    darwinMajor: Number.parseInt(release().split('.')[0] ?? '', 10),
    armHardware: () => new Promise((resolve) => {
      // Intel の Mac にはこの項目が無く、sysctl が失敗する
      execFile(SYSCTL, ['-n', 'hw.optional.arm64'], { timeout: 5000 }, (err, stdout) => {
        resolve(err === null && stdout.trim() === '1');
      });
    }),
  };
}

/** 動かない理由（動くなら null） */
export async function macProblem(facts: MacFacts): Promise<string | null> {
  if (facts.platform !== 'darwin') {
    return `このコンピューターでは文字起こしができません（Mac ではありません）。${REQUIREMENT}`;
  }
  const reasons: string[] = [];
  if (facts.arch !== 'arm64' && !(await facts.armHardware())) {
    reasons.push('Intel のプロセッサの Mac です');
  }
  if (!Number.isFinite(facts.darwinMajor) || facts.darwinMajor < MIN_DARWIN_MAJOR) {
    reasons.push('macOS が 14 より前の版です');
  }
  return reasons.length === 0 ? null : `この Mac では文字起こしができません（${reasons.join('。')}）。${REQUIREMENT}`;
}

/**
 * 確かめる関数を作る。ハードウェアは変わらないので、動くと分かったらあとは調べない。
 * 断ったときは覚えない（sysctl が一時的に失敗しただけなら、次の呼び出しで通す）
 */
export function createMacCheck(facts: MacFacts = systemFacts()): () => Promise<void> {
  let supported = false;
  return async () => {
    if (supported) return;
    const message = await macProblem(facts);
    if (message !== null) throw new SrtError('unsupported_mac', message);
    supported = true;
  };
}
