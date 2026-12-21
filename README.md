# HF Backup Radar

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

> [한국어 문서](README.ko.md) · [llms.txt](llms.txt)

Finds the Hugging Face model repos that could end up behind a registration wall, or be taken down, if the U.S. TRACE Act becomes law, and generates commit-pinned backup commands for the ones you pick. The list is a single HTML file; the scanner that builds it only reads the public Hub API.

**Open the list: <https://arknill.github.io/hf-backup-radar/>** (snapshot of 2026-12-14)

To use it offline, save the page above with Ctrl+S (as "Webpage, HTML Only"), or use the "Download raw file" button on [`dist/hf-atrisk.html`](dist/hf-atrisk.html), then double-click the file. There is nothing to install, and the page sends no request anywhere until you press a button. The interface is in Korean for now.

![The list view](assets/screenshot.png)

This is not legal advice, and the project is not affiliated with Hugging Face.

## Why this exists

This repo was built to answer one question from a Korean online community (translated):

> If a bill regulating Hugging Face comes in, it would be nice to have a backup helper, as a GUI or a list, that searches for the projects likely to be deleted or made private and links straight to them.

The question asks for four things. Each is answered as follows.

| What the question asks for | In this repo | How |
|---|---|---|
| **Find** the projects likely to be deleted or made private | The scanner (`scan.ts`) and the snapshot it produces | Criteria are taken from the bill text, and "who uploaded it" and "what is it derived from" are looked up through the public Hub API. The result is not a hand-picked recommendation list: every row records which rule it matched |
| **Link straight** to them | Links in the list, and live search | One click to the repo, to the original model, to a direct download address for each file, and to the same-name repo on ModelScope. Anything not in the list can be searched on the Hub from the page and added |
| **A GUI or a list** | `dist/hf-atrisk.html` | One HTML file with nothing to install. Filter, sort, expand and tick. The same list is also there as `list.md` and `list.csv` |
| **A backup helper** | Commands, scripts, a manifest, a status check | It generates the download and verification commands for what you ticked, and later tells you whether those repos have vanished or changed |

The premise of the question was checked too. The "bill" is the TRACE Act, introduced in the U.S. House on 2026-12-09. Read closely, it does not order models deleted; it makes platforms register the identity of people who upload and download. The worry about deletion is still well founded: to keep its safe harbor a platform must gate or remove a reported model within 10 business days, and an individual uploader must submit a government ID. So the list is built on "which repos fall under those clauses", and it puts quantizations and fine-tunes uploaded by individuals first. Originals usually exist elsewhere as well; those exist only as long as one account keeps them.

What it does not do:

- **It does not download for you.** Downloading happens on your own machine with the official `hf` command. This repo holds no model files and redistributes none.
- **It does not predict what will disappear.** The signals on each row state which clause of the bill applies. They are evidence.
- **It does not get around registration.** Once a law requires registration for a repo, you register to download it. This tool helps you take a copy before that.

[Model Bunker](https://github.com/SaschaHeyer/model-bunker), published around the same time, is a set of scripts that archives a hand-picked catalog of models by hardware tier. The approach differs: it chooses what to keep for you, and this repo finds what is affected.

## Read this first

- The TRACE Act was **introduced** in the U.S. House on 2026-12-09. **It has not passed.**
- It does not order anyone to delete models. It makes platforms **collect the identity of people who upload or download covered models**.
- Repos can still disappear for two reasons. An individual uploader would have to hand over a government ID, and a platform keeps its safe harbor only if it gates or removes a reported model within 10 business days.
- The parameter count above which a model is covered has not been set. This list is a set of candidates, not a determination.

Section-by-section references are under [What the bill actually says](#what-the-bill-actually-says).

## What it does

- **Browse**: 600 repos, filterable by risk label, tier, relation, country, account type and format, sortable by any column. A repo name links straight to Hugging Face.
- **Generate backup commands**: an `hf download` line and a verification line per selected repo. The commit hash from the snapshot is pinned, so you get the same files even if the repo changes later (a row whose commit is unknown, such as some added by live search, gets no `--revision`).
- **Pick files**: expanding a row shows each file with its size, sha256 and a direct download link. In a GGUF repo you can take a single quantization.
- **Export**: copy the commands, save a `backup.sh`, save a `manifest.json` (repo, commit, per-file sha256), or copy a Markdown list.
- **Live search**: look up repos that are not in the list directly on the Hub API (derivatives of a model, a keyword, or an uploader).
- **Status check**: see whether the repos you selected have since vanished, become gated, or changed.

## Use it

1. Open [the page](https://arknill.github.io/hf-backup-radar/) or your downloaded `dist/hf-atrisk.html`.
2. Narrow the list with the filters and tick the repos you want. For a GGUF repo, expand the row and tick only the quantization you use.
3. Press `명령 복사` (copy commands) and paste into a terminal. The `hf` command comes from `pip install -U huggingface_hub`.
4. Later, press `선택 상태 확인` (check selected) on the same page to see what has disappeared or changed.

Installation and running are described per operating system under [On Windows](#on-windows) and [On Ubuntu (Linux)](#on-ubuntu-linux). What was actually run on each is in [What was verified on each platform](#what-was-verified-on-each-platform).

The generated commands look like this (with real values in place of `<…>`):

```
hf download <repo> --revision "<commit>" --local-dir "./hf-backup/<repo>"
hf cache verify <repo> --revision "<commit>" --local-dir "./hf-backup/<repo>"
```

When you pick files, `--include "<file>"` is added, together with the model card and config files (`README.md`, `LICENSE*`, `*.json`). The same lines can be pasted into PowerShell, Command Prompt or bash as they are.

- With a partial pick, the verify command warns that "remote file(s) are missing locally". That refers to the files you did not pick; the checksums of what you downloaded are still compared.
- Sizes use decimal units, as on the Hugging Face website (1 GB = 10⁹ bytes).
- Files whose names contain quote characters or glob characters (`[ ] * ?`) and the like are left out of generated commands, because a shell or the `--include` pattern matcher could read them differently. Use the direct download link for those.
- If disk space is the problem, saving only `manifest.json` is still useful: once an original is gone, you can check a copy obtained elsewhere against the recorded sha256.
- Every model keeps its own license. Check it before you redistribute anything.

## On Windows

**1. Install `hf`.** Run one of these in PowerShell:

```
powershell -ExecutionPolicy ByPass -c "irm https://hf.co/cli/install.ps1 | iex"
```

```
py -m pip install -U huggingface_hub
```

Open a new window and check that `hf version` prints a version. If `hf` is not found, Python's `Scripts` folder is not on your PATH; `where.exe hf` shows whether it can be located.

**2. Paste the commands.** The lines from `명령 복사` (copy commands) work as they are in PowerShell and in Command Prompt.

**3. Use a script for many items.** Choose `PowerShell (윈도우)` in the selection bar, press `backup.ps1 저장`, then run it from the folder you saved it in:

```
powershell -ExecutionPolicy Bypass -File .\backup.ps1
```

A script downloaded with a browser does not run under the default Windows settings, which is why `-ExecutionPolicy Bypass` is needed. The script keeps going when an item fails and lists the failures at the end. `backup.sh` is for Linux, macOS, WSL and Git Bash.

**4. Choose the destination folder.** A short absolute path such as `D:/hf-backup` is best. `D:\hf-backup` and `\\nas\share\hf` are accepted too and converted to forward slashes.

- A relative path (`./hf-backup`) is relative to the current folder of the terminal that runs the command. An administrator PowerShell starts in `C:\Windows\System32`.
- A drive formatted as FAT32 cannot hold a file larger than 4 GB. Use an NTFS or exFAT drive.
- `hf` can still download when the full path exceeds 260 characters, but File Explorer and other programs may not be able to open that file.
- Avoid folders that OneDrive syncs, or the downloaded files become upload candidates.
- A repo file whose name contains characters Windows does not allow cannot be downloaded on Windows. The page marks such files.

## On Ubuntu (Linux)

**1. Install `hf`.** Run one of these in a terminal:

```
curl -LsSf https://hf.co/cli/install.sh | bash
```

```
python3 -m venv ~/.venvs/hf
~/.venvs/hf/bin/pip install -U huggingface_hub
```

The first is Hugging Face's official installer. If you install with pip as in the second, use a virtual environment: recent Ubuntu releases refuse a direct `pip install` into the system Python with an `externally-managed-environment` error. If `venv` is reported missing, install it first with `sudo apt install python3-venv`. With a virtual environment, put `~/.venvs/hf/bin` on your PATH or call `~/.venvs/hf/bin/hf` directly. Open a new terminal and check that `hf version` prints a version.

**2. Open the page.** Open the downloaded `hf-atrisk.html` in a browser, or run `xdg-open hf-atrisk.html`.

**3. Paste the commands.** Paste the lines from `명령 복사` (copy commands) into the terminal as they are. They are character for character the same lines used on Windows.

**4. Use a script for many items.** Choose `bash (리눅스 · macOS · WSL)` in the selection bar, press `backup.sh 저장`, then run it from the folder you saved it in:

```
bash backup.sh
```

The script keeps going when an item fails and lists the failures at the end. Its exit code is 1 if anything failed.

**5. Choose the destination folder.** An absolute path such as `/data/hf-backup` is best.

- A relative path (`./hf-backup`) is relative to the current folder of the terminal that runs the command.
- A leading `~` is not accepted. The path is quoted inside the command, so the shell would not expand it to your home folder. Write it out, as in `/home/<user>/hf-backup`.
- An external drive is usually mounted under `/media/<user>/<drive name>`. If it is formatted as FAT32, the 4 GB per-file limit applies on Linux too.
- Do not run the commands with `sudo`. The files would end up owned by root, and an `hf` installed in a virtual environment would not be found.

## What was verified on each platform

As of 2026-12-14. Ubuntu means the development machine (24.04) and a GitHub Actions runner (26.04); Windows means a GitHub Actions runner (`windows-latest`, build 26100). Everything below was actually executed there.

| Check | Ubuntu | Windows |
|---|---|---|
| Scanner self-test, 189 checks | pass (Node.js 22 and 24, Bun) | pass (Node.js 22 and 24, Bun) |
| Page logic, 365 checks | pass | pass |
| Driving the page in a browser | Chrome, pass | Chrome and Edge, pass |
| Generated command lines run in a shell, arguments received by `hf` compared | bash, PowerShell 7 | Windows PowerShell 5.1, PowerShell 7, Command Prompt (code pages 65001 and 949), Git Bash |
| Script runs (all good, failed download, missing file, failed verification) | `backup.sh` (bash), `backup.ps1` (PowerShell 7) | `backup.ps1` (5.1 and 7), `backup.sh` (Git Bash) |
| Real download with `hf`, sha256 compared | pass (`hf` 1.4.1) | pass (`hf` 2.7.0, from each of three shells) |
| Full scan (about 1,800 requests) | pass | not run (self-test only) |

The full scan that was not run on Windows is needed only to rebuild the list, not to browse it or to download. Everything else that was not verified is under [Limitations](#limitations).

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

You need [Bun](https://bun.sh) or a current Node.js 22 or 24. There are no packages to install. The commands below are the same in PowerShell, Command Prompt and bash.

```
bun scan.ts --modelscope
```

With Node.js it is `node scan.ts --modelscope` (on an older 22.x that reports a TypeScript-related error, use `node --experimental-strip-types scan.ts --modelscope`). To scan only a few accounts, quote the list:

```
bun scan.ts --only "Qwen,deepseek-ai" --max-rows 80
bun scan.ts --help
```

- Requests are anonymous, one at a time, 1.1 seconds apart. A run from scratch makes about 1,800 requests and takes 40 to 45 minutes.
- On HTTP 429 or 403 the scanner stops immediately with exit code 3. It does not retry or work around the block. Responses are kept in `.cache/`, so a later run picks up where it stopped.
- Use `--refresh`, or delete `.cache/`, to fetch everything again.
- `--modelscope` checks whether a repo with the same name as each origin repo exists on ModelScope.
- Output goes to the repo's `dist/`: `snapshot.json`, `snapshot.js`, `list.md`, `list.csv`, `hf-atrisk.html`. Wherever you run it from, `dist/` and `.cache/` are created next to `scan.ts`. `list.csv` carries a UTF-8 BOM so that Excel opens it correctly.
- Outputs are written to temporary files and swapped in together. If `list.csv` is open in Excel the swap cannot happen and the run stops; close Excel and run again, and the cache makes it finish without new requests.
- Exit codes: 0 ok, 1 error, 2 usage error, 3 stopped on 429/403, 4 nothing to write (every request failed or there are no rows; the existing `dist/` is left alone), 130 interrupted with Ctrl+C.
- Behind a corporate proxy or TLS inspection every request can fail; the error then includes the underlying cause code. Node.js does not use the system proxy settings.

When only the page (`index.html`) has changed, `bun scan.ts --html-only` rebuilds `dist/hf-atrisk.html` from the existing `dist/snapshot.json`. It makes no request and leaves the snapshot's observation time as it was.

The public page is `index.html` on the `gh-pages` branch. It is the same file as `dist/hf-atrisk.html`. The steps below are the same in PowerShell and bash; in Command Prompt use `copy` instead of `cp`.

```
git worktree add .tmp/pages gh-pages
cp dist/hf-atrisk.html .tmp/pages/index.html
git -C .tmp/pages commit -am "publish snapshot YYYY-MM-DD"
git push origin gh-pages
git worktree remove .tmp/pages
```

## Tests

```
node tests/run.mjs
```

`npm test` does the same. There is nothing to install, and the suites below run one after another without network access. With Node.js 22 or later, Chrome or Edge, and Python 3 everything runs; a suite whose requirement is missing is skipped. Temporary files go to `.tmp/test` only.

| Suite | What it checks |
|---|---|
| `scan-node`, `scan-bun` | The scanner's 189 offline checks (same as `bun scan.ts --self-test`) |
| `gui-logic` | 365 checks of the page logic: filters, sorting, classification, the risk rule, command and script generation, warnings, request pacing |
| `gui-test` | 46 checks that drive the page in a headless browser. Chrome and Edge are found automatically; `CHROME_PATH` overrides the choice |
| `shell-args` | Runs the generated commands and scripts in real shells against a stub `hf` and compares the arguments `hf` receives with the intended ones, exactly. Runs in every shell that is present (Windows PowerShell 5.1, PowerShell 7, Command Prompt, bash) |

A single suite can be run with, for example, `node tests/run.mjs --only gui-test`. The stub `hf` is installed only into a venv under `.tmp/test` and never touches a real `hf`.

The tests that contact Hugging Face are separate and are not part of the normal run:

- `node tests/gui-live.mjs dist/hf-atrisk.html .tmp/test Qwen/Qwen3-8B`: 11 checks of the live features (5 requests).
- `tests/e2e-download.mjs`: downloads one file with the real `hf` using the commands the page generates and checks its sha256.

GitHub Actions runs the four suites on Linux and Windows runners for every push and pull request. Labelling a pull request `e2e` also runs the real-download test on a Windows runner.

## Limitations

- The bill is at the introduction stage and has no parameter threshold. The `가정 임계값` (assumed threshold) filter on the page is there for you to try your own value.
- The snapshot favors the most downloaded repos. There are tens of thousands of derivative repos and they are not all listed. Use live search for the rest. Rows added by live search have no account-type lookup, so their risk label can come out lower.
- Lineage depends on the `base_model` metadata that uploaders write. A repo without it is caught only as `name_only`, or missed.
- Account type is a proxy. Some company labs publish from user-type accounts (`ai-forever`, `rednote-hilab`).
- The ModelScope check only tests whether a repo of the same name exists. It does not compare contents or confirm who uploaded it.
- Gated repos still require you to accept their terms on the Hub.
- The interface is Korean only. It was tested in Chrome and Edge; Firefox and Safari were not tested.
- The commands and `backup.ps1` were tested on GitHub Actions Windows runners in Windows PowerShell 5.1, PowerShell 7 and Command Prompt, including a real download with `hf` 2.7.0 whose sha256 was compared. Real FAT32 media, antivirus or OneDrive holding a file, and Windows with long paths disabled were not tested (the runner had long paths enabled; a 287-character path downloaded and verified there).

## Files

| File | Role |
|---|---|
| `dist/hf-atrisk.html` | The page, with the snapshot embedded. Same file as the public page |
| `dist/list.md`, `list.csv`, `snapshot.json` | The same list as Markdown, CSV and raw data |
| `index.html` | Page source. Reads `snapshot.js` from the same folder when present |
| `scan.ts`, `src/` | Scanner entry point and modules (arguments, HTTP, lineage, stages, output). No dependencies |
| `seeds.json` | Seed accounts and keywords |
| `schema.ts` | Snapshot and manifest formats, and the risk rule |
| `tests/`, `fixtures/` | Tests (`tests/run.mjs` runs them all) and sample data |
| `package.json`, `.github/workflows/ci.yml` | `npm test` as a one-liner, and CI on Linux and Windows |

## Sources

- Bill text, sponsor's copy (2026-12-07): <https://d12t4t5x3vyizu.cloudfront.net/gottheimer.house.gov/uploads/2026/12/TRACE_Act_xml.pdf>
- Sponsor's press release (2026-12-09): <https://gottheimer.house.gov/posts/release-gottheimer-moolenaar-introduce-bipartisan-legislation-to-stop-cybercriminals-from-using-open-source-ai-hacking-tools>
- FEOC definition: <https://www.law.cornell.edu/uscode/text/42/18741>
- Covered nation definition: <https://www.law.cornell.edu/uscode/text/10/4872>
- Hub API behavior (listing, the `base_model` filter, `expand[]`, rate-limit headers, CORS) was established by live calls on 2026-12-14, not from documentation.

## License

The code is [MITNC-1.0](LICENSE) (MIT + No Claude). The snapshot contains repository metadata that the Hub publishes; each model remains under the license of its own repo.
