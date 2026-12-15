/**
 * BudouX の日本語モデルで文節に分ける。
 * 試作（Python の budoux 0.10.5）と同じ版・同じモデルを使う（package.json で版を固定）。
 * HTML 用の HTMLProcessingParser ではなく、素の Parser を使う。
 */
import { jaModel, Parser } from 'budoux';

const parser = new Parser(jaModel);

export type PhraseParser = (text: string) => string[];

export const parseJapanese: PhraseParser = (text) => parser.parse(text);
