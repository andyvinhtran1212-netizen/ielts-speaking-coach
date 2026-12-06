---
title: Paraphrase Patterns — Nhận diện diễn đạt lại
slug: paraphrase-patterns
category: grammar-for-reading
summary: 'Đọc bài này khi bạn hay dò từ khoá giữa câu hỏi và bài đọc rồi chọn sai. Câu hỏi IELTS Reading thường nói lại ý của bài bằng từ khác: từ đồng nghĩa, đổi từ loại, đổi chủ động sang bị động, đổi cấu trúc. Bài chỉ bốn kiểu này, bẫy phủ định của từ trái nghĩa và cách so ý thay vì so chữ.'
level: intermediate
tags:
- grammar-for-reading
- paraphrase
- reading
- intermediate
prerequisites:
- passive-voice
- comparison
- nominalization
related_pages:
- nominalization
- passive-in-academic-texts
- comparison-structures-in-reading
compare_with:
- nominalization
order: 8
status: complete
last_updated: 2026-12-06
difficulty: intermediate
band_relevance:
- '6.0'
- '7.0'
common_error_tags:
- reading_decode
speaking_relevance: low
writing_relevance: medium
reading_relevance: high
tested_in:
- ielts_reading
- toeic_rc
next_articles:
- logical-connectors-in-reading
pathways:
- grammar-for-reading
anchors:
- id: paraphrase-patterns.overview
  location: '## Tóm tắt'
  type: overview
- id: paraphrase-patterns.types
  location: '## Bốn kiểu paraphrase hay gặp'
  type: section
- id: paraphrase-patterns.negation
  location: '## Paraphrase bằng phủ định của trái nghĩa'
  type: section
- id: paraphrase-patterns.pitfall
  location: '## Bẫy khi đọc'
  type: pitfall
learning_blocks:
  - id: paraphrase-patterns-fig-wordclass
    type: figure
    figure: sentence-anatomy
    title: Cùng một ý, khác từ loại
    caption_vi: động từ rose trong bài trở thành danh từ increase trong câu hỏi; trạng từ sharply trở thành tính từ significant
    alt_vi: Hai câu được tách thành từng phần. Câu trong bài là Sales rose sharply, gồm chủ ngữ Sales, động từ rose và trạng từ sharply. Câu hỏi là There was a significant increase in sales, trong đó a significant increase ứng với rose sharply và in sales ứng với Sales.
    lang: en
    rows:
      - formula: "Bài đọc: ý nằm ở động từ"
        parts:
          - text: Sales
            role: S
          - text: rose
            role: V
            label_vi: tăng
          - text: sharply
            role: A
            label_vi: mạnh
      - formula: "Câu hỏi: ý nằm ở danh từ"
        parts:
          - text: There was
            role: V
          - text: a significant increase
            role: NP
            label_vi: = rose sharply
          - text: in sales
            role: PP
            label_vi: = Sales
  - id: paraphrase-patterns-fig-voice
    type: figure
    figure: voice-shift
    title: Đổi chủ động sang bị động
    caption_vi: tân ngữ của câu chủ động lên làm chủ ngữ; người làm có thể chuyển vào cụm by hoặc bị lược
    alt_vi: Câu chủ động Volunteers collected the samples được viết lại thành câu bị động The samples were collected by volunteers. The samples chuyển lên làm chủ ngữ, collected thành were collected, volunteers chuyển vào cụm by và có thể lược.
    lang: en
    source:
      - {key: a, text: Volunteers, role: S}
      - {key: b, text: collected, role: V}
      - {key: c, text: the samples, role: O}
    target:
      - {key: c2, text: The samples, role: S}
      - {key: b2, text: were collected, role: be + V3}
      - {key: a2, text: by volunteers, role: by, optional: true, note_vi: có thể lược}
    moves:
      - {from: c, to: c2}
      - {from: b, to: b2}
      - {from: a, to: a2, required: false}
  - id: paraphrase-patterns-check-1
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 1
    title: Cùng ý dù khác chữ
    prompt: "Bài: The disease is rarely fatal. Câu nào nói cùng ý?"
    options:
      - text: The disease seldom kills those who catch it.
        feedback: Đúng. Rarely fatal là hiếm khi gây tử vong, cùng ý với seldom kills.
      - text: The disease is often fatal.
        feedback: Chưa đúng. Often ngược nghĩa với rarely.
      - text: The disease never kills anyone.
        feedback: Chưa đúng. Rarely vẫn để lại khả năng có ca tử vong; never mạnh hơn bài.
    correct_index: 0
    kp_anchor: paraphrase-patterns.types
  - id: paraphrase-patterns-check-2
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 2
    title: Phủ định của trái nghĩa
    prompt: "Bài: Sales did not fall last year. Câu hỏi: Sales increased last year. Kết luận nào đúng?"
    options:
      - text: Cùng ý, vì not fall nghĩa là increase.
        feedback: Chưa đúng. Not fall còn gồm cả trường hợp doanh số giữ nguyên.
      - text: Chưa suy ra được là doanh số tăng.
        feedback: Đúng. Did not fall chỉ loại trừ việc giảm; doanh số có thể tăng hoặc đứng yên.
      - text: Ngược ý, vì bài có not.
        feedback: Chưa đúng. Có not không có nghĩa là ngược ý với câu hỏi; phải xét phạm vi nghĩa.
    correct_index: 1
    kp_anchor: paraphrase-patterns.negation
  - id: paraphrase-patterns-check-3
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 3
    title: Trùng chữ, khác ý
    prompt: "Bài: Only a minority of the students surveyed used the library every week. Câu hỏi: Most of the students surveyed visited the library weekly. Kết luận nào đúng?"
    options:
      - text: Cùng ý, vì gần như mọi chữ đều trùng.
        feedback: Chưa đúng. Trùng chữ không chứng minh trùng nghĩa.
      - text: Không cùng ý, vì a minority ngược với most.
        feedback: Đúng. Một từ chỉ số lượng đủ đổi cả ý của câu.
      - text: Bài không nhắc tới chuyện này.
        feedback: Chưa đúng. Bài có nói về số sinh viên dùng thư viện hằng tuần.
    correct_index: 1
    kp_anchor: paraphrase-patterns.pitfall
---

<!-- anchor: paraphrase-patterns.overview -->
## Tóm tắt

Đọc bài này khi bạn dò từ khoá giữa câu hỏi và bài mà vẫn chọn sai. Paraphrase là nói cùng một ý bằng từ ngữ khác. Câu hỏi khớp với bài về **nghĩa**, không về **từ**; tên riêng và thuật ngữ thường được giữ nguyên.

- Bài: *Sales **rose** sharply.* Câu hỏi: *There was a significant **increase** in sales.*

<!-- anchor: paraphrase-patterns.types -->
## Bốn kiểu paraphrase hay gặp

| Kiểu | Bài đọc | Câu hỏi (paraphrase) |
|---|---|---|
| **Từ đồng nghĩa** | *sharp rise* | *substantial increase* |
| **Đổi từ loại** (danh hoá) | *prices rose* | *the rise in prices* |
| **Đổi chủ động sang bị động** | *Scientists discovered X* | *X was discovered by scientists* |
| **Đổi cấu trúc** | *because it was cheap* | *due to its low cost* |

Khi câu bị động bỏ *by scientists*, ý vẫn khớp nhưng mất thông tin ai làm. Người đọc giỏi **không quét từ khớp** mà quét **ý khớp**.

<!-- learning-block: paraphrase-patterns-fig-wordclass -->

<!-- learning-block: paraphrase-patterns-fig-voice -->

<!-- anchor: paraphrase-patterns.negation -->
## Paraphrase bằng phủ định của trái nghĩa

Một ý có thể được nói bằng **phủ định của từ trái nghĩa**, và đây là chỗ dễ hiểu lầm:

- *rare* và *not common*: gần như cùng ý.
- *mandatory* và *not optional*: cùng ý.
- *increased* và *did not fall*: **không** tương đương. *Did not fall* còn gồm cả trường hợp giữ nguyên, nên chỉ suy ra được một chiều.

Đây cũng là nền cho câu TRUE, FALSE, NOT GIVEN: cùng nghĩa (dù khác chữ, kể cả dùng phủ định của trái nghĩa) thì là TRUE.

## Lỗi người Việt hay gặp

Nhiều người học làm bài đọc theo cách **dò từ khoá**: dịch câu hỏi sang tiếng Việt rồi tìm đúng chữ đó trong bài. Cách này hỏng ở cả hai chiều: chữ trùng mà ý khác, hoặc ý trùng mà chữ khác.

### Lỗi 1: Chọn TRUE vì thấy đủ từ khoá

Bài: *Few people in the village own a car.* Câu hỏi: *Many people in the village own a car.*

- **Sai:** thấy *people, village, own, car* trùng hết nên chọn TRUE.
- **Đúng:** FALSE.
- **Vì sao:** *few* (rất ít) ngược với *many* (nhiều). Một từ chỉ số lượng đủ đổi cả ý.

### Lỗi 2: Không thấy từ khoá nên chọn NOT GIVEN

Bài: *The scheme was abandoned after two years.* Câu hỏi: *The programme was discontinued.*

- **Sai:** không có chữ nào trùng nên kết luận bài không nhắc tới.
- **Đúng:** TRUE.
- **Vì sao:** *scheme* gần nghĩa *programme*, *abandoned* gần nghĩa *discontinued*; hai câu cùng ý.

### Lỗi 3: Dịch thô làm mất mức độ

Bài: *Prices rose slightly.* Câu hỏi: *Prices soared.*

- **Sai:** cả hai đều dịch là "giá tăng" nên coi là cùng ý.
- **Đúng:** không cùng ý.
- **Vì sao:** *soared* là tăng vọt, *rose slightly* là tăng nhẹ. Khi so bài với câu hỏi, giữ lại mức độ chứ không chỉ hướng tăng giảm.

<!-- anchor: paraphrase-patterns.pitfall -->
## Bẫy khi đọc

### Bẫy 1: Chọn đáp án chỉ vì trùng từ

Trùng từ không chứng minh được là trùng nghĩa. Kiểm chủ thể, thời gian, phạm vi, phủ định.

### Bẫy 2: Bỏ sót vì không nhận ra từ đồng nghĩa

*fall, decline, drop, decrease*; *cause, lead to, result in, trigger*. Bạn cần vốn cụm đồng nghĩa theo nhóm.

### Chiến lược giải mã

1. Với mỗi câu hỏi, **gạch chân ý cốt lõi**: ai hoặc cái gì, làm gì, thế nào.
2. Trong bài, tìm **cùng ý** dù khác từ, khác cấu trúc.
3. Trước khi chốt, so lại chủ thể, thời gian, phạm vi và phủ định.

## Tự kiểm tra

<!-- learning-block: paraphrase-patterns-check-1 -->

<!-- learning-block: paraphrase-patterns-check-2 -->

<!-- learning-block: paraphrase-patterns-check-3 -->

**Câu 4. Bài và câu hỏi có cùng ý không? Viết lý do ra giấy trước rồi mới đọc đáp án.**

Bài: *The bridge was not completed until 1932.* Câu hỏi: *The bridge was finished before 1932.*

Đáp án: **Không cùng ý.** *Not … until 1932* nghĩa là mãi đến năm 1932 mới xong, nên cây cầu không xong **trước** 1932.

## Tóm tắt nhanh

- Câu hỏi khớp bài về nghĩa, không về từ.
- Bốn kiểu: đồng nghĩa, đổi từ loại, đổi chủ động sang bị động, đổi cấu trúc.
- Phủ định của trái nghĩa có khi cùng ý, có khi chỉ đúng một chiều.
- Trùng từ không chứng minh trùng nghĩa: kiểm chủ thể, thời gian, phạm vi, phủ định.
