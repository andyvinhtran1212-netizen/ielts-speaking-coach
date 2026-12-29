---
title: Reported Speech — Câu tường thuật
slug: reported-speech
category: sentence-structures
summary: 'Câu tường thuật thuật lại lời người khác mà không trích nguyên văn. Khi động từ tường thuật ở quá khứ, thì của động từ thường lùi một bậc, đại từ và trạng từ thời gian, nơi chốn cũng đổi theo. Dùng khi kể lại lời ai đó trong Speaking và khi dẫn quan điểm trong Writing Task 2.'
level: intermediate
tags:
- sentence-structures
- reported-speech
- intermediate
- ielts
- grammar
- indirect-speech
- backshift
prerequisites:
- parts-of-speech
- verbs
- past-simple
- sentence-elements
- conjunctions
related_pages:
- past-perfect
- past-simple
- complex-sentence
- say-tell-speak-talk
compare_with: []
order: 6
status: complete
last_updated: 2026-12-06
difficulty: intermediate
band_relevance:
- '6.0'
- '6.5'
- '7.0'
common_error_tags:
- wrong_tense
speaking_relevance: high
writing_relevance: high
next_articles:
- past-perfect
- past-simple
- present-perfect
pathways:
- grammar-for-ielts-speaking
- grammar-for-ielts-writing
- band-6-to-7
anchors:
  - id: reported-speech.overview
    location: '## Tóm tắt'
    type: overview
  - id: reported-speech.tense-backshift.vietnamese-skip
    location: '## Backshift: lùi thì động từ'
    type: pitfall
learning_blocks:
  - id: reported-speech-fig-anatomy
    type: figure
    figure: sentence-anatomy
    title: Từ lời nói trực tiếp sang câu tường thuật
    caption_vi: đại từ đổi theo người nói, thì lùi một bậc, câu hỏi về trật tự câu kể
    alt_vi: Hai câu tường thuật được tách thành từng phần. Câu một, She said that she was tired, thuật lại lời I am tired; I đổi thành she, am đổi thành was. Câu hai, He asked where I lived, thuật lại câu hỏi Where do you live; sau where là chủ ngữ I rồi động từ lived, không đảo trợ động từ.
    lang: en
    rows:
      - formula: '"I am tired." → said (that) + S + V lùi thì'
        parts:
          - text: She
            role: S
          - text: said
            role: V
            label_vi: động từ tường thuật
          - text: that
            role: that
            optional: true
          - text: she
            role: S
            label_vi: I đổi thành she
          - text: was tired
            role: V
            label_vi: am lùi thành was
      - formula: '"Where do you live?" → asked + wh-word + S + V'
        parts:
          - text: He
            role: S
          - text: asked
            role: V
          - text: where
            role: wh
          - text: I
            role: S
            label_vi: chủ ngữ trước
          - text: lived
            role: V
            label_vi: không đảo, không do
  - id: reported-speech-fig-errors
    type: figure
    figure: error-pair
    title: Hai lỗi hay gặp khi tường thuật
    alt_vi: Hai cặp câu sai và đúng. Một, She asked where did I live, sửa thành She asked where I lived. Hai, She said me that she was tired, sửa thành She told me that she was tired.
    lang: en
    pairs:
      - wrong: {before: "She asked where", error: "did I live."}
        right: {before: "She asked where", fix: "I lived."}
        reason_vi: Câu hỏi tường thuật dùng trật tự câu kể, không đảo.
      - wrong: {before: "She", error: "said me", after: "that she was tired."}
        right: {before: "She", fix: "told me", after: "that she was tired."}
        reason_vi: Có người nghe ngay sau động từ thì dùng tell, không dùng say.
  - id: reported-speech-check-1
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 1
    title: Lùi thì will
    prompt: '"I will call you," she said. → She said she ___ call me. (Chọn dạng đã lùi thì của will.)'
    options:
      - text: would
        feedback: Đúng. Động từ tường thuật ở quá khứ (said) nên will lùi thành would.
      - text: is going to
        feedback: Chưa phù hợp. Khi sự việc sắp tới vẫn đúng ở hiện tại thì không phải mọi câu sau said đều bắt buộc lùi thì, nhưng câu này yêu cầu lùi will sang would.
      - text: can
        feedback: Chưa đúng. Can đổi nghĩa thành "có thể", không phải lời hứa sẽ gọi.
    correct_index: 0
    kp_anchor: reported-speech.tense-backshift.vietnamese-skip
  - id: reported-speech-check-2
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 2
    title: Trật tự trong câu hỏi tường thuật
    prompt: He asked me where ___.
    options:
      - text: did I live
        feedback: Chưa đúng. Câu hỏi tường thuật không đảo trợ động từ.
      - text: I lived
        feedback: Đúng. Sau where là chủ ngữ rồi động từ, như câu kể.
      - text: do I live
        feedback: Chưa đúng. Vừa đảo trợ động từ vừa không lùi thì.
    correct_index: 1
    kp_anchor: reported-speech.overview
  - id: reported-speech-check-3
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 3
    title: Say hay tell
    prompt: She ___ me that the class was cancelled.
    options:
      - text: said
        feedback: Chưa đúng. Say không đi trực tiếp với người nghe; phải nói said to me hoặc bỏ me.
      - text: spoke
        feedback: Chưa đúng. Speak không dùng để thuật lại nội dung bằng that.
      - text: told
        feedback: Đúng. Tell + người nghe + (that) + nội dung.
    correct_index: 2
    kp_anchor: reported-speech.overview
---

<!-- anchor: reported-speech.overview -->
## Tóm tắt

Đọc bài này khi bạn kể lại lời ai đó trong Speaking, hoặc dẫn quan điểm, nghiên cứu trong Writing Task 2. Câu tường thuật thuật lại lời nói **không trích nguyên văn**, qua các động từ như *say, tell, explain, claim, argue, suggest, ask, warn, advise*.

| Lời nói trực tiếp | Câu tường thuật |
|-------------------|-----------------|
| "I **am** tired." | She said she **was** tired. |
| "I **will help** you." | He promised he **would help** me. |
| "I **have finished**." | She said she **had finished**. |
| "Do you **like** it?" | He asked if I **liked** it. |

<!-- learning-block: reported-speech-fig-anatomy -->

<!-- anchor: reported-speech.tense-backshift.vietnamese-skip -->
## Backshift: lùi thì động từ

### Quy tắc cơ bản

Khi động từ tường thuật ở quá khứ (said, told, asked), thì trong lời thuật lại thường lùi một bậc.

| Lời nói trực tiếp | Câu tường thuật |
|-------------------|-----------------|
| Present Simple | Past Simple |
| Present Continuous | Past Continuous |
| Present Perfect | Past Perfect |
| Past Simple | Past Perfect |
| will | would |
| can | could |
| may | might |
| must chỉ nghĩa vụ | thường had to; must suy luận thường giữ nguyên |
| shall | would trong lời hứa, dự định; should trong câu hỏi, đề nghị |

Mustn't chỉ sự cấm đoán có thể giữ nguyên. Lùi modal theo nghĩa và tình huống, không phải phép thay chữ máy móc.

### Ví dụ

- "I **work** in London." → She said she **worked** in London.
- "I **am working** on it." → He said he **was working** on it.
- "I **have finished**." → She said she **had finished**.
- "I **finished** yesterday." → He said he **had finished** the day before.
- "I **will call** you." → She said she **would call** me.
- "I **can** help." → He said he **could** help.
- "You **must** leave." → She told me I **had to** leave.

### Khi không cần lùi thì

1. **Sự thật luôn đúng:** "Water **boils** at 100°C." → She explained that water **boils** at 100°C.
2. **Động từ tường thuật ở hiện tại** (says, has said, argues): *She says she is tired.*
3. **Điều được thuật lại vẫn còn đúng lúc kể:** *He said he **is moving** to Da Nang next month.* (dùng *was moving* cũng đúng)

Tiếng Việt không chia thì ("Anh ấy nói anh ấy mệt"), nên người Việt hay giữ nguyên thì của lời nói gốc. Đây là lỗi thường gặp nhất của bài này.

## Thay đổi đại từ và trạng từ

### Đại từ

| Trực tiếp | Tường thuật |
|-----------|-------------|
| I / me / my | he, she / him, her / his, her |
| we / us / our | they / them / their |
| you / your | I, he, she / my, his, her (tùy ngữ cảnh) |

Bảng này dùng khi thuật lại lời người khác. Kể lại lời của chính mình thì vẫn giữ I. Với tổ chức (the company), dùng *it*, hoặc *they* trong Anh Anh.

### Trạng từ thời gian và nơi chốn

| Trực tiếp | Tường thuật |
|-----------|-------------|
| now | then |
| today | that day |
| yesterday | the day before, the previous day |
| tomorrow | the next day, the following day |
| last week | the week before |
| next year | the following year |
| here | there |
| this / these | that / those |

- "I will call you **tomorrow**." → She said she would call me **the next day**.
- "I'm working **here** **now**." → She said she was working **there** **then**.

Nếu bạn thuật lại ngay trong ngày, *tomorrow* vẫn đúng: *She said she'd call me tomorrow.* Đổi trạng từ theo thời điểm kể, không theo bảng.

## Các loại câu tường thuật

### Câu kể

Dùng **say (that)** hoặc **tell + người nghe + (that)**.

- "I love this city." → She **said** (that) she loved the city.
- "We will attend the conference." → He **told me** (that) they would attend the conference.

Say không đi trực tiếp với người nghe; khi nêu người nghe ngay sau động từ thì dùng tell.

### Câu hỏi

**Câu hỏi Yes/No: dùng if hoặc whether**

```
asked + if/whether + chủ ngữ + động từ (không đảo)
```

- "Do you like music?" → He **asked if** I **liked** music.
- "Are you coming?" → She **asked whether** I **was coming**.

**Câu hỏi có từ để hỏi: giữ từ để hỏi, không đảo**

```
asked + wh-word + chủ ngữ + động từ
```

- "Where do you live?" → She **asked where** I **lived**.
- "Why did you leave?" → She **asked why** I **had left**.

### Mệnh lệnh và lời đề nghị

```
told / asked / advised + người nghe + to V
Phủ định: told + người nghe + not to V
```

- "Close the door!" → He **told** me **to close** the door.
- "Please sit down." → She **asked** me **to sit** down.
- "Don't be late!" → He **told** me **not to be** late.
- "You should apply for the job." → She **advised** me **to apply** for the job.

## Động từ tường thuật

Thay vì chỉ dùng say và tell, chọn động từ nói rõ thái độ của người nói.

| Động từ | Cấu trúc | Nghĩa |
|---------|----------|-------|
| **claim** | claim (that) | khẳng định (ngụ ý có thể sai) |
| **argue** | argue (that) | lập luận |
| **suggest** | suggest + V-ing / suggest (that) + S + V | đề xuất |
| **admit** | admit (that) / admit + V-ing | thừa nhận |
| **deny** | deny + V-ing / deny (that) | phủ nhận |
| **promise** | promise + to V / promise (that) | hứa |
| **warn** | warn + người + (not) to V / warn (that) | cảnh báo |
| **refuse** | refuse + to V | từ chối |

- "I didn't take anything." → He **denied taking** anything.
- "I will definitely finish it." → She **promised to finish** it.
- "This approach is wrong." → They **argued that** the approach **was** wrong.

## Lỗi người Việt hay gặp

<!-- learning-block: reported-speech-fig-errors -->

### Lỗi 1: Quên lùi thì

- **Sai:** *Last Monday he said he is ill, but he's fine now.* / *She told me she will come, but she didn't.*
- **Đúng:** *Last Monday he said he **was** ill, ...* / *She told me she **would** come, ...*
- **Vì sao:** Lời nói đã qua và không còn đúng nữa, nên thì phải lùi theo said, told.

### Lỗi 2: Đảo trợ động từ trong câu hỏi tường thuật

- **Sai:** *She asked where did I live.* / *He asked what was I doing.*
- **Đúng:** *She asked where **I lived**.* / *He asked what **I was doing**.*
- **Vì sao:** Câu hỏi tường thuật đã thành câu kể, nên dùng trật tự chủ ngữ rồi động từ.

### Lỗi 3: Dùng say với người nghe

- **Sai:** *She said me that she was tired.*
- **Đúng:** *She **told me** (that) she was tired.* / *She **said** (that) she was tired.*
- **Vì sao:** Tiếng Việt "nói với tôi" dễ dịch thành said me. Có người nghe thì dùng tell.

### Lỗi 4: Không đổi trạng từ thời gian

- **Sai:** (kể lại sau một tuần) *He said he would come tomorrow.*
- **Đúng:** *He said he would come **the next day**.*
- **Vì sao:** "Ngày mai" của lời nói gốc đã là quá khứ lúc bạn kể.

### Lỗi 5: Dùng suggest + người + to V

- **Sai:** *She suggested me to try again.*
- **Đúng:** *She **suggested (that) I try** again.* / *She **suggested trying** again.*
- **Vì sao:** Suggest không đi với cấu trúc người + to V như advise, tell.

## Dùng trong IELTS

### Writing Task 2 · dẫn quan điểm và nghiên cứu

- *Research **suggests** that regular exercise **can reduce** the risk of heart disease.*
- *Many economists **argue** that free trade **benefits** all countries involved.*
- *Critics **claim** that social media **has damaged** face-to-face relationships.*

Khi dẫn quan điểm chung hay kết quả nghiên cứu, động từ tường thuật thường ở hiện tại, nên không cần lùi thì.

### Speaking Part 2 và 3 · kể lại lời ai đó

- *My teacher once **told** me **to read** widely in English, and that was the best advice I've ever had.*
- *A friend **suggested** that I **try** speaking English every day, even to myself.*
- *My parents always **said** that education **was** the most important investment.*

### Bị động tường thuật trong văn học thuật

- *It **is argued** that technology has changed society.*
- *It **has been suggested** that diet plays a major role.*

## Tự kiểm tra

<!-- learning-block: reported-speech-check-1 -->

<!-- learning-block: reported-speech-check-2 -->

<!-- learning-block: reported-speech-check-3 -->

**Câu 4. Chuyển sang câu tường thuật, viết ra giấy trước rồi mới đọc đáp án.**

1. *"Don't touch the equipment," the supervisor told us.*
2. *"Did you finish your homework?" the teacher asked me.*
3. *"We will announce the results tomorrow," the company said.*

Đáp án:

1. *The supervisor told us **not to touch** the equipment.*
2. *The teacher asked me **if I had finished** my homework.*
3. *The company said (that) **it would** announce the results **the next day**.* (they cũng được dùng trong Anh Anh)

## Tóm tắt nhanh

| Loại câu | Động từ | Cấu trúc |
|----------|---------|----------|
| Câu kể | say / tell | said (that) + mệnh đề (thường) lùi thì |
| Câu hỏi Yes/No | ask | asked if/whether + S + V |
| Câu hỏi wh | ask | asked + wh-word + S + V |
| Mệnh lệnh | tell | told + người + (not) to V |
| Lời khuyên | advise | advised + người + (not) to V |
| Đề xuất | suggest | suggested + V-ing / that + S + V |
