---
title: Missing Subjects — Lỗi thiếu chủ ngữ
slug: missing-subjects
category: error-clinic
summary: 'Tiếng Việt hay lược chủ ngữ khi ngữ cảnh đã rõ, nên người Việt dễ viết câu tiếng Anh thiếu chủ ngữ. Bài phân tích bốn kiểu hay gặp: bỏ chủ ngữ do dịch thẳng, mệnh đề phụ thiếu chủ ngữ, vế sau mất chủ ngữ và bỏ chủ ngữ giả it, kèm cách nhận ra và sửa.'
level: beginner
tags:
- error-clinic
- missing-subjects
- sentence-structure
- grammar
- beginner
- ielts
- speaking
- writing
- vietnamese-learners
prerequisites:
- sentence-elements
- simple-sentence
related_pages:
- sentence-fragments
- missing-main-verbs
- double-subject-errors
- simple-sentence
compare_with:
- sentence-fragments
- double-subject-errors
order: 15
status: complete
last_updated: 2026-12-06
difficulty: beginner
band_relevance:
- '5.0'
- '6.0'
common_error_tags:
- omitted_subject
speaking_relevance: high
writing_relevance: high
next_articles:
- sentence-fragments
- missing-main-verbs
- double-subject-errors
pathways:
- grammar-for-beginners
- fix-common-mistakes
anchors:
  - id: missing-subjects.overview
    location: '## Tóm tắt'
    type: overview
  - id: missing-subjects.common-mistake.implicit-subject-vietnamese
    location: '## Bỏ chủ ngữ do dịch thẳng từ tiếng Việt'
    type: pitfall
  - id: missing-subjects.common-mistake.subordinate-clause-no-subject
    location: '## Mệnh đề phụ thiếu chủ ngữ riêng'
    type: pitfall
  - id: missing-subjects.common-mistake.lost-subject-second-clause
    location: '## Câu dài mất chủ ngữ ở vế sau'
    type: pitfall
  - id: missing-subjects.common-mistake.missing-dummy-it
    location: '## Bỏ chủ ngữ giả it'
    type: pitfall
learning_blocks:
  - id: missing-subjects-fig-translate
    type: figure
    figure: role-translation
    title: Chủ ngữ tiếng Việt lược được, tiếng Anh phải nói ra
    caption_vi: người nghe tiếng Việt tự hiểu ai đi học muộn; câu tiếng Anh phải có I
    alt_vi: Câu tiếng Việt Hôm qua đi học muộn được đặt cạnh câu tiếng Anh I was late for school yesterday. Chủ ngữ I không có trong câu tiếng Việt vì được lược đi; was late for school ứng với đi học muộn; yesterday ứng với hôm qua.
    lang: en
    rows:
      - role: S
        en: I
        vi: (lược đi)
      - role: V
        en: was late for school
        vi: đi học muộn
      - role: A
        en: yesterday
        vi: hôm qua
  - id: missing-subjects-fig-errors
    type: figure
    figure: error-pair
    title: Ba câu thiếu chủ ngữ hay gặp
    alt_vi: Ba cặp câu sai và đúng. Is important to save water sửa thành It is important to save water. Although studied hard, she failed sửa thành Although she studied hard, she failed. I enjoy travelling because makes me relaxed sửa thành I enjoy travelling because it makes me relaxed.
    lang: en
    pairs:
      - wrong:
          error: "Is important"
          after: "to save water."
        right:
          fix: "It is important"
          after: "to save water."
        reason_vi: Cần chủ ngữ giả it trước is.
      - wrong:
          before: "Although"
          error: "studied hard,"
          after: "she failed the test."
        right:
          before: "Although"
          fix: "she studied hard,"
          after: "she failed the test."
        reason_vi: Mệnh đề sau although cần chủ ngữ riêng.
      - wrong:
          before: "I enjoy travelling because"
          error: "makes me relaxed."
        right:
          before: "I enjoy travelling because"
          fix: "it makes me relaxed."
        reason_vi: Mệnh đề sau because cần chủ ngữ; it chỉ việc đi du lịch.
  - id: missing-subjects-check-1
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 1
    title: Chủ ngữ giả
    prompt: ___ takes a long time to become fluent in a new language.
    options:
      - text: It
        feedback: Đúng. It là chủ ngữ giả; chủ ngữ thật là to become fluent ở cuối câu.
      - text: (không điền gì)
        feedback: Chưa đúng. Câu bắt đầu bằng động từ takes thì thiếu chủ ngữ.
      - text: This
        feedback: Chưa đúng. This cần chỉ một thứ cụ thể đã nhắc trước; cấu trúc takes ... to V dùng it.
    correct_index: 0
    kp_anchor: missing-subjects.common-mistake.missing-dummy-it
  - id: missing-subjects-check-2
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 2
    title: Mệnh đề phụ
    prompt: Câu nào đúng?
    options:
      - text: When arrived at the station, the train had left.
        feedback: Chưa đúng. Mệnh đề when thiếu chủ ngữ; người đọc không biết ai đến ga.
      - text: When I arrived at the station, the train had left.
        feedback: Đúng. Mệnh đề when có chủ ngữ I riêng.
      - text: When arrived I at the station, the train had left.
        feedback: Chưa đúng. Chủ ngữ phải đứng trước động từ arrived.
    correct_index: 1
    kp_anchor: missing-subjects.common-mistake.subordinate-clause-no-subject
  - id: missing-subjects-check-3
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 3
    title: Dịch thẳng
    prompt: Cách nói đúng của "Cần đầu tư nhiều hơn cho giáo dục" trong bài viết là?
    options:
      - text: Need to invest more in education.
        feedback: Chưa đúng. Câu bắt đầu bằng động từ, thiếu chủ ngữ.
      - text: The government needs to invest more in education.
        feedback: Đúng. Câu nói rõ ai cần đầu tư.
    correct_index: 1
    kp_anchor: missing-subjects.common-mistake.implicit-subject-vietnamese
---

<!-- anchor: missing-subjects.overview -->
## Tóm tắt

Đọc bài này khi câu tiếng Anh của bạn bắt đầu bằng động từ, như *Is very important...* hay *Need to...*. Tiếng Việt lược chủ ngữ khi ngữ cảnh đã rõ; câu tiếng Anh chia thì thì cần chủ ngữ, trừ vài trường hợp có quy tắc riêng.

| Kiểu lỗi | Câu sai | Câu đúng |
|----------|---------|----------|
| Dịch thẳng từ tiếng Việt | *Is very important to study hard.* | ***It** is very important to study hard.* |
| Mệnh đề phụ thiếu chủ ngữ | *Although studied hard, didn't pass.* | *Although **she** studied hard, **she** didn't pass.* |
| Vế sau mất chủ ngữ | *He gave a speech, was very inspiring.* | *He gave a speech **that** was very inspiring.* |

## Tại sao người Việt hay bỏ chủ ngữ?

Trong tiếng Việt, câu "Hôm qua đi học muộn" là bình thường: người nghe tự hiểu ai đi. Tiếng Anh không cho lược như vậy trong câu viết.

<!-- learning-block: missing-subjects-fig-translate -->

Có ba trường hợp tiếng Anh được phép không viết chủ ngữ:

- Câu mệnh lệnh: *Close the door, please.*
- Hai vị ngữ dùng chung một chủ ngữ, nối bằng *and, but, or*: *She cooked dinner **and** washed the dishes.*
- Hội thoại thân mật, khi người nghe tự hiểu: *Sounds good.* / *Seems like it's going to rain.* Trong bài viết và khi thi nói, hãy nói đủ chủ ngữ.

<!-- anchor: missing-subjects.common-mistake.implicit-subject-vietnamese -->
## Bỏ chủ ngữ do dịch thẳng từ tiếng Việt

| Thiếu chủ ngữ | Câu đúng |
|---------------|----------|
| *Learned English for five years.* | ***I** have learned English for five years.* |
| *Was surprised when heard the news.* | ***She** was surprised when **she** heard the news.* |
| *Have many advantages and disadvantages.* | ***This approach** has many advantages and disadvantages.* |
| *Need to invest more in education.* | ***The government** needs to invest more in education.* |

Mẹo kiểm: câu trần thuật bắt đầu bằng động từ (*Is, Was, Have, Need...*) mà không phải câu mệnh lệnh là câu thiếu chủ ngữ.

<!-- anchor: missing-subjects.common-mistake.subordinate-clause-no-subject -->
## Mệnh đề phụ thiếu chủ ngữ riêng

Trong câu phức, mệnh đề sau *although, because, when, if* cần chủ ngữ của riêng nó.

| Sai | Đúng |
|-----|------|
| *When arrived, everyone clapped.* | *When **he** arrived, everyone clapped.* |
| *Because worked very hard, got promoted.* | *Because **he** worked very hard, **he** got promoted.* |
| *If study every day, will improve fast.* | *If **you** study every day, **you** will improve fast.* |

Khi hai mệnh đề cùng chủ ngữ, bạn có thể rút gọn mệnh đề phụ: *After **finishing** work, she went to the gym.* Lúc đó chủ ngữ của mệnh đề chính phải đúng là người làm việc ở cụm rút gọn (xem [Dangling Modifiers](/grammar/error-clinic/dangling-modifiers)). Nếu chưa chắc, cứ viết đủ chủ ngữ cho mỗi mệnh đề.

<!-- anchor: missing-subjects.common-mistake.lost-subject-second-clause -->
## Câu dài mất chủ ngữ ở vế sau

Khi câu có nhiều vế, người học hay quên chủ ngữ cho vế sau, nhất là sau dấu phẩy.

| Sai | Đúng |
|-----|------|
| *The teacher gave us a quiz, was very difficult.* | *The teacher gave us a quiz **that** was very difficult.* / *... a quiz. **It** was very difficult.* |
| *He studied economics, helped him get a good job.* | *He studied economics, **which** helped him get a good job.* |

Một kiểu khác không sai ngữ pháp nhưng hiểu lệch nghĩa:

- **Mơ hồ:** *The company launched a new phone and was a great success.* (hiểu thành "công ty là một thành công lớn")
- **Rõ hơn:** *The company launched a new phone, and **the phone** was a great success.*

Khi vế sau nói về chủ thể khác, phải viết rõ chủ ngữ mới.

<!-- anchor: missing-subjects.common-mistake.missing-dummy-it -->
## Bỏ chủ ngữ giả it

Tiếng Anh dùng **it** làm chủ ngữ giả khi nói về thời tiết, thời gian, khoảng cách, và khi chủ ngữ thật là cụm to V hay mệnh đề that đặt ở cuối câu. Tiếng Việt không có từ tương ứng ("Đang mưa", "Khó học ngữ pháp"), nên người Việt hay bỏ it.

| Bỏ it | Thêm it |
|-------|---------|
| *Is raining outside.* | ***It** is raining outside.* |
| *Is difficult to learn grammar.* | ***It** is difficult to learn grammar.* |
| *Takes a long time to become fluent.* | ***It** takes a long time to become fluent.* |
| *Is clear that more action is needed.* | ***It** is clear that more action is needed.* |

## Lỗi người Việt hay gặp

### Lỗi 1: Mở câu bằng Is, Are, Was

- **Sai:** *Is important that governments take action.*
- **Đúng:** ***It** is important that governments take action.*
- **Vì sao:** Chủ ngữ thật là mệnh đề *that...* ở cuối; đầu câu cần chủ ngữ giả it.

### Lỗi 2: Câu chủ đề thiếu chủ ngữ

- **Sai:** *Has many advantages.*
- **Đúng:** ***Working from home** has many advantages.*
- **Vì sao:** Câu chủ đề phải nói rõ đang bàn về cái gì.

### Lỗi 3: Câu điều kiện thiếu chủ ngữ ở cả hai vế

- **Sai:** *If invest in education, will see results in the future.*
- **Đúng:** *If **governments** invest in education, **they** will see results in the future.*
- **Vì sao:** Cả mệnh đề if và mệnh đề chính đều cần chủ ngữ.

### Lỗi 4: Mệnh đề because thiếu chủ ngữ khi nói

- **Sai:** *I really enjoy travelling because makes me feel relaxed.*
- **Đúng:** *I really enjoy travelling because **it** makes me feel relaxed.*
- **Vì sao:** Sau because là một mệnh đề mới; it chỉ việc đi du lịch.

<!-- learning-block: missing-subjects-fig-errors -->

## Dùng trong IELTS

### Speaking Part 1

Khi trả lời nhanh, hãy giữ chủ ngữ ở đầu mỗi câu:

- ***I** live in a small town. **It**'s quite peaceful.*
- ***The main reason** is that **it**'s close to my family.*

### Writing Task 2

Soát kỹ câu bắt đầu bằng *Is, Has, Need* và các mệnh đề sau *because, although, if*:

- ***It** is widely believed that...*
- ***This** means that...*
- ***Technology** has changed the way **we** communicate.*

## Tự kiểm tra

<!-- learning-block: missing-subjects-check-1 -->

<!-- learning-block: missing-subjects-check-2 -->

<!-- learning-block: missing-subjects-check-3 -->

**Câu 4. Thêm chủ ngữ cho ba câu sau, viết ra giấy trước rồi mới đọc đáp án.**

1. *Is very challenging to find a work-life balance.*
2. *Although worked hard, couldn't finish on time.*
3. *Was raining heavily, so decided to stay home.*

Đáp án: 1. ***It** is very challenging to find a work-life balance.* 2. *Although **he** worked hard, **he** couldn't finish on time.* 3. ***It** was raining heavily, so **I** decided to stay home.* Câu 1 và 3 cần chủ ngữ giả it; mọi mệnh đề sau although và so cũng cần chủ ngữ riêng.

## Tóm tắt nhanh

- Mệnh đề chia thì cần chủ ngữ. Ngoại lệ: câu mệnh lệnh, vị ngữ dùng chung chủ ngữ sau *and, but, or*, và lối lược thân mật trong hội thoại.
- Câu trần thuật bắt đầu bằng động từ mà không phải mệnh lệnh thì thiếu chủ ngữ.
- Mệnh đề sau *although, because, when, if* cần chủ ngữ riêng.
- Vế sau nói về chủ thể khác thì viết chủ ngữ mới.
- Thời tiết, thời gian và cấu trúc *It is + tính từ + to V* cần chủ ngữ giả it.
