"""Chạy máy chủ API với người chấm Writing giả: không gọi AI, mọi bước lưu vẫn là mã thật."""
import json, os
from net_guard import install_outbound_network_block
install_outbound_network_block(os.path.join(os.environ['KHUNG_DIR'], 'mang-bi-chan.log'))
import services.essay_service as es
from models.writing_feedback import GradingResult, WritingFeedback
FB = {"overallBandScore": 6.5, "overallBandScoreSummary": "Nhận xét giả cho bài thử.", "keyTakeaways": {"strengths": ["Điểm mạnh giả"], "areasForImprovement": ["Điểm cần sửa giả"]}, "criteriaFeedback": {k: {"title": t, "explanation": "giả", "feedback": f"Nhận xét giả {t}", "bandScore": b} for k, t, b in (("mainCriterion", "Task Response", 6), ("coherenceCohesion", "Coherence and Cohesion", 7), ("lexicalResource", "Lexical Resource", 6), ("grammaticalRange", "Grammatical Range and Accuracy", 7))}, "mistakeAnalysis": [], "improvedEssay": "Bài sửa giả."}
class Gia:
    async def grade_essay(self, config):
        return GradingResult(feedback=WritingFeedback.model_validate(FB), model_used='gia', tokens_input=0, tokens_output=0, cost_usd=0.0, grading_duration_ms=1, prompt_version='gia')
es.get_grader = lambda: Gia()
# Phần tự luận của bài tập theo buổi cũng do người chấm giả chấm: câu nào cũng không có lỗi.
from services import course_writing_grader as cw  # noqa: E402
async def cham_gia(items, **_):
    return cw._build_results(items, {x['qid']: {'issues': [], 'corrected': x.get('answer', '')} for x in items})[0], 'gia'
cw.grade = cham_gia
from main import app  # noqa: E402
