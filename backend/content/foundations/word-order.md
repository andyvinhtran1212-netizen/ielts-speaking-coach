---
title: Word Order — Trật tự từ trong câu tiếng Anh
slug: word-order
category: foundations
summary: 'Tiếng Anh giữ trật tự từ chặt hơn tiếng Việt: chủ ngữ, động từ, tân ngữ đi liền nhau; tính từ đứng trước danh từ; trạng từ tần suất đứng trước động từ thường; câu hỏi Yes/No và câu hỏi Wh (khi từ hỏi không làm chủ ngữ) đưa trợ động từ lên trước chủ ngữ. Bài chỉ ra các chỗ người Việt hay đặt sai khi nói nhanh trong Speaking.'
level: beginner
tags:
- foundations
- word-order
- beginner
- ielts
- grammar-basics
- syntax
- adjectives
- adverbs
- vietnamese-pitfall
- foundational
prerequisites:
- parts-of-speech
- sentence-elements
related_pages:
- sentence-elements
- adjectives
- adverbs
- simple-sentence
compare_with: []
order: 6
status: complete
last_updated: 2026-12-06
difficulty: beginner
band_relevance:
- '5.0'
- '6.0'
common_error_tags:
- word_order_error
speaking_relevance: high
writing_relevance: high
next_articles:
- sentence-elements
- adjectives
- adverbs
pathways:
- grammar-for-beginners
anchors:
  - id: word-order.overview
    location: '## Tóm tắt'
    type: overview
  - id: word-order.svo.basic
    location: '## Quy tắc cốt lõi: S-V-O'
    type: structure
  - id: word-order.adjective-placement.attributive-vs-predicative
    location: '### Lỗi 1: Đặt tính từ sau danh từ'
    type: pitfall
  - id: word-order.adjective-order.opinion-size-colour
    location: '## Thứ tự khi có nhiều tính từ'
    type: structure
  - id: word-order.adverb-placement
    location: '## Vị trí của trạng từ'
    type: section
  - id: word-order.question-inversion
    location: '## Câu hỏi: đưa trợ động từ lên trước'
    type: section
  - id: word-order.questions.inversion-rule
    location: '### Câu hỏi Yes/No'
    type: section
learning_blocks:
  - id: word-order-fig-svo
    type: figure
    figure: sentence-anatomy
    title: Khung câu cơ bản
    caption_vi: động từ và tân ngữ đi liền nhau; nơi chốn thường đứng trước thời gian
    alt_vi: Câu She usually reads the newspaper at home in the morning được tách thành từng phần. She là chủ ngữ, usually là trạng từ tần suất đứng trước động từ, reads là động từ, the newspaper là tân ngữ đứng ngay sau động từ, at home chỉ nơi chốn, in the morning chỉ thời gian.
    lang: en
    rows:
      - formula: S + (tần suất) + V + O + nơi chốn + thời gian
        parts:
          - text: She
            role: S
          - text: usually
            role: A
            label_vi: tần suất
            optional: true
          - text: reads
            role: V
          - text: the newspaper
            role: O
          - text: at home
            role: A
            label_vi: nơi chốn
            optional: true
          - text: in the morning
            role: A
            label_vi: thời gian
            optional: true
  - id: word-order-fig-errors
    type: figure
    figure: error-pair
    title: Ba lỗi trật tự hay gặp khi nói
    alt_vi: Ba cặp câu sai và đúng. I bought a car red sửa thành I bought a red car. I drink always coffee sửa thành I always drink coffee. Where you live sửa thành Where do you live.
    lang: en
    pairs:
      - wrong:
          before: "I bought"
          error: "a car red."
        right:
          before: "I bought"
          fix: "a red car."
        reason_vi: Tính từ đứng trước danh từ.
      - wrong:
          before: "I"
          error: "drink always"
          after: "coffee."
        right:
          before: "I"
          fix: "always drink"
          after: "coffee."
        reason_vi: Trạng từ tần suất đứng trước động từ thường.
      - wrong:
          error: "Where you live?"
        right:
          fix: "Where do you live?"
        reason_vi: Với câu hỏi Wh mà từ để hỏi không làm chủ ngữ (như câu where này), cần trợ động từ đứng trước chủ ngữ.
  - id: word-order-check-1
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 1
    title: Vị trí của never
    prompt: Which sentence is correct?
    options:
      - text: He goes never to the gym.
        feedback: Chưa đúng. Never không đứng sau động từ thường.
      - text: He never goes to the gym.
        feedback: Đúng. Trạng từ tần suất đứng trước động từ thường goes.
      - text: Never he goes to the gym.
        feedback: Chưa đúng. Đưa never lên đầu câu thì phải đảo ngữ (Never does he go), và cách này chỉ dùng khi nhấn mạnh trong văn trang trọng.
    correct_index: 1
    kp_anchor: word-order.adverb-placement
  - id: word-order-check-2
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 2
    title: Thứ tự tính từ
    prompt: She bought a ___ ring at the market.
    options:
      - text: silver beautiful old
        feedback: Chưa đúng. Chất liệu (silver) đứng sát danh từ, không đứng đầu.
      - text: old beautiful silver
        feedback: Chưa đúng. Tính từ đánh giá (beautiful) thường đứng trước tuổi (old).
      - text: beautiful old silver
        feedback: Đúng. Đánh giá, tuổi, chất liệu, rồi danh từ.
    correct_index: 2
    kp_anchor: word-order.adjective-order.opinion-size-colour
  - id: word-order-check-3
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 3
    title: Câu hỏi lồng
    prompt: "Excuse me, could you tell me ___?"
    options:
      - text: where is the station
        feedback: Chưa đúng. Trong câu hỏi lồng sau could you tell me, phần sau giữ trật tự câu kể.
      - text: where the station is
        feedback: Đúng. Chủ ngữ the station đứng trước động từ is, vì câu hỏi đã nằm ở could you.
      - text: where does the station
        feedback: Chưa đúng. Câu này thiếu động từ chính và không cần does.
    correct_index: 1
    kp_anchor: word-order.question-inversion
---

<!-- anchor: word-order.overview -->
## Tóm tắt

Đọc bài này khi bạn biết đủ từ nhưng xếp câu theo thói quen tiếng Việt và nghe lạ. Tiếng Việt cho phép "Tôi hôm nay đi học" lẫn "Hôm nay tôi đi học". Tiếng Anh chặt hơn: *Today I'm going to school* tự nhiên, còn *I today am going to school* thì không.

Có hai loại lỗi trật tự. Có chỗ **sai** ngữ pháp (*I drink always coffee*). Có chỗ chỉ **kém tự nhiên**: đúng ngữ pháp nhưng ít dùng, hoặc chỉ dùng khi muốn nhấn mạnh.

<!-- anchor: word-order.svo.basic -->
## Quy tắc cốt lõi: S-V-O

```
Chủ ngữ → Động từ → Tân ngữ / Bổ ngữ → (Nơi chốn) → (Thời gian)
```

- *She **eats** rice every day.*
- *Every day, she eats rice.* (thời gian có thể lên đầu câu)

Động từ và tân ngữ đi liền nhau, không chen trạng từ vào giữa.

Khi có cả nơi chốn và thời gian, thứ tự thường gặp là nơi chốn trước: *I studied **at the library yesterday**.* Đảo lại (*I studied yesterday at the library*) vẫn đúng, chỉ là ít gặp hơn hoặc dùng khi muốn nhấn phần cuối câu.

<!-- learning-block: word-order-fig-svo -->

<!-- anchor: word-order.adjective-order.opinion-size-colour -->
## Thứ tự khi có nhiều tính từ

Tính từ đứng **trước** danh từ. Khi có từ hai tính từ trở lên, thứ tự thường gặp:

```
Đánh giá → Kích thước → Tuổi → Hình dạng → Màu → Nguồn gốc → Chất liệu → Mục đích → DANH TỪ
```

| Hai tính từ | Thứ tự | Ví dụ |
|---|---|---|
| Đánh giá + mô tả | đánh giá trước | *a lovely red dress* |
| Kích thước + màu | kích thước trước | *a big black car* |
| Kích thước + tuổi | kích thước trước | *a small old town* |
| Màu + nguồn gốc | màu trước | *a black Italian bag* |

Mẹo nhớ nhanh: đánh giá và kích thước đứng đầu; nguồn gốc, chất liệu, mục đích đứng sát danh từ. Khi nói, hiếm khi cần quá ba tính từ.

Một số trường hợp tính từ đứng sau danh từ là bình thường: sau *something, anything, nothing* (*something useful*), và sau động từ nối (*The car is red.* / *The dress looks beautiful.*).

<!-- anchor: word-order.adverb-placement -->
## Vị trí của trạng từ

### Trạng từ tần suất

always, usually, often, sometimes, rarely, never:

- **Trước động từ thường:** *I **usually** drink coffee.*
- **Sau be:** *She **is always** late.*
- **Giữa trợ động từ và động từ chính:** *I **have never** been to Japan.* / *You **can always** ask me.*

*She always is late* cũng gặp khi người nói muốn nhấn mạnh, nhưng trật tự thường dùng là *She is always late*.

### Trạng từ cách thức

well, badly, quickly, carefully thường đứng sau động từ, hoặc sau tân ngữ nếu có:

- *She speaks English **fluently**.*
- *He drove the car **carefully**.*

Lưu ý nghĩa: *She explained it **clearly**.* là giải thích rõ ràng (cách thức). *She **clearly** didn't understand.* là rõ ràng là cô ấy không hiểu (nhận định).

<!-- anchor: word-order.question-inversion -->
## Câu hỏi: đưa trợ động từ lên trước

<!-- anchor: word-order.questions.inversion-rule -->
### Câu hỏi Yes/No

```
Trợ động từ + Chủ ngữ + Động từ chính...?
```

- ***Are** you a student?*
- ***Does** she live here?*
- ***Can** you help me?*

Câu giữ trật tự câu kể như *You're a student?* chỉ dùng khi hỏi lại vì ngạc nhiên hoặc để xác nhận; câu hỏi bình thường cần đảo.

### Câu hỏi Wh

```
Từ để hỏi + Trợ động từ + Chủ ngữ + Động từ chính?
```

- ***Where do** you live?*
- ***What does** he want?*

Khi từ để hỏi chính là chủ ngữ thì không thêm do: *Who called you?* (ai gọi) khác *Who did you call?* (bạn gọi ai).

### Câu hỏi lồng

Khi câu hỏi nằm sau *Could you tell me, I wonder, Do you know*, phần sau giữ trật tự câu kể: *Could you tell me **where the station is**?*

## Lỗi người Việt hay gặp

<!-- learning-block: word-order-fig-errors -->

<!-- anchor: word-order.adjective-placement.attributive-vs-predicative -->
### Lỗi 1: Đặt tính từ sau danh từ

- **Sai:** *I bought a car red.* / *I have a bag brown and big.*
- **Đúng:** *I bought a **red car**.* / *I have a **big brown bag**.*
- **Vì sao:** Tiếng Việt nói "xe đỏ", "túi nâu to"; tiếng Anh đặt tính từ trước danh từ.

### Lỗi 2: Đặt trạng từ tần suất sau động từ thường

- **Sai:** *I drink always coffee.* / *He goes never to the gym.*
- **Đúng:** *I **always drink** coffee.* / *He **never goes** to the gym.*
- **Vì sao:** Trạng từ tần suất đứng trước động từ thường.

### Lỗi 3: Chen trạng từ giữa động từ và tân ngữ

- **Sai:** *She speaks very well English.* / *I like very much this song.*
- **Đúng:** *She speaks **English very well**.* / *I like **this song very much**.*
- **Vì sao:** Tân ngữ đứng ngay sau động từ; trạng từ đứng sau tân ngữ.

### Lỗi 4: Không dùng trợ động từ trong câu hỏi

- **Sai:** *Where you live?* / *What she wants?*
- **Đúng:** *Where **do you** live?* / *What **does she** want?*
- **Vì sao:** Câu hỏi Wh (khi từ để hỏi không phải chủ ngữ) cần trợ động từ đứng trước chủ ngữ.

### Lỗi 5: Đảo ngữ trong câu hỏi lồng

- **Sai:** *Can you tell me where is the post office?*
- **Đúng:** *Can you tell me **where the post office is**?*
- **Vì sao:** Câu hỏi đã nằm ở *Can you tell me*; phần sau trở về trật tự câu kể.

## Dùng trong IELTS

### Speaking Part 1 · nói về thói quen

- *I **usually spend** my weekends at coffee shops near my house.*
- *I'm **always looking** for ways to improve my English.*
- *I **don't often** cook, but I **really enjoy** it when I do.*

### Speaking · hỏi lại giám khảo

- ***Could you** repeat the question, please?*
- *Sorry, **could you** tell me **what** "commute" **means**?*

### Writing · câu dài vẫn giữ khung

- *Many students **rarely** read books **outside school**.*
- Trước khi thêm chi tiết, kiểm tra: chủ ngữ, động từ, tân ngữ đã đứng đúng chỗ chưa.

## Tự kiểm tra

<!-- learning-block: word-order-check-1 -->

<!-- learning-block: word-order-check-2 -->

<!-- learning-block: word-order-check-3 -->

**Câu 4. Sắp xếp thành câu đúng, viết ra giấy trước rồi mới đọc đáp án.**

1. *always / she / breakfast / eats / at home*
2. *yesterday / the park / in / played / they / football*
3. *the newspaper / she / every morning / reads*

Đáp án: 1. *She always eats breakfast at home.* 2. *They played football in the park yesterday.* 3. *She reads the newspaper every morning.*

## Tóm tắt nhanh

- Khung: chủ ngữ, động từ, tân ngữ; rồi nơi chốn, thời gian.
- Tính từ đứng trước danh từ; đánh giá và kích thước trước, chất liệu sát danh từ.
- Trạng từ tần suất: trước động từ thường, sau be, sau trợ động từ.
- Không chen trạng từ giữa động từ và tân ngữ.
- Câu hỏi: Yes/No và Wh (khi từ hỏi không làm chủ ngữ) đưa trợ động từ lên trước chủ ngữ; nếu từ hỏi là chủ ngữ (*Who called you?*) hoặc là câu hỏi lồng, giữ trật tự câu kể.
