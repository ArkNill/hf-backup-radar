# HF Backup Radar

> [한국어 문서](README.ko.md) · [llms.txt](llms.txt)

Finds the Hugging Face model repos that could end up behind a registration wall, or be taken down, if the U.S. TRACE Act becomes law, and generates commit-pinned backup commands for the ones you pick. The list is a single HTML file; the scanner that builds it only reads the public Hub API.

**Open the list: <https://arknill.github.io/hf-backup-radar/>** (snapshot of 2026-12-14)

To use it offline, download [`dist/hf-atrisk.html`](dist/hf-atrisk.html) and double-click it. There is nothing to install, and the page sends no request anywhere until you press a button. The interface is in Korean for now.

![The list view](assets/screenshot.png)

This is not legal advice, and the project is not affiliated with Hugging Face.

## Read this first

- The TRACE Act was **introduced** in the U.S. House on 2026-12-09. **It has not passed.**
- It does not order anyone to delete models. It makes platforms **collect the identity of people who upload or download covered models**.
- Repos can still disappear for two reasons. An individual uploader would have to hand over a government ID, and a platform keeps its safe harbor only if it gates or removes a reported model within 10 business days.
- The parameter count above which a model is covered has not been set. This list is a set of candidates, not a determination.

Section-by-section references are under [What the bill actually says](#what-the-bill-actually-says).

## What it does

- **Browse**: 600 repos, filterable by risk label, tier, relation, country, account type and format, sortable by any column. A repo name links straight to Hugging Face.
- **Generate backup commands**: an `hf download` line and a verification line per selected repo. The commit hash from the snapshot is pinned, so you get the same files even if the repo changes later.
- **Pick files**: expanding a row shows each file with its size, sha256 and a direct download link. In a GGUF repo you can take a single quantization.
- **Export**: copy the commands, save a `backup.sh`, save a `manifest.json` (repo, commit, per-file sha256), or copy a Markdown list.
- **Live search**: look up repos that are not in the list directly on the Hub API (derivatives of a model, a keyword, or an uploader).
- **Status check**: see whether the repos you selected have since vanished, become gated, or changed.

## Use it

1. Open [the page](https://arknill.github.io/hf-backup-radar/) or your downloaded `dist/hf-atrisk.html`.
2. Narrow the list with the filters and tick the repos you want. For a GGUF repo, expand the row and tick only the quantization you use.
3. Press `명령 복사` (copy commands) and paste into a terminal. The `hf` command comes from `pip install -U huggingface_hub`.
4. Later, press `선택 상태 확인` (check selected) on the same page to see what has disappeared or changed.

The generated commands look like this:

```
hf download <repo> --revision <commit> --local-dir "./hf-backup/<repo>"
hf cache verify <repo> --revision <commit> --local-dir "./hf-backup/<repo>"
```

When you pick files, `--include "<file>"` is added, together with the model card and config files (`README.md`, `LICENSE*`, `*.json`).

- With a partial pick, the verify command warns that "remote file(s) are missing locally". That refers to the files you did not pick; the checksums of what you downloaded are still compared.
- Sizes use decimal units, as on the Hugging Face website (1 GB = 10⁹ bytes).
- Files whose names contain quote characters or glob characters (`[ ] * ?`) and the like are left out of generated commands, because a shell or the `--include` pattern matcher could read them differently. Use the direct download link for those.
- If disk space is the problem, saving only `manifest.json` is still useful: once an original is gone, you can check a copy obtained elsewhere against the recorded sha256.
- Every model keeps its own license. Check it before you redistribute anything.

## What is in the current snapshot (2026-12-14 10:25 UTC)

| Item | Value |
|---|---|
| Seed accounts | 54 (China 44, Russia 9, Iran 1) |
| Candidates found | 4,366, of which the top 600 by 30-day downloads are listed |
| Total size | 136.0 TB |
| Tier | origin 249 (23.1 TB), derived 336 (111.2 TB), name-match 15 (1.6 TB) |
| Risk label | high 108 (43.8 TB), elevated 92, moderate 400 |
| Uploaded from user-type accounts | 184 of the 351 non-origin repos (52%) |
| Same-name repo on ModelScope | 182 of the 249 origin repos |
| Repos larger than 100 GB | 192 |

Downloading all 250 GGUF repos in full would take 103.9 TB (median 126 GB per repo). Taking one Q4_K_M file from each repo that has one comes to 2.35 TB across 172 repos. Picking the quantization you actually run is the realistic option.

The same list in other formats: [`dist/list.md`](dist/list.md) (top 100), [`dist/list.csv`](dist/list.csv) (all rows), [`dist/snapshot.json`](dist/snapshot.json) (raw data).

## How repos are selected

The scanner turns the bill text into the signals below. A signal says **which rule matched**. It is evidence, not a prediction.

| Signal | Meaning | Bill section |
|---|---|---|
| `origin_seed` | Uploaded by an account in [`seeds.json`](seeds.json) (an entity headquartered in a covered nation) | Sec. 2(f)(5)(A)(i) |
| `derived_lineage` | The `base_model` chain leads to a model from such an entity | Sec. 2(f)(5)(A)(ii), (f)(8) |
| `card_declares_base` | The repo's own metadata names a parent inside that lineage | Sec. 2(d)(3)(C) |
| `user_account` | The Hub account type is `user` | Sec. 2(a)(2)(A) |
| `safeguard_removed` | Its own name or tags, or an ancestor's name, match abliterated / uncensored style keywords | Sec. 2(f)(15)(B) |
| `cyber_keyword` | Name or tags contain an offensive-security keyword (weak signal) | Sec. 2(f)(5)(B)(iii), (f)(7) |
| `name_only` | Matched by family name only, with no lineage metadata (weak evidence) | n/a |

The risk label is a fixed rule (`riskOf` in [`schema.ts`](schema.ts)):

- **high** = not an origin repo, uploaded from a user-type account, and flagged `safeguard_removed` or `cyber_keyword`
- **elevated** = not an origin repo and uploaded from a user-type account, or flagged `safeguard_removed` or `cyber_keyword`
- **moderate** = everything else (origin repos, derivatives from organization accounts)

Origin repos are labelled moderate, but not because they are safe. Originals from Chinese labs usually also exist on ModelScope, so there is another route to them. A quantization or fine-tune uploaded by one person may exist nowhere else once that account deletes it.

### Search order

1. For each seed account, list its most downloaded repos (origin candidates).
2. For the top origin repos, list direct derivatives with the `base_model` filter, then go one level further down for fine-tunes and merges.
3. For repos found through keyword searches and per-task popularity lists, walk the `base_model` chain up to four levels. A repo that reaches a seed-account repo is kept as derived. One that does not is dropped, unless its name matches a seed model family, in which case it is kept as `name_only`.
4. Take the top 600 by 30-day downloads, then fetch each repo's file list, sizes, sha256 values and commit, and look up the uploader's account type.

### Seed accounts

The 54 accounts in [`seeds.json`](seeds.json) were chosen by publicly known headquarters location. **They are not a legal determination.** The bill borrows its definition of a "foreign entity of concern" from existing federal law, the core of which is an entity owned by, controlled by, or subject to the jurisdiction of the government of North Korea, China, Russia or Iran.

- Every handle was checked against the Hub API. Where an entry has an `evidence` URL, the link between the account and the entity was confirmed there. Where it has none, the Hub display name states the entity directly.
- xverse, DeepPavlov, HooshvareLab and PartAI are left out because their headquarters location could not be confirmed from a primary source. No account run by a North Korean entity was found.
- Add what is missing, remove what you disagree with, and run the scanner again.

## What the bill actually says

The reference is the copy of the bill published by the sponsor's office (dated 2026-12-07, 11 pages).

- **Status**: introduced in the U.S. House on 2026-12-09 (Gottheimer, Moolenaar). Not passed. The number H.R. 11301 and the referral to Energy and Commerce come from press reports; the number is blank in the sponsor's copy.
- **Nature**: a registration duty, not a deletion mandate. A downloader of a covered model gives name, country, affiliation, verified email and phone number, and payment information if applicable. An uploader gives a government ID if an individual, or formation documents and the verified identity of each beneficial owner if an organization (Sec. 2(a)).
- **Scope**: a model, agent or tool developed or provided by a foreign entity of concern (FEOC), or derived from such a model (Sec. 2(f)(5)(A)). A foundation model must in addition (1) be at or above a parameter level to be set by the Secretary of Commerce, (2) be designated by the Secretary, or (3) be declared by its uploader as trained, tuned or marketed for an offensive cyber operation or for developing a chemical, biological, radiological or nuclear weapon (Sec. 2(f)(5)(B)). Models from entities elsewhere are not covered, whatever their size.
- **FEOC**: taken from 42 U.S.C. 18741(a)(5). Its core is an entity owned by, controlled by, or subject to the jurisdiction or direction of the government of a covered nation. The covered nations are North Korea, China, Russia and Iran (10 U.S.C. 4872).
- **Derived**: anything created by fine-tuning, distilling, merging, quantizing or otherwise modifying the weights (Sec. 2(f)(8)). A GGUF conversion falls under this.
- **Threshold**: the parameter level is to be issued within one year of enactment (Sec. 2(c)). There is no number today.
- **Why repos could vanish**: to keep its safe harbor, a platform must require registration for a model, or remove it, within 10 business days of a user report or of learning that the model card or repo description clearly indicates a covered model (Sec. 2(d)(3)(C)). An individual uploader who does not want to submit an ID may also delete a repo or make it private.
- **What it does not do**: it does not authorize denying access to a compliant user, does not require registration for models that are not covered, and does not require review or approval before upload (Sec. 2(e)).

## Rebuild the snapshot

You need [Bun](https://bun.sh) or Node.js 22.6 or later. There are no packages to install.

```
bun scan.ts --modelscope                            # or: node --experimental-strip-types scan.ts --modelscope
bun scan.ts --only Qwen,deepseek-ai --max-rows 80   # a few accounts only
bun scan.ts --help
```

- Requests are anonymous, one at a time, 1.1 seconds apart. A run from scratch makes about 1,800 requests and takes 40 to 45 minutes.
- On HTTP 429 or 403 the scanner stops immediately with exit code 3. It does not retry or work around the block. Responses are kept in `.cache/`, so a later run picks up where it stopped.
- Use `--refresh`, or delete `.cache/`, to fetch everything again.
- `--modelscope` checks whether a repo with the same name as each origin repo exists on ModelScope.
- Output goes to `dist/`: `snapshot.json`, `snapshot.js`, `list.md`, `list.csv`, `hf-atrisk.html`.

The public page is `index.html` on the `gh-pages` branch. It is the same file as `dist/hf-atrisk.html`.

```
git worktree add .tmp/pages gh-pages
cp dist/hf-atrisk.html .tmp/pages/index.html
git -C .tmp/pages commit -am "publish snapshot YYYY-MM-DD"
git push origin gh-pages
git worktree remove .tmp/pages
```

## Tests

```
bun scan.ts --self-test                                                                   # scanner logic, 134 checks, no network
mkdir -p .tmp/test
node tests/gui-logic.mjs index.html fixtures/snapshot.sample.js .tmp/test tests/hf-resp   # GUI logic, 195 checks, no network
node tests/gui-test.mjs dist/hf-atrisk.html .tmp/test                                     # headless Chrome interaction, 31 checks, no network
node tests/gui-live.mjs dist/hf-atrisk.html .tmp/test Qwen/Qwen3-8B                       # live features, 11 checks, 5 real API calls
```

The last two need `google-chrome` and use only a throwaway profile under `.tmp/test`.

The 2026-12-14 snapshot was checked as follows:

- All four suites above passed.
- File counts and sizes in the snapshot matched `hf download --dry-run` for three repos.
- One real backup was run with the commands the page generated. `hf cache verify` passed, and the sha256 of the downloaded file matched the value recorded in the snapshot.

## Limitations

- The bill is at the introduction stage and has no parameter threshold. The `가정 임계값` (assumed threshold) filter on the page is there for you to try your own value.
- The snapshot favors the most downloaded repos. There are tens of thousands of derivative repos and they are not all listed. Use live search for the rest. Rows added by live search have no account-type lookup, so their risk label can come out lower.
- Lineage depends on the `base_model` metadata that uploaders write. A repo without it is caught only as `name_only`, or missed.
- Account type is a proxy. Some company labs publish from user-type accounts (`ai-forever`, `rednote-hilab`).
- The ModelScope check only tests whether a repo of the same name exists. It does not compare contents or confirm who uploaded it.
- Gated repos still require you to accept their terms on the Hub.
- The interface is Korean only. It was tested in Chrome; Firefox, Safari and pasting the commands into PowerShell were not tested.

## Files

| File | Role |
|---|---|
| `dist/hf-atrisk.html` | The page, with the snapshot embedded. Same file as the public page |
| `dist/list.md`, `list.csv`, `snapshot.json` | The same list as Markdown, CSV and raw data |
| `index.html` | Page source. Reads `snapshot.js` from the same folder when present |
| `scan.ts` | The scanner. No dependencies |
| `seeds.json` | Seed accounts and keywords |
| `schema.ts` | Snapshot and manifest formats, and the risk rule |
| `tests/`, `fixtures/` | Tests and sample data |

## Sources

- Bill text, sponsor's copy (2026-12-07): <https://d12t4t5x3vyizu.cloudfront.net/gottheimer.house.gov/uploads/2026/12/TRACE_Act_xml.pdf>
- Sponsor's press release (2026-12-09): <https://gottheimer.house.gov/posts/release-gottheimer-moolenaar-introduce-bipartisan-legislation-to-stop-cybercriminals-from-using-open-source-ai-hacking-tools>
- FEOC definition: <https://www.law.cornell.edu/uscode/text/42/18741>
- Covered nation definition: <https://www.law.cornell.edu/uscode/text/10/4872>
- Hub API behavior (listing, the `base_model` filter, `expand[]`, rate-limit headers, CORS) was established by live calls on 2026-12-14, not from documentation.

## License

The code is [MIT](LICENSE). The snapshot contains repository metadata that the Hub publishes; each model remains under the license of its own repo.
