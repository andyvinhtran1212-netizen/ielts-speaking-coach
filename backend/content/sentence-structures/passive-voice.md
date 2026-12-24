---
title: Passive Voice — Câu bị động
slug: passive-voice
category: sentence-structures
summary: 'Câu bị động đưa đối tượng chịu tác động lên làm chủ ngữ, theo khung be + V3. Dùng khi không biết hoặc không cần nêu ai làm, khi mô tả quy trình trong Writing Task 1 và trong văn phong học thuật. Bài cũng chỉ lúc không nên dùng bị động và vì sao "bị", "được" không phải lúc nào cũng dịch bằng bị động.'
level: intermediate
tags:
- sentence-structures
- passive-voice
- intermediate
- ielts
- writing
- academic
- be-verb
- past-participle
- vietnamese-pitfall
prerequisites:
- parts-of-speech
- sentence-elements
- verbs
- present-simple
- past-simple
related_pages:
- verbs
- sentence-elements
- present-simple
- past-simple
- present-perfect
- modal-verbs
- causative-verbs
compare_with: []
order: 3
status: complete
last_updated: 2026-12-06
difficulty: intermediate
band_relevance:
- '6.0'
- '6.5'
- '7.0'
common_error_tags:
- passive_voice_error
speaking_relevance: high
writing_relevance: high
next_articles:
- verbs
- sentence-elements
- present-simple
pathways:
- grammar-for-ielts-speaking
- grammar-for-ielts-writing
- band-6-to-7
anchors:
  - id: passive-voice.overview
    location: '## Tóm tắt'
    type: overview
  - id: passive-voice.structure.be-pp
    location: '## Cấu trúc cơ bản'
    type: structure
  - id: passive-voice.usage.unknown-or-irrelevant-agent
    location: '## Khi nào dùng bị động'
    type: section
  - id: passive-voice.usage.formal-academic
    location: '### Văn phong học thuật và trang trọng'
    type: section
  - id: passive-voice.when-not-to-use.speaking
    location: '## Khi nào không nên dùng bị động, nhất là khi nói'
    type: pitfall
  - id: passive-voice.vietnamese-pitfall.bi-duoc-overuse
    location: '### Lưu ý cho người Việt: bị, được không phải lúc nào cũng là bị động'
    type: pitfall
learning_blocks:
  - id: passive-voice-fig-shift
    type: figure
    figure: voice-shift
    title: Đổi câu chủ động sang bị động
    caption_vi: tân ngữ lên làm chủ ngữ, động từ thành be + V3, người làm có thể bỏ
    alt_vi: Câu chủ động The city built a new bridge đổi thành câu bị động A new bridge was built by the city. A new bridge từ tân ngữ chuyển lên làm chủ ngữ. Built thành was built. The city chuyển thành by the city ở cuối câu và có thể bỏ.
    lang: en
    source:
      - {key: a, text: The city, role: S}
      - {key: b, text: built, role: V}
      - {key: c, text: a new bridge, role: O}
    target:
      - {key: c, text: A new bridge, role: S mới}
      - {key: b, text: was built, role: be + V3}
      - {key: a, text: by the city, role: by + người làm, optional: true}
    moves:
      - {n: 1, from: c, to: c, required: true}
      - {n: 2, from: b, to: b, required: true}
      - {n: 3, from: a, to: a, required: false}
  - id: passive-voice-fig-errors
    type: figure
    figure: error-pair
    title: Ba lỗi bị động hay gặp
    alt_vi: Ba cặp câu sai và đúng. Một, The accident was happened yesterday, sửa thành The accident happened yesterday. Hai, The policy has implemented since 2020, sửa thành The policy has been implemented since 2020. Ba, I was borned in 2005, sửa thành I was born in 2005.
    lang: en
    pairs:
      - wrong: {before: "The accident", error: "was happened", after: "yesterday."}
        right: {before: "The accident", fix: "happened", after: "yesterday."}
        reason_vi: Happen không có tân ngữ nên không có dạng bị động.
      - wrong: {before: "The policy", error: "has implemented", after: "since 2020."}
        right: {before: "The policy", fix: "has been implemented", after: "since 2020."}
        reason_vi: Bị động hoàn thành cần been.
      - wrong: {before: "I was", error: "borned", after: "in 2005."}
        right: {before: "I was", fix: "born", after: "in 2005."}
        reason_vi: Born đã là V3, không thêm -ed.
  - id: passive-voice-check-1
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 1
    title: be + V3
    prompt: The new bridge ___ in 2020.
    options:
      - text: was built
        feedback: Đúng. Cây cầu không tự xây; bị động quá khứ là was + V3.
      - text: built
        feedback: Chưa đúng. The bridge built nghĩa là cây cầu tự xây, thiếu be.
      - text: was build
        feedback: Chưa đúng. Sau be phải là V3 (built), không phải V nguyên mẫu.
    correct_index: 0
    kp_anchor: passive-voice.structure.be-pp
  - id: passive-voice-check-2
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 2
    title: Kể việc mình làm khi nói
    prompt: 'Speaking Part 1, kể về cuối tuần. Câu nào tự nhiên nhất?'
    options:
      - text: Dinner was cooked by me for my family.
        feedback: Chưa phù hợp. Câu đúng ngữ pháp nhưng nghe gượng, vì bạn là người làm và đang là chủ đề câu chuyện.
      - text: I cooked dinner for my family.
        feedback: Đúng. Kể việc chính mình làm thì dùng chủ động.
      - text: My family was cooked dinner by me.
        feedback: Chưa đúng. Câu này rất gượng và dễ hiểu nhầm là gia đình bị nấu; với cook, người được nấu cho gần như không đưa lên làm chủ ngữ bị động.
    correct_index: 1
    kp_anchor: passive-voice.when-not-to-use.speaking
  - id: passive-voice-check-3
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 3
    title: Mô tả quy trình
    prompt: First, the raw milk ___ from local farms.
    options:
      - text: collects
        feedback: Chưa đúng. Sữa không tự thu gom; cần dạng bị động.
      - text: is collect
        feedback: Chưa đúng. Sau is phải dùng V3 (collected).
      - text: is collected
        feedback: 'Đúng. Quy trình dùng bị động hiện tại đơn: is + V3. Người làm không quan trọng nên bỏ.'
    correct_index: 2
    kp_anchor: passive-voice.usage.formal-academic
---

<!-- anchor: passive-voice.overview -->
## Tóm tắt

Đọc bài này khi bạn mô tả quy trình, viết văn học thuật, hoặc kể chuyện mà không biết ai làm. Câu bị động đưa **đối tượng chịu tác động** lên làm chủ ngữ. Người làm có thể nêu bằng by hoặc bỏ đi.

- **Chủ động:** *The city **built** a new bridge.*
- **Bị động:** *A new bridge **was built** (by the city).*

<!-- anchor: passive-voice.structure.be-pp -->
## Cấu trúc cơ bản

```
Chủ ngữ + be (chia theo thì) + V3 + (by + người làm)
```

<!-- learning-block: passive-voice-fig-shift -->

| Thì | Bị động | Ví dụ |
|-----|---------|-------|
| Present Simple | am/is/are + V3 | *The data **is collected** every day.* |
| Present Continuous | am/is/are being + V3 | *The road **is being repaired**.* |
| Past Simple | was/were + V3 | *The report **was published** last year.* |
| Present Perfect | has/have been + V3 | *The problem **has been solved**.* |
| Past Perfect | had been + V3 | *The house **had been sold** before we arrived.* |
| will | will be + V3 | *The results **will be announced** tomorrow.* |
| modal | modal + be + V3 | *This **can be improved**.* |

### Bốn bước đổi sang bị động

1. Tân ngữ của câu chủ động lên làm chủ ngữ.
2. Chia be theo thì của câu gốc.
3. Động từ chính đổi thành V3.
4. Chủ ngữ cũ thành by + người làm, hoặc bỏ đi nếu không cần.

*Scientists **have discovered** a new species.* → *A new species **has been discovered**.* (bỏ by scientists vì ai cũng hiểu)

<!-- anchor: passive-voice.usage.unknown-or-irrelevant-agent -->
## Khi nào dùng bị động

### Không biết ai làm

- *My bike **was stolen** last night.*
- *This temple **was built** about 900 years ago.*

### Người làm không quan trọng hoặc ai cũng hiểu

- *Rice **is grown** in both the north and the south.*
- *The medicine **is taken** twice a day.*

### Muốn nhấn mạnh kết quả

- *Over 200 people **were injured** in the storm.*
- *Three new rules **have been introduced** this year.*

<!-- anchor: passive-voice.usage.formal-academic -->
### Văn phong học thuật và trang trọng

- *The experiment **was carried out** at room temperature.*
- *Data **were collected** from 300 students.*
- *It **is widely believed** that education reduces poverty.*

Trong Writing Task 1 dạng quy trình, bị động gần như là cách viết mặc định: *First, the leaves **are picked** by hand. Then they **are dried** and **sorted**.*

## Dạng đặc biệt

### Bị động với modal

- *More trees **should be planted** in the city centre.*
- *This problem **can be solved** with better planning.*

### Bị động với get

*She **got fired**.* / *He **got hurt** during the match.* Get thay be khi nói, thường cho chuyện bất ngờ hoặc không mong muốn. Trong Writing học thuật, be + V3 hợp hơn.

### Động từ có hai tân ngữ

*They gave **her** **a prize**.* có hai cách đổi:

- ***She was given** a prize.* (thường gặp hơn)
- ***A prize was given** to her.*

### It is said that, is said to

- ***It is believed that** the climate is changing faster than expected.*
- *The economy **is expected to grow** by 5% next year.*
- *The suspect **is believed to have left** the country.*

<!-- anchor: passive-voice.when-not-to-use.speaking -->
## Khi nào không nên dùng bị động, nhất là khi nói

Dùng bị động quá nhiều khiến câu nói nghe như văn bản. Dùng chủ động khi:

- Kể việc chính mình làm: *I cooked dinner*, không nói *Dinner was cooked by me*.
- Người làm là thông tin chính: *My mum taught me to swim.*

Bị động vẫn tự nhiên khi nói trong các trường hợp quen thuộc: *I was born in Hue.* / *I was offered a place at the university.* / *My phone was stolen.* Bị động cũng giúp giữ cùng một chủ đề qua nhiều câu: *The company was founded in 1990. It was bought by a Japanese group in 2010.*

## Lỗi người Việt hay gặp

<!-- learning-block: passive-voice-fig-errors -->

### Lỗi 1: Thiếu be

- **Sai:** *The book publish last year.* / *The bridge built in 1990.*
- **Đúng:** *The book **was published** last year.* / *The bridge **was built** in 1990.*
- **Vì sao:** Tiếng Việt nói "Cuốn sách xuất bản năm ngoái" không cần từ nào thêm, nhưng tiếng Anh bắt buộc có be.

### Lỗi 2: Thiếu been ở thì hoàn thành

- **Sai:** *The policy has implemented since 2020.*
- **Đúng:** *The policy **has been implemented** since 2020.*
- **Vì sao:** Bị động hoàn thành là has/have been + V3. Thiếu been thì câu thành chủ động, như thể chính sách tự thực hiện.

### Lỗi 3: Đổi động từ không có tân ngữ sang bị động

- **Sai:** *The accident was happened yesterday.* / *The problem was occurred because of human error.*
- **Đúng:** *The accident **happened** yesterday.* / *The problem **occurred** because of human error.*
- **Vì sao:** Happen, occur, arrive, exist không có tân ngữ nên không có dạng bị động.

### Lỗi 4: Viết borned

- **Sai:** *I was borned in 2005.*
- **Đúng:** *I was **born** in 2005.*
- **Vì sao:** Born đã là V3 của bear theo nghĩa sinh ra; không thêm -ed.

### Lỗi 5: Dùng V nguyên mẫu sau be

- **Sai:** *The new rules were introduce last month.* / *The results will be announce next week.*
- **Đúng:** *The new rules **were introduced** last month.* / *The results **will be announced** next week.*
- **Vì sao:** Sau be trong câu bị động luôn là V3.

<!-- anchor: passive-voice.vietnamese-pitfall.bi-duoc-overuse -->
### Lưu ý cho người Việt: bị, được không phải lúc nào cũng là bị động

"Tôi bị mất ví" nói tự nhiên là *I lost my wallet*, không phải *My wallet was lost by me*. "Tôi được nhận học bổng" nói *I got a scholarship* hoặc *I was awarded a scholarship*, không phải *A scholarship was received by me*. Hãy hỏi: ai làm hành động trong tiếng Anh? Đừng dịch máy móc mọi chữ "bị", "được" thành be + V3.

## Dùng trong IELTS

### Writing Task 1 · biểu đồ và quy trình

- *A sharp rise **was recorded** in 2020.*
- *Steady growth **can be seen** throughout the period.*
- *Finally, the product **is bottled** and **sent** to shops.*

### Writing Task 2 · văn học thuật

- ***It is generally accepted that** education reduces inequality.*
- *More money **should be invested** in public transport.*
- *Many rivers **have been seriously polluted** by factories.*

### Speaking · kể chuyện

- *My phone **was stolen** on the bus.*
- *The concert **was cancelled** because of the rain.*
- *I **was advised** by my manager to apply for this job.*

## Tự kiểm tra

<!-- learning-block: passive-voice-check-1 -->

<!-- learning-block: passive-voice-check-2 -->

<!-- learning-block: passive-voice-check-3 -->

**Câu 4. Đổi sang bị động, viết ra giấy trước rồi mới đọc đáp án.**

*The government will introduce new traffic rules next month.*

Đáp án: *New traffic rules **will be introduced** next month.* Có thể thêm *by the government*, nhưng thường bỏ vì người đọc đã hiểu.
