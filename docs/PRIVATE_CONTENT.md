# Lesson content kept out of the public repo

This repo is public. Lesson content that carries answer keys is moving to the
private repo `aver-noi-dung`; the server reads it from a private Storage bucket.
The move is gradual: until a group of files is removed here, the copy in this
repo is still served.

| Piece | Where |
|---|---|
| Original files | private repo `aver-noi-dung`, same paths as here |
| List of files (path, sha256, size) | `backend/content_private_manifest.json` |
| Bytes on the server | bucket `private-content`, one gzip object per sha256, never overwritten |
| Reader and background copy | `backend/services/private_content.py` |
| Check and upload | `backend/scripts/publish_private_content.py` |

Rules for a reader:

- Read through `private_content.store`. It checks the sha256 of every source and
  reads disk only; a request never calls Storage.
- A listed file that is not on the server yet is a 503 (`content_unavailable`).
  Only a path the manifest does not list may become a 404, and a missing version
  never falls back to another version of the lesson.
- CI here uses invented samples only, because its log is public. The rules the
  real files must meet (counts, matching keys, clip times, media present) are in
  `backend/scripts/private_content_rules.py`; `--check` below runs them.

While the files are still here, CI runs `--check` on them. After they leave,
nothing here notices a reader that would refuse the real files, so before each
promotion that changes a lesson reader (`listening_source_*`, `grammar_lesson_*`,
`advanced_vocab_service`, `course_option_order`), run `--check` on the exact
commit to be released, with `--source` set to the private copy.

## Editing a listed file

1. Edit it in `aver-noi-dung` (and here, while the file is still in this repo).
2. From `backend/`, run
   `python -m scripts.publish_private_content --source <content folder> --write-manifest`
   and commit the manifest with the change. Then run it with `--check`: it writes
   nothing and names every file that breaks a rule.
3. Before the new manifest reaches an environment, the owner approves the upload
   for that environment, then run the same script with
   `--execute --project-ref <ref>`. It runs the content check first and stops
   when the check is red. Use `--create-bucket` the first time only.
4. As an admin, open `/health/runtime` and check that `private_content` shows
   `storage_complete: true`. The server log also prints
   `[private-content] storage verified n/n`.

For local work without the files in this repo, set `AVER_CONTENT_DIR` to the
root of an `aver-noi-dung` checkout. The server and the import scripts read the
same setting. `--source` above stays the `backend/content` folder inside it.
Scripts read the shell environment, not `backend/.env`, so `export` it first.
