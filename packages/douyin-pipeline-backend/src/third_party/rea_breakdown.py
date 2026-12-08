"""DSH adapter for the bundled rea-video shot and packaging analyzers."""
import csv
import io
import json
import math
import re
from pathlib import Path
import shutil
import subprocess
import sys

# Allow isolated Python startup without loading user scripts from the working directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import cv2
import numpy as np
from rea_video import audio, media, packaging, shots


def local_ocr():
    binary = shutil.which("tesseract")
    if not binary:
        return None
    result = subprocess.run([binary, "--list-langs"], capture_output=True, text=True, timeout=15)
    languages = set(result.stdout.splitlines())
    chosen = [lang for lang in ("chi_sim", "chi_tra", "eng") if lang in languages]
    if not chosen:
        return None

    def read(frame):
        ok, encoded = cv2.imencode(".png", frame)
        if not ok:
            raise ValueError("无法读取 OCR 抽帧")
        proc = subprocess.run(
            [binary, "stdin", "stdout", "-l", "+".join(chosen), "--psm", "11", "tsv"],
            input=encoded.tobytes(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=True)
        groups = {}
        for row in csv.DictReader(io.StringIO(proc.stdout.decode("utf8")), delimiter="\t", quoting=csv.QUOTE_NONE):
            if row["level"] != "5" or not row.get("text", "").strip() or float(row["conf"]) < 35:
                continue
            key = tuple(row[k] for k in ("block_num", "par_num", "line_num"))
            groups.setdefault(key, []).append(row)
        results = []
        for words in groups.values():
            left = min(int(w["left"]) for w in words)
            top = min(int(w["top"]) for w in words)
            right = max(int(w["left"]) + int(w["width"]) for w in words)
            bottom = max(int(w["top"]) + int(w["height"]) for w in words)
            text = ""
            for word in words:
                token = word["text"].strip()
                space = bool(text and text[-1].isascii() and token[0].isascii())
                text += (" " if space else "") + token
            results.append(([[left, top], [right, top], [right, bottom], [left, bottom]], text,
                            sum(float(w["conf"]) for w in words) / (100 * len(words))))
        return results, None

    return read


TRANSITIONS = {
    "start": "片头", "cut": "硬切", "jump": "跳切", "fade": "淡入淡出", "flash": "闪白",
    "dissolve": "叠化", "wipe": "擦除", "slide": "滑动", "whip": "甩镜", "zoom": "推拉",
    "spin": "旋转", "blur": "模糊", "glitch": "故障效果", "shake": "抖动",
}
COLORS = {"black": "黑", "white": "白", "grey": "灰", "red": "红", "brown": "棕", "orange": "橙",
          "yellow": "黄", "green": "绿", "cyan": "青", "blue": "蓝", "purple": "紫", "pink": "粉"}


def audio_level(samples, start, end):
    if samples is None:
        return "没有可测量的音轨。"
    section = samples[int(start * audio.SR):int(end * audio.SR)]
    if not len(section):
        return "本镜头没有音频采样。"
    rms = float(np.sqrt(np.mean(section.astype(np.float64) ** 2)))
    if rms < 0.00001:
        return "本段音轨接近静音。"
    return f"平均有效电平 {20 * math.log10(rms):.1f} dBFS。"


def sound_evidence(samples, features, start, end):
    parts = [audio_level(samples, start, end)]
    def overlaps(segments):
        return any(a < end and b > start for a, b in segments or [])
    voice = features.get("voice", {})
    music = features.get("music", {})
    if voice.get("present") and overlaps(voice.get("segments")):
        parts.append("检测到疑似人声。")
    if music.get("present") and overlaps(music.get("segments")):
        tempo = music.get("tempo_bpm")
        parts.append(f"疑似配乐，估计节拍 {tempo:g} BPM。" if tempo else "检测到疑似配乐。")
    tone = music.get("steady_tone", {})
    if tone and overlaps(tone.get("segments")):
        parts.append(f'检测到约 {tone["hz"]:g} Hz 的持续音。')
    for event in features.get("sfx", {}).get("events", []):
        if start <= event["t"] < end:
            parts.append(f'{event["t"]:.1f}s 有疑似瞬态音效。')
    return " ".join(parts)


def cue_in_shot(c, shot):
    # OCR cue boundary refinement can cross a measured hard cut by a sample.
    overlap = min(c["t1"], shot.end) - max(c["t0"], shot.start)
    return overlap > 0 and overlap >= min(0.12, (c["t1"] - c["t0"]) / 2, shot.duration / 2)


def subtitle_track(source, streams):
    """Read timestamped text already present in an embedded subtitle stream."""
    stream = next((s for s in streams if s.get("codec_type") == "subtitle" and
                   s.get("codec_name") in {"mov_text", "subrip", "webvtt", "ass", "ssa", "text"}), None)
    if not stream:
        return []
    result = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", *media.LOCAL_MEDIA, "-i", str(source),
                             "-map", f'0:{int(stream["index"])}', "-c:s", "srt", "-fs", "1048576", "-f", "srt", "-"],
                            capture_output=True, timeout=30, check=True)
    raw = result.stdout.decode("utf-8", errors="replace").strip().replace("\r", "")
    def timestamp(stamp):
        h, m, sec = stamp.replace(",", ".").split(":")
        return int(h) * 3600 + int(m) * 60 + float(sec)
    cues = []
    for block in re.split(r"\n\s*\n", raw):
        match = re.search(r"(\d{2,}:\d{2}:\d{2}[,.]\d{3}) --> (\d{2,}:\d{2}:\d{2}[,.]\d{3})[^\n]*\n([\s\S]+)", block)
        if match:
            cues.append({"t0": timestamp(match[1]), "t1": timestamp(match[2]), "text": match[3].strip()})
    return cues


def evidence_text(cue):
    return f'{cue["t0"]:.1f}–{cue["t1"]:.1f}s　{cue["text"]}'


def analyze(source, output):
    output.mkdir(parents=True, exist_ok=True)
    info = media.video_info(source)
    stream = next(v for v in info.raw["streams"] if v.get("codec_type") == "video" and not v.get("disposition", {}).get("attached_pic"))
    audio_stream = next((v for v in info.raw["streams"] if v.get("codec_type") == "audio"), None)
    if float(info.raw.get("format", {}).get("duration") or 0) > 600.1:
        raise ValueError("请使用不超过 10 分钟的短视频素材")
    if not 0 < info.duration <= 600 or not 0 < info.fps <= 240 or info.nb_frames > 24000:
        raise ValueError("请使用不超过 10 分钟、24000 帧的短视频素材")
    width, height = info.display_size
    if min(width, height) < 2 or max(width, height) / min(width, height) > 8 or width * height > 33554432:
        raise ValueError("不支持该素材的画幅")
    cv2.setNumThreads(1)
    track = shots.build_track(source, info)
    segments = shots.detect_shots(track)
    if not segments or len(segments) > 300:
        raise ValueError("镜头过多或没有可用视频帧，请缩短素材后重试")
    levels = track.luma
    del track
    files = [f"frame-{i:03d}.jpg" for i in range(1, len(segments) + 1)]
    picks = [(s.start_frame + (s.end_frame - s.start_frame - 1) // 2, output / f)
             for s, f in zip(segments, files)]
    media.extract_frames(source, picks, width=min(width, 640))
    warnings = []
    try:
        embedded_subs = subtitle_track(source, info.raw.get("streams", []))
    except (OSError, ValueError, subprocess.SubprocessError):
        embedded_subs = []
        warnings.append("素材内嵌字幕读取失败，使用画面 OCR 核对。")
    try:
        reader = local_ocr()
    except (OSError, subprocess.SubprocessError):
        reader = None
    if not reader:
        warnings.append("未找到本地中英文 OCR，字幕和花字可从证据帧核对。")
    if reader:
        ocr_failures = []
        def checked_reader(frame):
            try:
                return reader(frame)
            except (subprocess.SubprocessError, OSError, ValueError) as error:
                ocr_failures.append(type(error).__name__)
                raise
    try:
        pack = packaging.analyze(source, info, [s.start for s in segments[1:]], reader=checked_reader if reader else None)
    except (cv2.error, IndexError, ValueError, FloatingPointError) as error:
        warnings.append(f"文字和叠加层分析未完成（{type(error).__name__}），请核对代表帧。")
        pack = {"text_cues": [], "stickers": []}
    if reader and ocr_failures:
        warnings.append(f"有 {len(ocr_failures)} 个抽样帧未能完成 OCR，文字结果可能不完整。")
    audio_offset = float((audio_stream or {}).get("start_time") or 0) - float(stream.get("start_time") or 0)
    samples = media.extract_audio(source, audio.SR, duration=info.duration, offset=audio_offset) if info.has_audio else None
    if info.has_audio and samples is None:
        warnings.append("音频流解码失败。")
    try:
        features = audio.analyze_audio(source, [s.start for s in segments[1:]], samples=samples) if samples is not None else {}
    except (ValueError, IndexError, FloatingPointError):
        features = {}
        warnings.append("未能辨认音频成分，仍保留每镜头的实测电平。")
    rows = []
    for idx, (s, file) in enumerate(zip(segments, files), 1):
        picture = cv2.imdecode(np.fromfile(output / file, dtype=np.uint8), cv2.IMREAD_COLOR)
        if picture is None:
            raise ValueError("代表帧解码失败")
        small = cv2.resize(picture, (16, 16), interpolation=cv2.INTER_AREA)
        bins = {}
        for pixel in small.reshape(-1, 3):
            color = packaging._color_code(pixel)
            bins[color] = bins.get(color, 0) + 1
        color = max(bins, key=bins.get)
        luma = float(np.mean(levels[s.start_frame:s.end_frame]))
        visible = [c for c in pack["text_cues"] if cue_in_shot(c, s)]
        confirmed_subs = [c for c in embedded_subs if cue_in_shot(c, s)]
        if not confirmed_subs:
            confirmed_subs = [c for c in visible if c["kind"] == "subtitle"]
        subs = [evidence_text(c) for c in confirmed_subs]
        if not subs:
            # In short clips the upstream classifier may see too few changes in a lane to call it subtitles.
            subs = ["下方文字（待核实字幕） " + evidence_text(c) for c in visible
                    if c["kind"] == "label" and c["bbox"][1] + c["bbox"][3] / 2 >= 0.68]
        graphics = [f'{c["kind_zh"]}「{c["text"]}」 {c.get("style_zh", "")}'
                    for c in visible if c["kind"] in ("huazi", "label", "title", "counter")]
        stickers = [f'{c["t0"]:.1f}–{c["t1"]:.1f}s　{c["kind_zh"]}候选'
                    for c in pack["stickers"] if cue_in_shot(c, s)]
        rows.append({
            "id": idx, "start": round(s.start, 4), "end": round(s.end, 4), "frame": file,
            "visual": f"代表帧以{COLORS.get(color, color)}色为主，镜头平均亮度 {luma:.0f}/255。",
            "subtitleCues": [{"start": c["t0"], "end": c["t1"], "text": c["text"]} for c in confirmed_subs],
            "subtitles": "\n".join(subs) or "抽样帧中尚未识别出连续字幕。",
            "typography": "\n".join(graphics) or "抽样帧中尚未识别出花字或标题。",
            "overlays": "\n".join(stickers) or "未检出可确认的贴纸、表情包或画中画。",
            "editing": f'{TRANSITIONS.get(s.transition_in, s.transition_in)} · 镜头时长 {s.duration:.2f} 秒',
            "sound": sound_evidence(samples, features, s.start, s.end),
        })
    return {"engine": "rea-video", "duration": rows[-1]["end"], "width": width, "height": height,
            "frameRate": stream.get("r_frame_rate", "30/1"), "hasAudio": info.has_audio,
            "sourceTimecode": stream.get("tags", {}).get("timecode") or info.raw.get("format", {}).get("tags", {}).get("timecode"),
            "warnings": warnings, "shots": rows}


if __name__ == "__main__":
    answer = analyze(sys.argv[1], Path(sys.argv[2]))
    print(json.dumps(answer, ensure_ascii=False, allow_nan=False))
