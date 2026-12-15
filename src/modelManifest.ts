/**
 * 配布する拡張が初回にダウンロードする、文字起こしのモデル（Cohere Transcribe 2.0、Core ML、f16）。
 * Hugging Face のリビジョンを固定し、要る17ファイルの大きさとハッシュをここに書いておく（実行時に API は呼ばない）。
 * LFS のファイルは sha256、それ以外は git の blob の sha1（"blob <大きさ>\0" と中身の sha1）。
 * 値は scripts/verify-model-manifest.mjs で、手元のモデルと照らして確かめる。
 */
export const MODEL_REPO = 'FluidInference/cohere-transcribe-2.0-coreml';
export const MODEL_REVISION = '3f6bb6d6f043ce1b3f642a1e879f3aea01ece01c';
export const MODEL_SUBDIR = 'f16';
export const DEFAULT_MODEL_BASE_URL = 'https://huggingface.co';

export type HashKind = 'sha256' | 'gitsha1';

export interface ModelFile {
  /** f16 のフォルダからの相対パス */
  readonly path: string;
  readonly size: number;
  readonly kind: HashKind;
  readonly hash: string;
}

const file = (path: string, size: number, kind: HashKind, hash: string): ModelFile => Object.freeze({ path, size, kind, hash });

export const MODEL_MANIFEST: readonly ModelFile[] = Object.freeze([
  file('alignment_tokenizer.json', 1639617, 'gitsha1', '6945f556ff731cf5188098aaefa083aac70f6ad3'),
  file('cohere_alignment_head.mlmodelc/analytics/coremldata.bin', 243, 'sha256', '3dca19976f6a69fa514335ab7f7d331e4764de30a667963d1951167eca972fab'),
  file('cohere_alignment_head.mlmodelc/coremldata.bin', 738, 'sha256', '318109c67e3d342972041797efc749e355e759c0638537a92fdd82f5d8572e9d'),
  file('cohere_alignment_head.mlmodelc/metadata.json', 3489, 'gitsha1', '615b6d43407908bd4460bf54e8a8291c50a2105b'),
  file('cohere_alignment_head.mlmodelc/model.mil', 55317, 'gitsha1', 'c6a24888d628e84a34226cf82bb21063b835bcdb'),
  file('cohere_alignment_head.mlmodelc/weights/weight.bin', 84969024, 'sha256', 'c2b334e9ea35e62542153ff8e3408cf215150f1257641a3cc64979ec2b91617f'),
  file('cohere_decoder_cache_external_v4.mlmodelc/analytics/coremldata.bin', 243, 'sha256', '7814dded2fa1a5524e30dd2e87934ec579a8c0b5fb3341d291a5f90503e48330'),
  file('cohere_decoder_cache_external_v4.mlmodelc/coremldata.bin', 1623, 'sha256', '2461fb31228666b2549d11e941bee7ce44c573ea67d35d9edf1d27d129b615ba'),
  file('cohere_decoder_cache_external_v4.mlmodelc/metadata.json', 13796, 'gitsha1', '5a2d84697be2445cf5c43e99600d140f0a861d21'),
  file('cohere_decoder_cache_external_v4.mlmodelc/model.mil', 375594, 'gitsha1', '92a6c378ae6b9381740bcede624dcbd13de4d05e'),
  file('cohere_decoder_cache_external_v4.mlmodelc/weights/weight.bin', 302232128, 'sha256', 'd71006f19f7e9cd97f866df295583a691e7613a2de032f30d108628291e433b0'),
  file('cohere_encoder_v3.mlmodelc/analytics/coremldata.bin', 243, 'sha256', '699b1f2afbe09908a18ef8687ef5a1eeb1cee9904fe6cb2a8a703e8e82168c0c'),
  file('cohere_encoder_v3.mlmodelc/coremldata.bin', 758, 'sha256', 'cf06615b0fd4142d70ad106540b98c46118774275a802baa4276d3ee1e16df14'),
  file('cohere_encoder_v3.mlmodelc/metadata.json', 3548, 'gitsha1', '8ba2ed4d671d399bbfa2bdd1bd622d225b0f02cf'),
  file('cohere_encoder_v3.mlmodelc/model.mil', 2272105, 'gitsha1', '0b6d0299e0a4788dad67a1d81ea2891306fce6df'),
  file('cohere_encoder_v3.mlmodelc/weights/weight.bin', 3949896320, 'sha256', '60d281eac35b82692881902d0bdb6cb2eeadd0ccd9d56268f69a350f764fac25'),
  file('vocab.json', 322131, 'gitsha1', 'fc627b9ed1759b38fa65b18ac01be88ef9c35bcc'),
]);

export const MODEL_TOTAL_BYTES = MODEL_MANIFEST.reduce((sum, f) => sum + f.size, 0);

/** ファイルの URL。パスは区切りごとに encode する */
export function modelFileUrl(baseUrl: string, path: string): string {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  return `${baseUrl.replace(/\/+$/, '')}/${MODEL_REPO}/resolve/${MODEL_REVISION}/${MODEL_SUBDIR}/${encoded}`;
}
