"""Generate golden fixtures for the TypeScript port of cohere2words.py and jsub.py.

Every expected value comes from calling the prototype's own functions, so the
TypeScript tests check that the port gives exactly what the prototype gives.
Inputs are synthetic (fixed seed), not taken from any recording.

Usage (from cohere-srt/):
  uv run --quiet --with budoux==0.10.5 python -I scripts/golden/make_unit_fixtures.py .. test/fixtures/golden
"""
import argparse
import difflib
import json
import os
import random
import sys
import tempfile

SEED = 20261215

# 手で書いた語句（収録の文字起こしは使わない）
PHRASES = [
    "今日は", "字幕の", "作り方について", "お話しします", "この", "その", "あの", "ある",
    "ところで", "例えば", "シェイクスピアの", "劇の", "魅力という", "題で", "私は",
    "Claude Code", "MCPサーバー", "で", "を", "使って", "読みやすい", "字幕を", "作る",
    "ということを", "考えて", "みたいと", "思います", "2つ", "理由が", "あります",
    "1つは", "時間が", "限られて", "おります", "えー", "あの", "まあ", "なんていうか",
    "非常に", "大事な", "ことで", "ございまして", "同じ", "いわゆる", "約", "各", "第",
    "「名前」", "（注）", "ぁ", "ー", "…", "𠮟られる", "OK", "AI", "3D",
]
ENDS = ["、", "。", "", "", "？", "！", "」", "…"]


def load_prototype(root):
    sys.path.insert(0, os.path.abspath(root))
    import cohere2words  # noqa: E402
    import jsub  # noqa: E402

    return cohere2words, jsub


def write_json(out_dir, name, data):
    path = os.path.join(out_dir, name)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    print(f"wrote {path}", file=sys.stderr)


# ---------------------------------------------------------------- 文章の生成
def sentence(rng, n_min=2, n_max=9):
    words = [rng.choice(PHRASES) for _ in range(rng.randint(n_min, n_max))]
    out = ""
    for w in words:
        if out and out[-1].isascii() and out[-1].isalnum() and w[0].isascii() and w[0].isalnum():
            out += " "
        out += w
        if rng.random() < 0.15:
            out += "、"
    return out + rng.choice(ENDS)


def passage(rng, n_sent):
    return "".join(sentence(rng) for _ in range(n_sent))


def word_lines(rng, text, drop=0.05):
    """本文から単語の行を作る。句読点は出さず、ときどき文字を落とす（Cohereの単語の行に似せる）"""
    t, lines, k = rng.uniform(0.0, 3.0), [], 0
    chars = [c for c in text if not c.isspace() and c not in "、。？！」「…（）"]
    while k < len(chars):
        n = rng.randint(1, 3)
        w = "".join(c for c in chars[k:k + n] if rng.random() >= drop)
        k += n
        dur = rng.uniform(0.05, 0.25) * max(len(w), 1)
        if w:
            lines.append(f"[{t:8.2f} - {t + dur:8.2f}] {w}")
        t += dur + (rng.choice([0, 0, 0, 0.05, 0.3, 0.9, 1.5]) if rng.random() < 0.3 else 0)
    return lines


def raw_text(rng, n_sent):
    text = passage(rng, n_sent)
    return text + "\n" + "\n".join(word_lines(rng, text)) + "\n"


def perturb(rng, s):
    """挿入・削除・置換・空白を混ぜた文字列"""
    out = []
    for c in s:
        r = rng.random()
        if r < 0.06:
            continue
        if r < 0.12:
            out.append(rng.choice("あいう漢字カナ"))
            continue
        out.append(c)
        if r > 0.9:
            out.append(rng.choice("、。」 ）"))
    if rng.random() < 0.3:
        out.insert(0, rng.choice("「（、"))
    return "".join(out)


# ---------------------------------------------------------------- Python の数値の振る舞い
def sum_cases(rng):
    cases = []
    for _ in range(300):
        xs = [rng.choice([0.05, 0.15]) for _ in range(rng.randint(0, 12))]
        if rng.random() < 0.5:
            f = rng.random() * 3
            xs = [x * f for x in xs]
        cases.append(xs)
    for _ in range(100):
        cases.append([rng.uniform(-1e3, 1e3) * 10 ** rng.randint(-8, 8) for _ in range(rng.randint(1, 10))])
    cases += [[1e16, 1.0, -1e16], [-0.0], [0.0, -0.0], [0.1] * 10, [-0.0, -0.0], [1e300, 1e300, -1e300]]
    return [{"xs": xs, "out": sum(xs)} for xs in cases]


def tie_values(rng):
    xs = [k / 16 + n for k in range(16) for n in (0, 1, 7, 59, 3599)]
    xs += [n + 0.5 for n in range(-3, 12)] + [n + 0.25 for n in range(5)] + [n + 0.75 for n in range(5)]
    xs += [0.35, 0.25, 0.75, 2.5, 3.5, 0.0625, 1.005, 59.97, 2.675, 1.0005, 0.0, -0.0, 8.2405]
    xs += [rng.uniform(0, 4000) for _ in range(300)] + [rng.uniform(0, 1) for _ in range(100)]
    return xs


def rounding_cases(rng):
    xs = tie_values(rng)
    return {
        "round3": [{"x": x, "out": round(x, 3)} for x in xs],
        "round0": [{"x": x * m, "out": round(x * m)} for x in xs for m in (1, 1000) if abs(x * m) < 1e9],
        "fixed": [{"x": x, "nd": nd, "out": f"{x:.{nd}f}"} for x in xs for nd in (1, 2)],
        "g": [{"x": x / 2, "out": f"{x / 2:g}"} for x in range(0, 200)],
    }


def fmt_cases(rng, c2w):
    ts = [59.97, 59.95, 59.94, 119.96, 3599.96, 3599.94, 12.25, 0.05, -1.0, 0.0, 3600.0, 7199.99, 60.0]
    ts += [rng.uniform(0, 4000) for _ in range(300)] + [k / 4 for k in range(0, 500, 7)]
    return [{"t": t, "out": c2w.fmt(t)} for t in ts]


def space_cases():
    return [cp for cp in range(0x110000) if chr(cp).isspace()]


# ---------------------------------------------------------------- difflib
def diff_cases(rng):
    alphabets = ["ab", "abc", "abcd", "あいう", "の、。は", "a𠮟b"]
    pairs = []
    for _ in range(500):
        alpha = rng.choice(alphabets)
        a = "".join(rng.choice(alpha) for _ in range(rng.randint(0, 30)))
        b = "".join(rng.choice(alpha) for _ in range(rng.randint(0, 30)))
        pairs.append((a, b))
    for _ in range(200):
        base = passage(rng, rng.randint(1, 4))
        pairs.append((perturb(rng, base), perturb(rng, base)))
    pairs += [("", ""), ("abc", ""), ("", "abc"), ("aaaa", "aa"), ("abcabc", "cbacba")]
    out = []
    for a, b in pairs:
        sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
        out.append({"a": a, "b": b, "opcodes": [list(op) for op in sm.get_opcodes()]})
    return out


# ---------------------------------------------------------------- cohere2words
def normalize_cases(rng, c2w):
    pieces = ["Claude", " ", "  ", "　", "\t", "Code", "日本語", "の", "1", "2", "。", "\n", " a", "b ", "\x85"]
    cases = ["", " ", "Claude Code", " a b ", "日本 語", "1 2 3", "A　B"]
    cases += ["".join(rng.choice(pieces) for _ in range(rng.randint(1, 10))) for _ in range(200)]
    return [{"s": s, "out": c2w.normalize_text(s)} for s in cases]


def parse_raw_cases(rng, c2w):
    raws = [raw_text(rng, rng.randint(1, 6)) for _ in range(30)]
    raws += [
        "",
        "# コメント\n本文です。\n[ 0.00 - 0.50] 本文\n",
        "本文\r\n[ 1.00 - 1.50] Claude Code\r\n[ 2.0 - 1.0] 逆\r\n",
        "[ 0.10 - 0.20] 単語\n[ 0.20 - 0.30] だけ\n",
        "  前後に空白  \n\n  [ 0.5-0.9]x\n[ab - cd] 時刻でない\n二行目\n",
        "Claude\nCode\n[0.0 - 1.0] ClaudeCode\n",
    ]
    out = []
    with tempfile.TemporaryDirectory() as td:
        for k, raw in enumerate(raws):
            path = os.path.join(td, f"r{k}.txt")
            with open(path, "w", encoding="utf-8", newline="") as f:
                f.write(raw)
            text, ref = c2w.parse_raw(path)
            out.append({"raw": raw, "text": text, "ref": [list(r) for r in ref]})
    return out


def timed_ref(rng, text):
    ref, t = [], rng.uniform(0, 2)
    for c in text:
        if c.isspace():
            continue
        d = rng.uniform(0.03, 0.3)
        ref.append([c, t, t + d])
        t += d + (rng.choice([0, 0, 0.02, 0.4, 1.0]) if rng.random() < 0.25 else 0)
    return ref


def align_cases(rng, c2w):
    out = []
    for _ in range(250):
        base = passage(rng, rng.randint(1, 3))
        ref = timed_ref(rng, base)
        text = c2w.normalize_text(perturb(rng, base))
        times = c2w.align_times(text, [tuple(r) for r in ref])
        out.append({"text": text, "ref": ref, "times": [list(x) for x in times],
                    "ratio": c2w.match_ratio(text, [tuple(r) for r in ref])})
    tight = [["あ", 1.0, 1.0], ["い", 1.0, 1.0], ["う", 1.0, 1.2]]
    for text, ref in [("", []), ("あいう", []), ("「あ」、い。う", tight), ("、。", [["x", 0.0, 0.1]]),
                      ("x、。y", [["x", 0.0, 0.1], ["y", 0.1, 0.2]]), ("「x", [["x", 0.02, 0.1]])]:
        times = c2w.align_times(text, [tuple(r) for r in ref])
        out.append({"text": text, "ref": ref, "times": [list(x) for x in times],
                    "ratio": c2w.match_ratio(text, [tuple(r) for r in ref])})
    return out


def replace_cases(rng, c2w):
    """何文字もまとめて置き換わる差分（時間幅の割り振りの計算順を確かめる）"""
    out = []
    for _ in range(200):
        base = "".join(rng.choice("あいうえおかきくけこさしすせそ") for _ in range(rng.randint(6, 30)))
        ref = timed_ref(rng, base)
        p = rng.randint(0, len(base) - 3)
        n = rng.randint(3, 7)
        text = base[:p] + "".join(rng.choice("漢字仮名混") for _ in range(n)) + base[p + rng.randint(1, 4):]
        times = c2w.align_times(text, [tuple(r) for r in ref])
        out.append({"text": text, "ref": ref, "times": [list(x) for x in times],
                    "ratio": c2w.match_ratio(text, [tuple(r) for r in ref])})
    return out


def place_run_cases(rng, c2w):
    """_place_run を直接呼ぶ。前後の間を狭くして、時間を縮める計算（sum の補正）を通す"""
    out = []
    for _ in range(400):
        run = "".join(rng.choice("あいうえ、。」 a") for _ in range(rng.randint(1, 9)))
        prev_end = rng.choice([None, 0.0, rng.uniform(0, 5)])
        gap = rng.choice([0.0, 0.01, 0.1, 0.3, 0.45, rng.uniform(0, 2)])
        next_start = rng.choice([None, (prev_end or 0.0) + gap])
        text = "x" + run + "y"
        times = [None] * len(text)
        if prev_end is not None:
            times[0] = (prev_end - 0.1, prev_end)
        if next_start is not None:
            times[-1] = (next_start, next_start + 0.1)
        c2w._place_run(text, times, 1, 1 + len(run))
        out.append({"run": run, "prevEnd": prev_end, "nextStart": next_start,
                    "spans": [list(x) for x in times[1:1 + len(run)]]})
    return out


def sentence_cases(rng, c2w):
    out = []
    for _ in range(80):
        base = passage(rng, rng.randint(2, 6))
        ref = timed_ref(rng, base)
        text = c2w.normalize_text(base)
        times = c2w.align_times(text, [tuple(r) for r in ref])
        gap = rng.choice([0.8, 0.8, 0.3, 2.0])
        sents = c2w.split_sentences(text, times, gap)
        segs = [c2w.to_segment(ch, i) for i, ch in enumerate(sents, 1)]
        out.append({"text": text, "times": [list(x) for x in times], "gap": gap,
                    "sentences": [[list(c) for c in ch] for ch in sents], "segments": segs,
                    "segChars": [[list(c) for c in c2w.seg_chars(s)] for s in segs]})
    return out


def convert_doc(c2w, raw, td, name):
    path = os.path.join(td, name)
    with open(path, "w", encoding="utf-8") as f:
        f.write(raw)
    out = path + ".json"
    c2w.cmd_convert(argparse.Namespace(input=path, output=out, gap=0.8))
    with open(out, encoding="utf-8") as f:
        return json.load(f)


def corrections_for(rng, doc):
    segs = doc["segments"]
    corr = []
    for _ in range(rng.randint(1, 8)):
        seg = rng.choice(segs)
        t = seg["text"]
        kind = rng.random()
        if kind < 0.4 and len(t) > 2:
            p = rng.randint(0, len(t) - 2)
            before = t[p:p + rng.randint(1, 3)]
            corr.append({"id": seg["id"], "before": before, "after": rng.choice(["二葉亭四迷", "を", "", "Claude Code"]),
                         "note": "誤変換"})
        elif kind < 0.6:
            corr.append({"id": seg["id"], "before": t[:1], "after": t[:1] + "の", "note": "脱字"})
        elif kind < 0.7:
            corr.append({"id": seg["id"], "before": "存在しない語", "after": "x"})
        elif kind < 0.8:
            corr.append({"id": 9999, "before": "a", "after": "b", "note": "番号違い"})
        elif kind < 0.9:
            corr.append({"id": seg["id"], "before": "", "after": "x"})
        else:
            corr.append({"id": seg["id"], "before": t[-1:], "after": t[-1:] + " AI", "note": "空白"})
    review = [{"id": rng.choice(segs)["id"], "text": rng.choice(segs)["text"][:3], "note": "要確認"}]
    review.append({"id": 9999, "text": "なし", "note": "番号違い"})
    return {"corrections": corr, "review": review}


def nonempty_after(c2w, doc, corr):
    """修正で文が空になる組は除く（Pythonでは止まる。TypeScriptでは弾く仕様）"""
    texts = {s["id"]: s["text"] for s in doc["segments"]}
    for c in corr["corrections"]:
        i, b, a = c["id"], c.get("before", ""), c.get("after", "")
        if i in texts and b and texts[i].count(b) == 1:
            texts[i] = texts[i].replace(b, a, 1)

    return all(c2w.normalize_text(t) for t in texts.values())


def apply_cases(rng, c2w):
    out = []
    with tempfile.TemporaryDirectory() as td:
        for k in range(40):
            doc = convert_doc(c2w, raw_text(rng, rng.randint(2, 6)), td, f"a{k}.txt")
            corr = corrections_for(rng, doc)
            if not nonempty_after(c2w, doc, corr):
                continue
            out.append(run_apply(c2w, td, k, doc, corr))
        out.append(fixed_apply_case(c2w, td))
    return out


def run_apply(c2w, td, k, doc, corr):
    src, cj = os.path.join(td, f"d{k}.json"), os.path.join(td, f"c{k}.json")
    dst, rep = os.path.join(td, f"o{k}.json"), os.path.join(td, f"r{k}.md")
    for path, data in ((src, doc), (cj, corr)):
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
    c2w.cmd_apply(argparse.Namespace(input=src, corrections=cj, output=dst, report=rep, name=f"case{k}"))
    with open(dst, encoding="utf-8") as f:
        fixed = json.load(f)
    with open(rep, encoding="utf-8") as f:
        report = f.read()
    return {"name": f"case{k}", "doc": doc, "corrections": corr, "fixed": fixed, "report": report}


def fixed_apply_case(c2w, td):
    raw = "双葉亭使命の小説を読みました。Claude Codeで直します。同じ同じ語です。\n"
    raw += "\n".join(f"[{k * 0.2:.2f} - {k * 0.2 + 0.2:.2f}] {c}" for k, c in
                     enumerate("双葉亭使命の小説を読みましたClaudeCodeで直します同じ同じ語です")) + "\n"
    doc = convert_doc(c2w, raw, td, "fixed.txt")
    corr = {"corrections": [
        {"id": 1, "before": "双葉亭使命", "after": "二葉亭四迷", "note": "人名"},
        {"id": 1, "before": "小説を", "after": "小説をよく", "note": "脱字"},
        {"id": 2, "before": "Code", "after": "Code 2", "note": "空白の隣"},
        {"id": 3, "before": "同じ", "after": "違う", "note": "2か所"},
        {"id": 7, "before": "a", "after": "b", "note": "番号違い"},
        {"id": 2, "before": "ありません", "after": "x", "note": "見つからない"},
    ], "review": [{"id": 3, "text": "語です", "note": "「誤」の可能性"}]}
    return run_apply(c2w, td, "fixed", doc, corr)


# ---------------------------------------------------------------- jsub
def opts(jsub_mod, **kw):
    base = dict(width=20.0, lines=2, max_dur=7.0, min_dur=1.0, min_chars=5.0, hard_gap=1.2, soft_gap=0.4,
                lead=0.0, tail=0.5, max_early=0.3, gap=0.067, fps=None, max_cps=10.0, budoux_model=None)
    base.update(kw)
    return argparse.Namespace(**base)


def opts_json(o):
    return {k: v for k, v in vars(o).items() if k != "budoux_model"}


def chars_from_words_cases(rng, jsub):
    docs = []
    for _ in range(40):
        segs = []
        for _ in range(rng.randint(1, 4)):
            words = []
            t = rng.uniform(0, 10)
            for _ in range(rng.randint(0, 6)):
                w = rng.choice(["あ", "漢字", " Code", "Claude Code", " ", "", "x", " 2", "AI ", "　の"])
                d = rng.uniform(-0.05, 0.4)
                words.append({"w": w, "s": round(t, 3), "e": round(t + d, 3)})
                t += max(d, 0) + rng.uniform(0, 0.3)
            seg = {"s": 0.0, "e": t, "text": "テキスト", "words": words}
            if rng.random() < 0.1:
                del seg["words"]
            segs.append(seg)
        docs.append({"segments": segs})
    return [{"doc": d, "blocks": [[list(c) for c in b] for b in jsub.chars_from_words(d)]} for d in docs]


def split_long_cases(rng, jsub):
    out = []
    for _ in range(150):
        text = rng.choice([passage(rng, 1), "「（あいうえお）」" * 3, "ーーーーっっっ" * 4, "ABC DEF GHI JKL"])
        seg = [[c, k * 0.1, k * 0.1 + 0.1] for k, c in enumerate(text)]
        maxw = rng.choice([3, 5, 8, 13, 16, 20])
        out.append({"seg": seg, "maxw": maxw, "out": [[list(c) for c in p] for p in jsub.split_long(seg, maxw)]})
    return out


def phrase_json(p):
    return {"text": p.text, "s": p.s, "e": p.e, "w": p.w, "brk": p.brk}


def break_lines_cases(rng, jsub):
    out = []
    brks = ["hard", "sent", "seg", "pause", "comma", "none", "glue"]
    for _ in range(200):
        phs = []
        for k in range(rng.randint(1, 9)):
            text = rng.choice(PHRASES)
            phs.append(jsub.Ph([(c, k, k + 1) for c in text], rng.choice(brks)))
        o = opts(jsub, width=rng.choice([8, 13, 16, 20]), lines=rng.choice([1, 2, 3]))
        res = jsub.break_lines(phs, o)
        out.append({"phrases": [phrase_json(p) for p in phs], "opts": opts_json(o),
                    "out": None if res is None else [res[0], res[1]]})
    return out


def retime_cases(rng, jsub):
    out = []
    for _ in range(150):
        cues, t = [], rng.uniform(0, 3)
        for _ in range(rng.randint(1, 8)):
            d = rng.choice([0.2, 0.5, 0.9, 1.5, 3.0, 6.5]) * rng.uniform(0.5, 1.5)
            cues.append((t, t + d, ["行"]))
            t += d + rng.choice([0.0, 0.01, 0.1, 0.5, 2.0])
        o = opts(jsub, lead=rng.choice([0.0, 0.0, 0.2]), tail=rng.choice([0.5, 0.0, 1.0]),
                 fps=rng.choice([None, None, 29.97, 30000 / 1001, 25.0, 24.0]))
        res = jsub.retime(cues, o)
        out.append({"cues": [[s, e, ls] for s, e, ls in cues], "opts": opts_json(o), "out": res})
    return out


def pipeline_cases(rng, c2w, jsub):
    out = []
    with tempfile.TemporaryDirectory() as td:
        for k in range(36):
            doc = convert_doc(c2w, raw_text(rng, rng.randint(3, 14)), td, f"p{k}.txt")
            o = opts(jsub, width=float(rng.choice([13, 16, 20, 24])), lines=rng.choice([1, 2]),
                     fps=rng.choice([None, None, 29.97, 30000 / 1001]))
            out.append(run_pipeline(jsub, doc, o, td, k))
    return out


def run_pipeline(jsub, doc, o, td, k):
    import io

    blocks = jsub.chars_from_words(doc)
    phs = jsub.build_phrases(blocks, jsub.load_parser(None), o)
    cues = jsub.segment(phs, o)
    timed = jsub.retime(cues, o)
    srt_path = os.path.join(td, f"s{k}.srt")
    jsub.write_srt(timed, srt_path)
    with open(srt_path, encoding="utf-8") as f:
        srt = f.read()
    build_log, check_log = io.StringIO(), io.StringIO()
    jsub.report(timed, o, file=build_log)
    jsub.report(jsub.read_srt(srt_path), o, file=check_log)
    return {"doc": doc, "opts": opts_json(o), "phrases": [phrase_json(p) for p in phs],
            "cues": [[s, e, ls] for s, e, ls in cues], "timed": timed, "srt": srt,
            "buildReport": build_log.getvalue(), "checkReport": check_log.getvalue()}


def read_srt_cases(jsub):
    texts = [
        "﻿1\r\n00:00:01,000 --> 00:00:02,500\r\n一行目\r\n二行目\r\n\r\n2\r\n00:00:03.2 --> 00:00:04,05\r\nx\r\n",
        "ゴミ\n\n1\n00:00:00,000 --> 00:00:00,400 X1:0\n  \n短い\n\n\n\n2\n00:00:00,300 --> 00:00:09,000\n"
        "、行頭禁則\n行末禁則「\nあいうえおかきくけこさしすせそたちつてとな\n三行目\n",
        "",
    ]
    out = []
    with tempfile.TemporaryDirectory() as td:
        for k, text in enumerate(texts):
            path = os.path.join(td, f"t{k}.srt")
            with open(path, "w", encoding="utf-8", newline="") as f:
                f.write(text)
            cues = jsub.read_srt(path)
            import io

            buf = io.StringIO()
            jsub.report(cues, opts(jsub), file=buf)
            out.append({"text": text, "cues": cues, "report": buf.getvalue()})
    return out


def main():
    root, out_dir = sys.argv[1], sys.argv[2]
    c2w, jsub = load_prototype(root)
    rng = random.Random(SEED)
    os.makedirs(out_dir, exist_ok=True)
    write_json(out_dir, "py.json", {"sum": sum_cases(rng), **rounding_cases(rng), "fmt": fmt_cases(rng, c2w),
                                    "spaces": space_cases()})
    write_json(out_dir, "difflib.json", diff_cases(rng))
    write_json(out_dir, "align.json", {"normalize": normalize_cases(rng, c2w), "parseRaw": parse_raw_cases(rng, c2w),
                                       "align": align_cases(rng, c2w) + replace_cases(random.Random(SEED + 2), c2w),
                                       "sentences": sentence_cases(rng, c2w),
                                       "placeRun": place_run_cases(random.Random(SEED + 1), c2w)})
    write_json(out_dir, "apply.json", apply_cases(rng, c2w))
    write_json(out_dir, "jsub.json", {"charsFromWords": chars_from_words_cases(rng, jsub),
                                      "splitLong": split_long_cases(rng, jsub),
                                      "breakLines": break_lines_cases(rng, jsub),
                                      "retime": retime_cases(rng, jsub), "readSrt": read_srt_cases(jsub)})
    write_json(out_dir, "pipeline.json", pipeline_cases(rng, c2w, jsub))


if __name__ == "__main__":
    main()
