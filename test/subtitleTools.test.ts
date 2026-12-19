import { describe, expect, it } from 'vitest';
import { pageText } from '../src/subtitleTools.js';
import type { TextPage } from '../src/subtitleService.js';

const page = (over: Partial<TextPage>): TextPage => ({
  job_id: '0123456789abcdef', total_sentences: 2, offset: 0, count: 2, next_offset: null, text: '1\t0:00:00.0\t0:00:01.0\tあ。\n', ...over,
});

describe('pageText（get_text が返す文）', () => {
  it('1つのSRTのジョブで offset が文の数を超えたときは、今までどおりの1行', () => {
    expect(pageText(page({ offset: 10, count: 0, text: '' })))
      .toBe('文はありません（全2文。offset=10 は文の数を超えています）。next_offset=null\n');
  });

  it('1つのSRTのジョブの見出しは、今までどおり', () => {
    expect(pageText(page({}))).toBe(
      '文 1〜2 / 全2文（番号<TAB>開始<TAB>終了<TAB>本文）。next_offset=null（これで全部です）\n1\t0:00:00.0\t0:00:01.0\tあ。\n',
    );
  });

  it('話者ごとに分けたジョブで文が1つも無いときは、offset のせいにせず、伝えることを添える', () => {
    const text = pageText(page({ total_sentences: 0, count: 0, text: '', split: { notes: ['注意その1。', '注意その2。'] } }));
    expect(text).toBe('文はありません（全0文）。next_offset=null。注意その1。注意その2。\n');
    expect(text).not.toContain('超えています');
  });

  it('話者ごとに分けたジョブで offset が文の数を超えたときも、伝えることを添える', () => {
    const text = pageText(page({ offset: 5, count: 0, text: '', split: { notes: ['注意。'] } }));
    expect(text).toBe('文はありません（全2文。offset=5 は文の数を超えています）。next_offset=null。注意。\n');
  });

  it('話者ごとに分けたジョブの見出しには、列と伝えることを添える', () => {
    const text = pageText(page({ split: { notes: ['注意。'] } }));
    expect(text.split('\n')[0]).toBe('文 1〜2 / 全2文（番号<TAB>話者<TAB>開始<TAB>終了<TAB>本文<TAB>注）。next_offset=null（これで全部です）。注意。');
  });
});
