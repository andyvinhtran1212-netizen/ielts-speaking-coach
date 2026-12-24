---
title: Present Simple — Thì Hiện tại đơn
slug: present-simple
category: tenses
summary: 'Present Simple diễn tả thói quen, sự thật chung, lịch trình cố định và trạng thái. Bài tập trung vào hai lỗi người Việt mắc nhiều nhất: bỏ -s sau he, she, it và quên do, does trong câu hỏi, câu phủ định; kèm cách dùng trong Speaking Part 1 và Writing Task 2.'
level: beginner
tags:
- tenses
- beginner
- ielts
- foundation
- foundational
- vietnamese-pitfall
prerequisites:
- parts-of-speech
- sentence-elements
related_pages:
- present-continuous
- past-simple
- future-forms
- talking-about-habits-and-routines
compare_with:
- present-continuous
order: 1
status: complete
last_updated: 2026-12-06
difficulty: beginner
band_relevance:
- '5.0'
- '6.0'
common_error_tags:
- wrong_tense
speaking_relevance: high
writing_relevance: high
next_articles:
- present-continuous
- past-simple
- future-forms
pathways:
- grammar-for-beginners
- grammar-for-ielts-speaking
- grammar-for-ielts-writing
anchors:
  - id: present-simple.overview
    location: '## Tóm tắt'
    type: overview
  - id: present-simple.structure.affirmative
    location: '### Câu khẳng định'
    type: structure
  - id: present-simple.structure.negative-question
    location: '### Câu phủ định và câu hỏi'
    type: structure
  - id: present-simple.usage.habitual
    location: '### Thói quen và việc lặp lại'
    type: section
  - id: present-simple.usage.general-truth
    location: '### Sự thật chung'
    type: section
  - id: present-simple.common-mistake.third-person-s-drop
    location: '### Lỗi 1: Bỏ -s sau he, she, it'
    type: pitfall
  - id: present-simple.common-mistake.do-does-confusion
    location: '### Lỗi 3: Thiếu do hoặc does trong câu hỏi'
    type: pitfall
learning_blocks:
  - id: present-simple-habit-loop
    type: visual
    variant: timeline
    eyebrow: Time pattern
    title: Present Simple mô tả mẫu lặp, không phải ảnh chụp lúc này
    items:
      - label: Thứ hai
        value: I study after work.
      - label: Thứ tư
        value: I study after work.
      - label: Thói quen
        value: usually · every week · often
        note: với he/she/it, động từ thêm -s/-es
  - id: present-simple-fig-agreement
    type: figure
    figure: agreement
    title: Chủ ngữ ngôi thứ ba số ít kéo theo đuôi -s
    caption_vi: nhìn chủ ngữ trước, rồi mới chia động từ
    alt_vi: Câu My sister works in a bank. Mũi tên nối chủ ngữ sister với động từ works. Sister là ngôi thứ ba số ít, nên động từ work thêm -s thành works.
    lang: en
    tokens:
      - My
      - sister
      - works
      - in
      - a
      - bank.
    pairs:
      - subject: 1
        verb: 2
        note_vi: sister là ngôi thứ ba số ít, nên work thêm -s
  - id: present-simple-fig-errors
    type: figure
    figure: error-pair
    title: Ba lỗi hay gặp nhất
    alt_vi: Ba cặp câu sai và đúng. He go to school every day sửa thành He goes to school every day. She doesn't goes to school sửa thành She doesn't go to school. Where you live sửa thành Where do you live.
    lang: en
    pairs:
      - wrong:
          before: "He"
          error: "go"
          after: "to school every day."
        right:
          before: "He"
          fix: "goes"
          after: "to school every day."
        reason_vi: Sau he, she, it, động từ thường thêm -s hoặc -es.
      - wrong:
          before: "She doesn't"
          error: "goes"
          after: "to school."
        right:
          before: "She doesn't"
          fix: "go"
          after: "to school."
        reason_vi: Does đã mang đuôi -s, động từ sau nó trở về nguyên mẫu.
      - wrong:
          before: "Where"
          error: "you live?"
        right:
          before: "Where"
          fix: "do you live?"
        reason_vi: Khi từ để hỏi không làm chủ ngữ (như câu where này), câu hỏi với động từ thường cần do hoặc does đứng trước chủ ngữ.
  - id: present-simple-check-1
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 1
    title: Đuôi -s sau ngôi thứ ba số ít
    prompt: My father ___ the bus to work every day.
    options:
      - text: take
        feedback: Sai. My father là ngôi thứ ba số ít, động từ phải thêm -s.
      - text: takes
        feedback: Đúng. Chủ ngữ số ít, thói quen hằng ngày, nên dùng takes.
      - text: is take
        feedback: Sai hình thức. Không dùng is trước động từ nguyên mẫu.
    correct_index: 1
    kp_anchor: present-simple.common-mistake.third-person-s-drop
  - id: present-simple-check-2
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 2
    title: Do hay does trong câu hỏi
    prompt: ___ your brother live near here?
    options:
      - text: Does
        feedback: Đúng. Your brother là ngôi thứ ba số ít, live là động từ thường, nên dùng does.
      - text: Do
        feedback: Sai. Do đi với I, you, we, they; your brother cần does.
      - text: Is
        feedback: Sai. Live là động từ thường, câu hỏi cần do hoặc does, không dùng is.
    correct_index: 0
    kp_anchor: present-simple.common-mistake.do-does-confusion
  - id: present-simple-check-3
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 3
    title: Sự thật chung
    prompt: Water ___ at 100 degrees Celsius.
    options:
      - text: is boiling
        feedback: Chưa phù hợp. Tiếp diễn nói việc đang diễn ra trước mắt, còn đây là sự thật luôn đúng.
      - text: boil
        feedback: Sai. Water là danh từ không đếm được, đi với động từ số ít (boils).
      - text: boils
        feedback: Đúng. Sự thật chung dùng Present Simple, chủ ngữ số ít nên thêm -s.
    correct_index: 2
    kp_anchor: present-simple.usage.general-truth
---

<!-- anchor: present-simple.overview -->
## Tóm tắt

Đọc bài này khi bạn hay nói *She work* hoặc *Where you live?* Present Simple dùng cho thói quen, sự thật chung và lịch trình. Tiếng Việt không chia động từ theo chủ ngữ, nên người Việt dễ quên **-s sau he, she, it** và quên **do, does** khi hỏi. Đây là thì chính trong Speaking Part 1.

<!-- learning-block: present-simple-fig-agreement -->

## Cấu trúc

<!-- anchor: present-simple.structure.affirmative -->
### Câu khẳng định

```
I / You / We / They + V nguyên mẫu      They live in Hanoi.
He / She / It       + V-s / V-es        He works at a hospital.
```

Mọi chủ ngữ số ít khác cũng theo nhóm he, she, it: *my sister, the train, water*.

Quy tắc thêm -s, -es:

| Trường hợp | Quy tắc | Ví dụ |
|-----------|---------|-------|
| Hầu hết động từ | + s | work → works, play → plays |
| Tận cùng -o, -s, -sh, -ch, -x, -z | + es | go → goes, wash → washes, watch → watches |
| Phụ âm + y | đổi y thành i, + es | study → studies |
| Have | dạng riêng | have → has |

Cách đọc đuôi -s:

- /s/ sau /p, t, k, f, θ/: *works, stops, laughs*
- /z/ sau nguyên âm và các âm hữu thanh khác: *plays, lives, runs*
- /ɪz/ sau /s, z, ʃ, tʃ, dʒ/: *washes, watches, changes*. Chỉ nhóm này mới thêm một âm tiết.

<!-- anchor: present-simple.structure.negative-question -->
### Câu phủ định và câu hỏi

```
Phủ định   I / you / we / they + don't + V     They don't live here.
           he / she / it + doesn't + V         She doesn't work on Saturdays.
Câu hỏi    Do + I / you / we / they + V ...?   Do you study English?
           Does + he / she / it + V ...?       Does she work here?
```

Khi đã có do, does, don't, doesn't, động từ chính trở về **nguyên mẫu**. Động từ be không dùng do: *Are you happy? · She isn't here.*

## Cách dùng

<!-- anchor: present-simple.usage.habitual -->
### Thói quen và việc lặp lại

- *I **drink** coffee every morning.*
- *She **goes** to the gym three times a week.*

Thường đi với *always, usually, often, sometimes, rarely, never, every day, on Saturdays*.

<!-- learning-block: present-simple-habit-loop -->

<!-- anchor: present-simple.usage.general-truth -->
### Sự thật chung

- *Water **boils** at 100 degrees Celsius.*
- *The sun **rises** in the east.*
- *Dogs **need** regular exercise.*

### Lịch trình cố định

Giờ tàu xe, lớp học, sự kiện có lịch, kể cả khi nói về tương lai:

- *The train **leaves** at 7.30 tomorrow morning.*
- *Class **begins** at 8 on Monday.*

### Trạng thái và cảm xúc

Động từ chỉ trạng thái như love, believe, understand, own thường dùng thì đơn:

- *I **love** Vietnamese food.*
- *He **understands** French.*

## So sánh với Present Continuous

| Present Simple | Present Continuous |
|---|---|
| Thói quen, sự thật, lịch trình | Việc đang diễn ra, tình huống tạm thời |
| *I **work** at a hospital.* | *I'm **working** from home today.* |
| *She **studies** medicine.* | *She's **studying** for an exam now.* |
| ***Do** you **play** football?* | ***Are** you **playing** football now?* |

Xem bài [Present Continuous](/grammar/tenses/present-continuous).

## Lỗi người Việt hay gặp

<!-- anchor: present-simple.common-mistake.third-person-s-drop -->
### Lỗi 1: Bỏ -s sau he, she, it

- **Sai:** *She work in Hanoi.* / *It rain a lot in summer.*
- **Đúng:** *She **works** in Hanoi.* / *It **rains** a lot in summer.*
- **Vì sao:** Tiếng Việt nói "cô ấy làm việc" với mọi chủ ngữ. Tiếng Anh bắt động từ thường thêm -s, -es khi chủ ngữ là ngôi thứ ba số ít. Khi nói nhanh, đây là lỗi dễ lọt nhất, nên hãy để ý từng động từ sau he, she, it.

<!-- learning-block: present-simple-fig-errors -->

### Lỗi 2: Giữ -s sau does, doesn't

- **Sai:** *She doesn't goes to school.* / *Does he likes coffee?*
- **Đúng:** *She doesn't **go** to school.* / *Does he **like** coffee?*
- **Vì sao:** Does đã mang đuôi -s, động từ chính trở về nguyên mẫu.

<!-- anchor: present-simple.common-mistake.do-does-confusion -->
### Lỗi 3: Thiếu do hoặc does trong câu hỏi

- **Sai:** *Where you live?* / *What your sister do?*
- **Đúng:** *Where **do** you live?* / *What **does** your sister do?*
- **Vì sao:** Tiếng Việt hỏi bằng cách thêm "không", "ở đâu" mà không cần trợ động từ. Tiếng Anh cần do hoặc does trước chủ ngữ. Trong hội thoại thân mật, câu *You like coffee?* nói lên giọng vẫn được dùng để xác nhận; còn với câu hỏi Wh mà từ hỏi không làm chủ ngữ thì cần do hoặc does (chỉ khi từ hỏi chính là chủ ngữ như *Who lives here?* mới không thêm do/does).

### Lỗi 4: Dùng do với be

- **Sai:** *Do you are happy?*
- **Đúng:** ***Are** you happy?*
- **Vì sao:** Be tự đứng đầu câu hỏi, không cần do.

### Lỗi 5: Dùng thì đơn cho việc đang diễn ra

- **Sai:** *I study right now. Can I call you later?*
- **Đúng:** *I'm **studying** right now. Can I call you later?*
- **Vì sao:** Việc đang làm lúc nói dùng Present Continuous. Động từ chỉ trạng thái thì vẫn dùng thì đơn: *Now I **understand**.*

## Dùng trong IELTS

### Speaking Part 1 · thói quen, sở thích

- *I usually **spend** my weekends at home, but I **go** to the gym three times a week.*
- *My family **lives** in Hanoi, and we **eat** together most evenings.*

### Writing Task 1 · quy trình

- *The water **flows** through a filter and then **goes** into a storage tank.*

### Writing Task 2 · nhận định chung

- *Many people **believe** that regular exercise **improves** mental health.*
- *Technology **plays** an important role in modern education.*

## Tự kiểm tra

<!-- learning-block: present-simple-check-1 -->

<!-- learning-block: present-simple-check-2 -->

<!-- learning-block: present-simple-check-3 -->

**Câu 4. Sửa lỗi trong câu sau, viết ra giấy trước rồi mới đọc đáp án.**

*He don't like spicy food, but his wife love it.*

Đáp án: *He **doesn't** like spicy food, but his wife **loves** it.* He đi với doesn't; his wife là ngôi thứ ba số ít nên love thêm -s.
