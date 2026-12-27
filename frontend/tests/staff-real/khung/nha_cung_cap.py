"""Loopback stand-in for the paid providers of the class-week rehearsal (item 1004).

The product code runs unchanged: the OpenAI and Anthropic SDKs are pointed here by
their own base-URL variables, and ``week_app`` redirects the Azure Speech host. A
fault is therefore a provider answer (HTTP 500, broken JSON, a short duration), and
SDK retries, the grading chain and every parser run for real.

What a recording contains is written in its bytes by ``week_audio.wav``::

    ##K07|p2|ok|95|6.0##   learner | part | fault | seconds | band

The transcript carries the learner tag on to the graders. Every call is appended
to a JSONL log, which is the evidence that a fault happened.

Usage: ``python -m tests.rehearsal.week_providers <port> <log.jsonl>``
"""

from __future__ import annotations

import http.server
import json
import os
import re
import sys
import threading
from pathlib import Path

import socketserver


class _ThreadedServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    request_queue_size = 128
    allow_reuse_address = True

MARK = re.compile(rb"##(K\d\d)\|p(\d)\|(\w+)\|([\d.]+)\|([\d.]+)##")
SPOKEN = re.compile(r"ticket (K\d\d) part (\d) (\w+) at ([\d.]+)")
ESSAY = re.compile(r"\[\[(K\d\d) B([\d.]+)\]\]")
# The OpenAI client retries a 5xx twice by itself, so one failed upload of a
# learner is three failed HTTP calls.
STT_FAIL_CALLS = 3

_lock = threading.Lock()
_stt_calls: dict[str, int] = {}


def transcript(tag: str, part: str, fault: str, band: str) -> str:
    talk = (
        "I usually spend my free time with my family because it helps me relax after a long week. "
        "For example last month we visited a small town near the sea and we tried the local food there. "
        "I think this habit is good for me since it gives me new ideas and more energy for my work. "
    )
    return talk * (1 if part == "1" else 3) + f"My ticket {tag} part {part} {fault} at {band}"


def do_dai(body: bytes) -> float:
    """1024D: độ dài THẬT của tệp ghi âm trong biểu mẫu tải lên, để ngưỡng thời lượng của máy chủ có nghĩa."""
    import subprocess, tempfile
    head = body.index(b"filename="); start = body.index(b"\r\n\r\n", head) + 4; end = body.find(b"\r\n--", start)
    with tempfile.NamedTemporaryFile(suffix=".webm") as fh:
        fh.write(body[start:end if end > 0 else None]); fh.flush()
        out = subprocess.run(["ffmpeg", "-i", fh.name, "-f", "null", "-"], capture_output=True, text=True).stderr
    t = re.findall(r"time=(\d+):(\d+):([\d.]+)", out)
    return round(int(t[-1][0]) * 3600 + int(t[-1][1]) * 60 + float(t[-1][2]), 1) if t else 0.0


def stt_payload(tag: str, part: str, fault: str, seconds: str, band: str) -> dict:
    text = transcript(tag, part, fault, band)
    return {
        "task": "transcribe",
        "language": "english",
        "duration": float(seconds),
        "text": text,
        "segments": [
            {"id": 0, "seek": 0, "start": 0.0, "end": float(seconds), "text": text, "tokens": [],
             "temperature": 0.0, "avg_logprob": -0.12, "compression_ratio": 1.4, "no_speech_prob": 0.01}
        ],
    }


def speaking_grade(band: float) -> dict:
    """Both response shapes of the Speaking grader (practice and test)."""
    criterion = int(band)
    return {
        "grammar_issues": [], "vocabulary_issues": [], "pronunciation_issues": [], "corrections": [],
        "strengths": ["Fake strength."], "sample_answer": "I usually rest with my family at the weekend.",
        "overall_band": band,
        "band_fc": criterion, "band_lr": criterion, "band_gra": criterion,
        "fc_feedback": "Fake.", "lr_feedback": "Fake.", "gra_feedback": "Fake.",
        "improvements": ["Fake improvement."],
        "improved_response": "I usually rest with my family at the weekend.",
    }


def writing_grade(band: float) -> dict:
    def criterion(title: str, value: int) -> dict:
        return {"title": title, "explanation": "Fake explanation.", "feedback": "Fake feedback.", "bandScore": value}

    low, high = int(band), int(band) + (1 if band % 1 else 0)
    return {
        "overallBandScore": band,
        "overallBandScoreSummary": "Fake summary.",
        "keyTakeaways": {"strengths": ["Fake strength."], "areasForImprovement": ["Fake improvement."]},
        "criteriaFeedback": {
            "mainCriterion": criterion("Task Response", low),
            "coherenceCohesion": criterion("Coherence and Cohesion", high),
            "lexicalResource": criterion("Lexical Resource", low),
            "grammaticalRange": criterion("Grammatical Range and Accuracy", high),
        },
        "mistakeAnalysis": [{
            "original": "Many peoples thinks", "mistakeType": "Grammar", "explanation": "Fake explanation.",
            "suggestion": "Many people think", "criterion": "GRA",
        }],
        "improvedEssay": "Many people think that education matters.",
        "aiContentAnalysis": {"likelihood": 5, "explanation": "Fake."},
        "coherenceAnalysis": [],
        "ideaDevelopmentAnalysis": [],
    }


def course_writing_grade(user: str) -> dict:
    """The batch payload is JSON holding the sentences the learner wrote; every sentence is correct."""
    rows = json.loads(user)
    rows = rows if isinstance(rows, list) else next(v for v in rows.values() if isinstance(v, list))
    return {"results": [{"qid": r["qid"], "corrected": r["cau_hoc_vien_viet"], "issues": [], "ok": True} for r in rows]}


AZURE = {
    "RecognitionStatus": "Success",
    "NBest": [{
        "PronScore": 78.0, "FluencyScore": 80.0, "AccuracyScore": 76.0, "CompletenessScore": 95.0,
        "ProsodyScore": 72.0,
        "Words": [{"Word": "family", "AccuracyScore": 88.0, "ErrorType": "None",
                   "Phonemes": [{"Phoneme": "f", "AccuracyScore": 90.0}]}],
    }],
}


def _text(value: object) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(_text(v.get("text") if isinstance(v, dict) else v) for v in value)
    return ""


def answer_message(request: dict) -> tuple[str, str, str, str]:
    """(kind, learner, fault, text) for one Anthropic Messages call."""
    system = _text(request.get("system"))
    user = "\n".join(_text(m.get("content")) for m in request.get("messages") or [])
    if "is_on_topic" in system:
        spoken = SPOKEN.search(user)
        return "judge", spoken.group(1) if spoken else "?", "ok", json.dumps(
            {"is_on_topic": True, "reasoning": "Đúng đề."}, ensure_ascii=False)
    if "bộ soát lỗi cho học viên" in system:
        return "course_writing", "?", "ok", json.dumps(course_writing_grade(user), ensure_ascii=False)
    essay = ESSAY.search(user)
    if essay:
        return "writing", essay.group(1), "ok", json.dumps(writing_grade(float(essay.group(2))))
    spoken = SPOKEN.search(user)
    if spoken:
        tag, _part, fault, band = spoken.groups()
        text = json.dumps(speaking_grade(float(band)))
        # The model stopped in the middle of its answer: a 200 whose JSON never closes.
        return "speaking", tag, fault, text[: len(text) // 2] if fault == "gradefail" else text
    # 1024D: tạo câu hỏi Speaking, đề giả, mỗi câu một chữ khác nhau để không bị lọc trùng.
    asked = re.search(r'Create exactly (\d+) Part (\d) questions .*?topic: "([^"]*)"', user, re.S)
    if asked:
        n, part, topic = int(asked[1]), asked[2], asked[3]
        return "questions", "?", "ok", json.dumps([
            {"question_text": f"What is invented {topic} idea {i} for part {part}?", "question_type": "opinion"} for i in range(1, n + 1)])
    cue = re.search(r'Part 2 cue card for the topic: "([^"]*)"', user)
    if cue:
        return "questions", "?", "ok", json.dumps({"question_text": f"Describe an invented {cue[1]}.",
            "cue_card_bullets": ["What it is", "Where it is", "Who made it"], "cue_card_reflection": "and explain why it is invented."})
    return "unknown", "?", "ok", "{}"


def make_handler(log_path: Path):
    def note(row: dict) -> None:
        with _lock, log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        disable_nagle_algorithm = True  # keep-alive answers would otherwise wait 40 ms for the ACK

        def log_message(self, *_args):
            return

        def _send(self, status: int, payload: dict) -> None:
            out = json.dumps(payload, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

        def do_GET(self):
            self._send(200, {"ok": True})

        def _body(self) -> bytes:
            if (self.headers.get("Transfer-Encoding") or "").lower() != "chunked":
                return self.rfile.read(int(self.headers.get("Content-Length") or 0))
            chunks = []
            while size := int(self.rfile.readline().split(b";")[0], 16):
                chunks.append(self.rfile.read(size))
                self.rfile.readline()
            self.rfile.readline()
            return b"".join(chunks)

        def do_POST(self):
            body = self._body()
            if self.path.endswith("/audio/transcriptions"):
                found = MARK.search(body)
                tag, part, fault, seconds, band = (g.decode() for g in found.groups()) if found else ("K00", "3", "ok", str(do_dai(body)), "6.0")
                status = 200
                if fault == "sttfail":
                    with _lock:
                        calls = _stt_calls[tag] = _stt_calls.get(tag, 0) + 1
                    status = 500 if calls <= STT_FAIL_CALLS else 200
                note({"kind": "stt", "learner": tag, "part": int(part), "fault": fault,
                      "seconds": float(seconds), "status": status})
                if status == 500:
                    return self._send(500, {"error": {"message": "fake provider outage", "type": "server_error"}})
                return self._send(200, stt_payload(tag, part, fault, seconds, band))
            if self.path.endswith("/audio/speech"):  # 1024D: giọng đọc câu hỏi, trả tiếng bíp 3 giây
                note({"kind": "tts", "learner": "?", "fault": "ok", "status": 200})
                tieng = (Path(os.environ["KHUNG_DIR"]) / "bip3.mp3").read_bytes()
                self.send_response(200); self.send_header("Content-Type", "audio/mpeg"); self.send_header("Content-Length", str(len(tieng))); self.end_headers()
                self.wfile.write(tieng); return None
            if self.path.endswith("/messages"):
                request = json.loads(body)
                kind, tag, fault, text = answer_message(request)
                note({"kind": kind, "learner": tag, "fault": fault, "model": request.get("model"), "status": 200})
                return self._send(200, {
                    "id": "msg_fake", "type": "message", "role": "assistant", "model": request.get("model"),
                    "content": [{"type": "text", "text": text}], "stop_reason": "end_turn", "stop_sequence": None,
                    "usage": {"input_tokens": 100, "output_tokens": 100},
                })
            if self.path.startswith("/speech/recognition/"):
                note({"kind": "pronunciation", "learner": "?", "fault": "ok", "status": 200})
                return self._send(200, AZURE)
            note({"kind": "unknown_path", "path": self.path, "status": 404})
            return self._send(404, {"error": "unknown path"})

    return Handler


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    if len(args) != 2:
        print("usage: week_providers.py <port> <log.jsonl>", file=sys.stderr)
        return 2
    _ThreadedServer(("127.0.0.1", int(args[0])), make_handler(Path(args[1]))).serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
