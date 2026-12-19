/**
 * 話者ごとに分けるか。
 * none＝分けない（今までどおり、1回の文字起こしで1つのSRT）。
 * left_right＝左右に1人ずつ振った2人の声を、左と右で別々に文字起こしし、話者ごとのSRTにする
 */
export const SPLIT_MODES = ['none', 'left_right'] as const;
export type SplitMode = (typeof SPLIT_MODES)[number];

/** 左右のどちらか（L＝左、R＝右） */
export const SIDES = ['L', 'R'] as const;
export type Side = (typeof SIDES)[number];
