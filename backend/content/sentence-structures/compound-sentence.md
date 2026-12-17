---
title: Compound Sentence — Câu ghép
slug: compound-sentence
category: sentence-structures
summary: 'Câu ghép gồm hai hoặc nhiều mệnh đề độc lập, nối bằng liên từ FANBOYS, dấu chấm phẩy hoặc trạng từ liên kết như however. Bài chỉ cách chọn từ nối theo quan hệ ý và cách đặt dấu câu cho đúng, hai chỗ người Việt hay sai khi viết.'
level: beginner-intermediate
tags:
- sentence-structures
- intermediate
- ielts
- grammar
- compound-sentence
- conjunctions
- fanboys
prerequisites:
- parts-of-speech
- sentence-elements
- phrase-vs-clause
related_pages:
- phrase-vs-clause
- complex-sentence
- simple-sentence
compare_with:
- complex-sentence
order: 2
status: complete
last_updated: 2026-12-06
difficulty: intermediate
band_relevance:
- '6.0'
- '6.5'
- '7.0'
common_error_tags:
- no_compound_sentences
speaking_relevance: high
writing_relevance: high
next_articles:
- phrase-vs-clause
- complex-sentence
- simple-sentence
pathways:
- grammar-for-ielts-speaking
- grammar-for-ielts-writing
- band-6-to-7
anchors:
- id: compound-sentence.overview
  location: '## Tóm tắt'
  type: overview
- id: compound-sentence.fanboys
  location: '## Ba cách nối hai mệnh đề độc lập'
  type: structure
- id: compound-sentence.usage
  location: '## Chọn từ nối theo quan hệ ý'
  type: section
- id: compound-sentence.recognition
  location: '## Nhận biết câu ghép'
  type: concept
- id: compound-sentence.common-mistakes
  location: '## Lỗi người Việt hay gặp'
  type: pitfall
- id: compound-sentence.compare-with
  location: '## Câu ghép, câu đơn và câu phức'
  type: compare-with
learning_blocks:
  - id: compound-sentence-bridge
    type: visual
    variant: flow
    eyebrow: Clause bridge
    title: Hai mệnh đề độc lập cần một “cây cầu” đúng nghĩa
    items:
      - label: Independent clause 1
        value: The city is expensive.
      - label: Quan hệ ý
        value: contrast → but / yet
      - label: Independent clause 2
        value: It offers many opportunities.
      - label: Câu ghép
        value: The city is expensive, but it offers many opportunities.
  - id: compound-sentence-fig-anatomy
    type: figure
    figure: sentence-anatomy
    title: Hai mệnh đề độc lập và cây cầu ở giữa
    caption_vi: mỗi vế có chủ ngữ và động từ riêng, đứng một mình vẫn thành câu
    alt_vi: Hai câu được tách thành từng phần. Câu một, Prices rose, so many families spent less, có mệnh đề một prices rose, dấu phẩy và liên từ so, rồi mệnh đề hai many families spent less. Câu hai, The plan looked good; however, it failed, có mệnh đề một, dấu chấm phẩy và however kèm dấu phẩy, rồi mệnh đề hai it failed.
    lang: en
    rows:
      - formula: mệnh đề 1 + , so + mệnh đề 2
        parts:
          - text: Prices rose
            role: clause-1
            label_vi: mệnh đề độc lập
          - text: ', so'
            role: FANBOYS
            label_vi: phẩy + liên từ
          - text: many families spent less
            role: clause-2
            label_vi: mệnh đề độc lập
      - formula: mệnh đề 1 + ; however, + mệnh đề 2
        parts:
          - text: The plan looked good
            role: clause-1
          - text: '; however,'
            role: adverb
            label_vi: chấm phẩy + trạng từ + phẩy
          - text: it failed
            role: clause-2
  - id: compound-sentence-fig-errors
    type: figure
    figure: error-pair
    title: Hai lỗi dấu câu hay gặp
    alt_vi: Hai cặp câu sai và đúng. Một, She worked hard, she passed chỉ có dấu phẩy, sửa thành She worked hard, so she passed. Hai, She studied hard, however she failed, sửa thành She studied hard; however, she failed.
    lang: en
    pairs:
      - wrong: {before: "She worked", error: "hard, she", after: "passed."}
        right: {before: "She worked", fix: "hard, so she", after: "passed."}
        reason_vi: Dấu phẩy một mình không nối được hai mệnh đề độc lập.
      - wrong: {before: "She studied", error: "hard, however she", after: "failed."}
        right: {before: "She studied", fix: "hard; however, she", after: "failed."}
        reason_vi: However là trạng từ, cần dấu chấm phẩy hoặc dấu chấm phía trước.
  - id: compound-sentence-check-1
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 1
    title: Sau dấu chấm phẩy
    prompt: She studied hard; ___, she failed the exam.
    options:
      - text: but
        feedback: Chưa đúng. But là liên từ, thường đứng sau dấu phẩy (She studied hard, but she failed) và không có dấu phẩy theo sau.
      - text: however
        feedback: 'Đúng. However là trạng từ liên kết: chấm phẩy trước, phẩy sau.'
      - text: so
        feedback: Chưa đúng. So là liên từ và mang nghĩa kết quả; học chăm nên trượt thì không hợp lý.
    correct_index: 1
    kp_anchor: compound-sentence.fanboys
  - id: compound-sentence-check-2
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 2
    title: Câu nào là câu ghép
    prompt: Câu nào dưới đây là câu ghép?
    options:
      - text: She and her friend studied hard.
        feedback: 'Chưa đúng. Đây là câu đơn: một chủ ngữ ghép (she and her friend) và một động từ.'
      - text: She studied hard, and her friend did too.
        feedback: Đúng. Có hai mệnh đề độc lập, mỗi vế có chủ ngữ và động từ riêng, nối bằng and.
      - text: Because she studied hard, she passed.
        feedback: Chưa đúng. Because she studied hard là mệnh đề phụ, nên đây là câu phức.
    correct_index: 1
    kp_anchor: compound-sentence.recognition
  - id: compound-sentence-check-3
    type: check
    kind: microcheck
    eyebrow: Tự kiểm tra · câu 3
    title: Chọn liên từ đúng nghĩa
    prompt: Pollution levels kept rising, ___ the city banned old motorbikes from the centre.
    options:
      - text: yet
        feedback: Chưa đúng. Yet chỉ sự trái ngược, nhưng lệnh cấm là hệ quả của ô nhiễm.
      - text: for
        feedback: Chưa đúng. For nghĩa là "vì", câu thành "ô nhiễm tăng vì thành phố cấm xe", ngược logic.
      - text: so
        feedback: 'Đúng. So chỉ kết quả: ô nhiễm tăng nên thành phố cấm xe cũ.'
    correct_index: 2
    kp_anchor: compound-sentence.usage
---

<!-- anchor: compound-sentence.overview -->
## Tóm tắt

Đọc bài này khi bạn muốn nối hai ý ngang hàng thành một câu mà không sai dấu câu. **Câu ghép** gồm ít nhất hai **mệnh đề độc lập**: mỗi vế có chủ ngữ và động từ riêng, đứng một mình vẫn thành câu.

| Cách nối | Ví dụ |
|----------|-------|
| dấu phẩy + FANBOYS | *The city is expensive, **but** it offers many jobs.* |
| dấu chấm phẩy | *The problem is complex; simple solutions rarely work.* |
| chấm phẩy + trạng từ liên kết + phẩy | *The plan looked good; **however**, it failed.* |

<!-- learning-block: compound-sentence-bridge -->

<!-- anchor: compound-sentence.fanboys -->
## Ba cách nối hai mệnh đề độc lập

<!-- learning-block: compound-sentence-fig-anatomy -->

### Dấu phẩy và FANBOYS

```
Mệnh đề 1, for / and / nor / but / or / yet / so + Mệnh đề 2
```

| Liên từ | Nghĩa | Ví dụ |
|---------|-------|-------|
| for | vì (trang trọng) | *She left early, **for** she had an appointment.* |
| and | và | *I cooked dinner, **and** my sister washed up.* |
| nor | cũng không | *He didn't call, **nor** did he text.* |
| but | nhưng | *She worked hard, **but** she didn't get the job.* |
| or | hoặc | *You can take the bus, **or** you can walk.* |
| yet | vậy mà | *The task was difficult, **yet** they finished on time.* |
| so | nên | *She prepared well, **so** she did well.* |

Dấu phẩy đứng **trước** liên từ. Khi hai vế rất ngắn, có thể bỏ phẩy: *She studied and she passed.* Sau **nor**, trợ động từ đảo lên trước chủ ngữ: *nor **did he** text*.

### Dấu chấm phẩy

Dùng khi hai ý gắn chặt với nhau và không cần từ nối:

- *She trains every morning; she rarely misses a session.*
- *The problem is complex; simple solutions rarely work.*

### Trạng từ liên kết

```
Mệnh đề 1; however / therefore / moreover, Mệnh đề 2
```

- *The plan was ambitious; **however**, it lacked funding.*
- *Demand increased; **consequently**, prices rose.*
- *The policy is costly; **moreover**, it is unpopular.*

However, therefore, moreover là **trạng từ**, không phải liên từ. Phía trước chúng phải là dấu chấm phẩy hoặc dấu chấm, không phải dấu phẩy.

<!-- anchor: compound-sentence.usage -->
## Chọn từ nối theo quan hệ ý

| Quan hệ | Liên từ | Trạng từ liên kết |
|---------|---------|-------------------|
| thêm ý | and | moreover, furthermore |
| trái ngược | but, yet | however, nevertheless |
| kết quả | so | therefore, consequently |
| lý do | for | (dùng because, xem câu phức) |
| lựa chọn | or | otherwise |
| phủ định thêm | nor | |

- *The economy grew, **but** inequality increased.*
- *Pollution rose, **so** the government introduced stricter rules.*
- *We can invest in clean energy now, **or** we can pay more later.*

Liên từ thường dùng nhiều khi nói và viết thường. Trạng từ liên kết nghe trang trọng hơn, hợp với Writing.

<!-- anchor: compound-sentence.recognition -->
## Nhận biết câu ghép

Một câu là câu ghép khi có **hai cặp chủ ngữ và động từ riêng**, nối bằng FANBOYS, chấm phẩy hoặc trạng từ liên kết, và **không có mệnh đề phụ**.

- *She and her friend studied hard.* là câu đơn: một chủ ngữ ghép, một động từ.
- *She studied hard and passed.* vẫn là câu đơn: một chủ ngữ, hai động từ.
- *She studied hard, and her friend did too.* là câu ghép: hai mệnh đề độc lập.

<!-- anchor: compound-sentence.compare-with -->
## Câu ghép, câu đơn và câu phức

| | Câu đơn | Câu ghép | Câu phức |
|--|---------|----------|----------|
| Số mệnh đề | 1 độc lập | từ 2 độc lập | 1 độc lập + ít nhất 1 phụ |
| Từ nối | không | FANBOYS, ;, however | because, although, when, which |
| Ví dụ | *She works hard.* | *She works hard, so she succeeds.* | *Because she works hard, she succeeds.* |
| Quan hệ hai ý | | ngang hàng | chính và phụ |

Câu ghép đặt hai ý ngang nhau. Câu phức cho biết ý nào là chính, ý nào là lý do hay điều kiện. Xem bài [Complex Sentence](/grammar/sentence-structures/complex-sentence).

<!-- anchor: compound-sentence.common-mistakes -->
## Lỗi người Việt hay gặp

<!-- learning-block: compound-sentence-fig-errors -->

### Lỗi 1: Nối hai mệnh đề chỉ bằng dấu phẩy

- **Sai:** *She worked hard, she passed the exam.*
- **Đúng:** *She worked hard, **so** she passed the exam.* / *She worked hard; she passed the exam.*
- **Vì sao:** Tiếng Việt cho phép "Cô ấy học chăm, cô ấy đỗ", tiếng Anh thì không. Dấu phẩy cần đi kèm liên từ.

### Lỗi 2: Dùng however, therefore như liên từ

- **Sai:** *She studied hard, however she failed.* / *She studied hard, therefore she passed.*
- **Đúng:** *She studied hard; **however**, she failed.* / *She studied hard. **Therefore**, she passed.*
- **Vì sao:** "Tuy nhiên", "vì vậy" trong tiếng Việt đứng sau dấu phẩy được, nhưng however, therefore là trạng từ, cần chấm phẩy hoặc dấu chấm trước và dấu phẩy sau.

### Lỗi 3: Hai mệnh đề đứng sát nhau

- **Sai:** *The problem is serious the government must act now.*
- **Đúng:** *The problem is serious, **so** the government must act now.*
- **Vì sao:** Không có dấu câu hay liên từ thì người đọc không biết mệnh đề thứ nhất kết thúc ở đâu.

### Lỗi 4: Đặt dấu phẩy sau liên từ

- **Sai:** *She is smart but, she is not experienced.*
- **Đúng:** *She is smart, **but** she is not experienced.*
- **Vì sao:** Dấu phẩy đứng trước FANBOYS, không đứng sau.

### Lỗi 5: Quên đảo ngữ sau nor

- **Sai:** *He didn't study, nor he asked for help.*
- **Đúng:** *He didn't study, **nor did he ask** for help.*
- **Vì sao:** Nor mang nghĩa phủ định nên trợ động từ (did) đứng trước chủ ngữ, động từ chính về nguyên mẫu.

## Dùng trong IELTS

### Speaking Part 1 · nối hai ý ngắn

- *I enjoy reading, **and** I try to finish one book a month.*
- *I used to hate running, **but** now I go three times a week.*
- *My flat is small, **so** I don't invite many friends over.*

### Writing Task 2 · trình bày hai mặt

- *Social media connects people around the world, **but** it also spreads false information quickly.*
- *Urban growth creates jobs; **however**, it puts heavy pressure on housing.*
- *Cities attract investment, **so** young people keep moving there.*

### Kết hợp câu ghép và câu phức

*Although education requires large investment, the long-term returns are high, **so** governments should fund schools properly.* Câu này có mệnh đề phụ (although) và hai mệnh đề độc lập nối bằng so.

## Tự kiểm tra

<!-- learning-block: compound-sentence-check-1 -->

<!-- learning-block: compound-sentence-check-2 -->

<!-- learning-block: compound-sentence-check-3 -->

**Câu 4. Sửa lỗi dấu câu, viết ra giấy trước rồi mới đọc đáp án.**

*Technology is advancing rapidly, however many older people are left behind.*

Đáp án: *Technology is advancing rapidly; **however**, many older people are left behind.* Cũng có thể tách thành hai câu: *... rapidly. However, many ...*
