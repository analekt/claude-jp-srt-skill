import { access, constants, stat } from 'node:fs/promises';

/** path が実行できるファイルか。名前だけ（/ を含まない）のときは、置き場所が分からなかったので false */
export async function isExecutableFile(path: string): Promise<boolean> {
  if (!path.includes('/')) return false;
  try {
    const info = await stat(path);
    await access(path, constants.X_OK);
    return info.isFile();
  } catch {
    return false;
  }
}
