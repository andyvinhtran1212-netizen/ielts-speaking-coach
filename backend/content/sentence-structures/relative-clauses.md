---
title: Relative Clauses — Mệnh đề quan hệ
slug: relative-clauses
category: sentence-structures
summary: 'Đọc bài này khi bạn muốn gộp câu ngắn thành câu phức mượt mà bằng who, which, that, whose, where, when và phân biệt đúng mệnh đề xác định với không xác định có dấu phẩy.'
level: intermediate
tags:
- sentence-structures
- relative-clauses
- intermediate
- ielts
- grammar
- clauses
- who
- which
- that
- whose
prerequisites:
- parts-of-speech
- sentence-elements
- pronouns
- complex-sentence
related_pages:
- pronouns
- complex-sentence
- sentence-elements
- conjunctions
compare_with:
- complex-sentence
order: 4
status: complete
last_updated: 2026-12-10
difficulty: intermediate
band_relevance:
- '6.0'
- '6.5'
- '7.0'
common_error_tags:
- no_complex_sentences
speaking_relevance: high
writing_relevance: high
next_articles:
- pronouns
- complex-sentence
- sentence-elements
pathways:
- grammar-for-ielts-speaking
- grammar-for-ielts-writing
- band-6-to-7
anchors:
  - id: relative-clauses.overview
    location: '## Tóm tắt'
    type: overview
  - id: relative-clauses.who-which-that
    location: '## Đại từ và trạng từ quan hệ'
    type: section
  - id: relative-clauses.defining-vs-non-defining
    location: '### Cách chọn nhanh Defining hay Non-defining'
    type: concept
  - id: relative-clauses.defining.no-commas
    location: '## Mệnh đề quan hệ xác định (Defining)'
    type: structure
  - id: relative-clauses.non-defining.comma-rule
    location: '## Mệnh đề quan hệ không xác định (Non-defining)'
    type: structure
  - id: relative-clauses.common-mistake.which-vs-that
    location: '### Lỗi 1: Dùng that hoặc nhầm đại từ trong mệnh đề quan hệ'
    type: pitfall
  - id: relative-clauses.compare-with.complex-sentence
    location: '## Tóm tắt nhanh'
    type: compare-with
learning_blocks:
  - id: relative-clause-reference
    type: visual
    variant: decision-tree
    eyebrow: Reference map
    title: Chọn relative pronoun từ danh từ được mô tả
    items:
      - label: Người
        value: who · that
      - label: Vật hoặc ý
        value: which · that
      - label: Sở hữu
        value: whose
      - label: Nơi hoặc thời gian
        value: where · when
        note: non-defining clause cần dấu phẩy và không dùng that
  - id: relative-noun-phrase-fig
    type: figure
    figure: noun-phrase
    title: Mệnh đề quan hệ đứng sau danh từ chính để xác định nghĩa
    caption_vi: who đóng vai trò chủ ngữ trong mệnh đề quan hệ who won the prize bổ nghĩa cho danh từ chính student.
    alt_vi: Danh từ chính student đứng sau mạo từ The và được mở rộng bởi mệnh đề quan hệ who won the prize trước động từ is from my class.
    lang: en
    before:
      - text: The
        label_vi: mạo từ xác định
    head: student
    after:
      - text: who won the prize
        n: 1
    verb:
      text: is from my class
      note_vi: động từ chính chia theo student
  - id: relative-clause-levels-fig
    type: figure
    figure: clause-levels
    title: Tách mệnh đề chính và mệnh đề quan hệ không xác định
    alt_vi: Câu gồm mệnh đề chính My sister is visiting next week ở tầng 1 và mệnh đề quan hệ bổ sung who lives in London ở tầng 2.
    lang: en
    sentence: "My sister, who lives in London, is visiting next week."
    levels:
      - level: 1
        parts:
          - text: My sister
            role: S
          - text: is visiting
            role: V
          - text: next week
            role: A
        note_vi: "mệnh đề chính vẫn trọn nghĩa khi bỏ phần giữa hai dấu phẩy"
      - level: 2
        parts:
          - text: who
            role: S
          - text: lives
            role: V
          - text: in London
            role: A
        note_vi: "mệnh đề quan hệ không xác định (non-defining), bắt buộc có dấu phẩy"
  - id: relative-clauses-check-1
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 1
    title: Quy tắc dấu phẩy và that
    prompt: "Chọn câu viết đúng ngữ pháp:"
    options:
      - text: My brother, that lives in Da Nang, works as an architect.
        feedback: Sai. Mệnh đề quan hệ không xác định (có dấu phẩy) không được dùng "that".
      - text: My brother, who lives in Da Nang, works as an architect.
        feedback: Đúng. Mệnh đề bổ sung thông tin có dấu phẩy ở hai đầu và dùng "who" cho người.
      - text: My brother, lives in Da Nang, works as an architect.
        feedback: Sai. Trong mệnh đề không xác định, không được lược bỏ đại từ quan hệ "who".
    correct_index: 1
    kp_anchor: relative-clauses.non-defining.comma-rule
  - id: relative-clauses-check-2
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 2
    title: Tránh lặp đại từ và chọn đúng từ nối
    prompt: "The company ___ new battery technology won an award is expanding rapidly."
    options:
      - text: which
        feedback: Sai. Phía sau là danh từ "new battery technology" thuộc sở hữu của "the company", nên cần "whose".
      - text: whose
        feedback: Đúng. "Whose" chỉ quan hệ sở hữu cho cả người lẫn vật hoặc tổ chức.
      - text: who
        feedback: Sai. "Who" không mang nghĩa sở hữu trước danh từ.
    correct_index: 1
    kp_anchor: relative-clauses.common-mistake.which-vs-that
  - id: relative-clauses-check-3
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 3
    title: Mệnh đề quan hệ bình luận cả câu
    prompt: "Public transport fares dropped by 20%, ___ encouraged more commuters to leave their cars at home."
    options:
      - text: that
        feedback: Sai. Khi bình luận về cả mệnh đề đứng trước sau dấu phẩy, luôn dùng "which", không dùng "that".
      - text: what
        feedback: Sai. "What" không đứng sau dấu phẩy để nối như đại từ quan hệ ở đây.
      - text: which
        feedback: Đúng. Mệnh đề không xác định bắt đầu bằng ", which" thay cho toàn bộ sự việc ở vế trước.
    correct_index: 2
    kp_anchor: relative-clauses.who-which-that
---

<!-- anchor: relative-clauses.overview -->
## Tóm tắt

Đọc bài này khi bạn hay viết câu đơn rời rạc hoặc lúng túng giữa *who, which, that, whose* và dấu phẩy. Mệnh đề quan hệ bổ nghĩa cho danh từ đứng trước (hoặc dùng *, which* bình luận cả mệnh đề trước), giúp bài IELTS đạt độ đa dạng ngữ pháp cao hơn.

<!-- learning-block: relative-clause-reference -->

<!-- anchor: relative-clauses.who-which-that -->
## Đại từ và trạng từ quan hệ

| Từ nối | Thay cho | Vai trò trong mệnh đề | Ví dụ |
|--------|----------|-----------------------|-------|
| **who** | Người | Chủ ngữ (hoặc tân ngữ) | *The woman **who** called you is my mentor.* |
| **whom** | Người | Tân ngữ (trang trọng) | *The researcher **whom** we interviewed agreed.* |
| **which** | Vật, sự việc | Chủ ngữ hoặc tân ngữ | *The report **which** she wrote was clear.* |
| **that** | Người hoặc vật | Chủ ngữ hoặc tân ngữ (chỉ Defining) | *The course **that** I took helped a lot.* |
| **whose** | Sở hữu (người/vật) | Đứng trước danh từ | *The city **whose** air is clean attracts residents.* |
| **where** | Nơi chốn | Thay *in/at which* | *This is the library **where** I study.* |
| **when** | Thời gian | Thay *on/in which* | *I remember the year **when** we moved.* |
| **why** | Lý do | Sau *the reason* | *That is the reason **why** costs rose.* |

<!-- anchor: relative-clauses.defining-vs-non-defining -->
### Cách chọn nhanh Defining hay Non-defining

Hãy thử che mệnh đề quan hệ đi và hỏi người nghe có biết rõ bạn đang nói tới đối tượng nào không:

- **Không rõ nếu bỏ đi:** đó là **Defining** (xác định), **không dùng dấu phẩy**, dùng được *who, which, that*: *The book **that I borrowed** is useful.*
- **Đã rõ dù bỏ đi:** đó là **Non-defining** (không xác định, chỉ thêm thông tin phụ), **bắt buộc có dấu phẩy**, dùng *who, whom, which, whose, where, when*, **không dùng *that***: *My sister, **who lives in London**, is visiting next week.*

<!-- anchor: relative-clauses.defining.no-commas -->
## Mệnh đề quan hệ xác định (Defining)

Mệnh đề xác định nêu thông tin cần thiết để phân biệt danh từ đang nói với các đối tượng khác cùng loại, nên **không có dấu phẩy**:

- *Students **who practise daily** make faster progress.*
- *I want to visit the museum **that opened last month**.*

Bạn có thể **lược bỏ** *who, which, that* khi từ đó đóng vai trò **tân ngữ**, nhưng **không được bỏ** khi nó là **chủ ngữ**:

- *The article **(that/which)** I read yesterday was insightful.* (tân ngữ, bỏ được)
- *The article **that** explains conditionals is helpful.* (chủ ngữ của *explains*, không bỏ được)

Xem vị trí mệnh đề quan hệ nằm ngay trong cụm danh từ chủ ngữ ở [Hình 1](#fig-1).

<!-- learning-block: relative-noun-phrase-fig -->

<!-- anchor: relative-clauses.non-defining.comma-rule -->
## Mệnh đề quan hệ không xác định (Non-defining)

Mệnh đề không xác định bổ sung thông tin phụ cho một danh từ đã xác định sẵn (tên riêng, *my mother*, hoặc vật duy nhất trong ngữ cảnh), nên **phải tách bằng dấu phẩy**:

- *Hanoi, **which is the capital of Vietnam**, has a rich history.*
- *My sister, **who lives in London**, is visiting next week.*

Ba quy tắc bắt buộc với loại này: luôn tách bằng dấu phẩy (**hai dấu phẩy** khi nằm giữa câu, **một dấu phẩy đứng trước** khi nằm cuối câu), **không dùng *that***, và **không lược bỏ** đại từ quan hệ dù nó làm tân ngữ. Bạn cũng có thể dùng *, which* để bình luận về **cả mệnh đề trước**: *She passed every module, **which** surprised her tutor.* Xem cấu trúc hai tầng khi tách phần bổ sung thông tin ở [Hình 2](#fig-2).

<!-- learning-block: relative-clause-levels-fig -->

## Rút gọn mệnh đề quan hệ

Khi *who, which, that* là **chủ ngữ** trong mệnh đề xác định, bạn có thể rút gọn để câu gọn hơn:

- **Chủ động thành V-ing:** *Students **who want** to improve...* -> *Students **wanting** to improve...*
- **Bị động thành V3:** *The report **which was published** last year...* -> *The report **published** last year...*

Không rút gọn tùy tiện khi mệnh đề không có động từ hành động hay bị động phù hợp (ví dụ *the people who were ill* không rút thành *the people ill*).

## Lỗi người Việt hay gặp

<!-- anchor: relative-clauses.common-mistake.which-vs-that -->
### Lỗi 1: Dùng that hoặc nhầm đại từ trong mệnh đề quan hệ

- **Sai:** *My brother, **that** is an engineer, lives in Hue.* / *He is someone **which** I admire.*
- **Đúng:** *My brother, **who** is an engineer, lives in Hue.* / *He is someone **who** I admire.*
- **Vì sao:** Mệnh đề có dấu phẩy không dùng *that*, và danh từ chỉ người luôn đi với *who / whom* (hoặc *that* trong mệnh đề xác định), không dùng *which*.

### Lỗi 2: Lặp lại đại từ sau mệnh đề quan hệ

- **Sai:** *The book which I read **it** was fascinating.* / *The student who **he** won the prize is absent.*
- **Đúng:** *The book **which** I read was fascinating.* / *The student **who** won the prize is absent.*
- **Vì sao:** Tiếng Việt hay nhắc lại "nó / anh ấy", nhưng trong tiếng Anh *who / which* đã thay thế cho danh từ đó rồi.

### Lỗi 3: Dùng which thay cho whose khi chỉ sở hữu

- **Sai:** *The firm **which** products are exported worldwide is hiring.*
- **Đúng:** *The firm **whose** products are exported worldwide is hiring.*
- **Vì sao:** Cần *whose* để nối danh từ chủ sở hữu (*firm*) với danh từ thuộc về nó (*products*).

### Lỗi 4: Dùng that sau dấu phẩy khi bình luận cả câu

- **Sai:** *Many young graduates struggle to find housing, **that** increases stress.*
- **Đúng:** *Many young graduates struggle to find housing, **which** increases stress.*
- **Vì sao:** Đại từ quan hệ thay cho cả mệnh đề phía trước luôn là *which* trong mệnh đề không xác định có dấu phẩy.

## Dùng trong IELTS

### Writing Task 2 · mở rộng lập luận tự nhiên

- *Young people **who grow up in cities** often have broader career choices.*
- *Remote work, **which has become widespread since 2020**, reduces daily commuting time.*

### Writing Task 1 · mô tả mốc và nhóm dữ liệu

- *The year **when** solar output peaked was 2022.*
- *Countries **where** rail networks were upgraded saw lower road congestion.*

### Speaking Part 2 · mô tả người và nơi chốn

- *She is the kind of mentor **who** listens carefully before giving advice.*
- *It is a quiet cafe **where** I can read for hours without distraction.*

## Tự kiểm tra

<!-- learning-block: relative-clauses-check-1 -->

<!-- learning-block: relative-clauses-check-2 -->

<!-- learning-block: relative-clauses-check-3 -->

**Câu 4. Gộp hai câu sau thành một câu có mệnh đề quan hệ rồi xem đáp án.**

*I visited a coastal town last summer. Its seafood market is famous across the region.*

Đáp án: *Last summer, I visited a coastal town **whose** seafood market is famous across the region.* (Đặt *Last summer* ở đầu câu để tránh gắn nhầm mốc quá khứ vào *is famous* ở hiện tại.)

<!-- anchor: relative-clauses.compare-with.complex-sentence -->
## Tóm tắt nhanh

| Tiêu chí | Defining | Non-defining |
|----------|----------|--------------|
| Dấu phẩy | Không có | Có (2 dấu giữa câu / 1 dấu cuối câu) |
| Dùng *that* | Được | Không được |
| Lược đại từ tân ngữ | Được | Không được |
| Chức năng | Xác định danh từ nào | Bổ sung thông tin thêm |
| Nối cả mệnh đề trước | Không | Dùng *, which* |
