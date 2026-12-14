"""Stand-in for the Hugging Face `hf` CLI used by the shell tests. Standard library only, no network.

Every call appends {"argv": [...]} (the arguments after the program name) as one UTF-8 JSON line to the file
named by STUB_HF_LOG. Behaviour is driven by environment variables:

  STUB_HF_FAIL         comma-separated repo ids whose `download` exits 1
  STUB_HF_FAIL_VERIFY  comma-separated repo ids whose `cache verify` exits 1
  STUB_HF_TOUCH=1      `download` creates an empty file under --local-dir for every --include value without
                       glob characters (* ? [), so a script's "file exists" checks can pass
  STUB_HF_SKIP_TOUCH   comma-separated repo ids for which no file is created
"""

import json
import os
import sys

GLOB_CHARS = set("*?[")


def _ids(name):
    return {s.strip() for s in os.environ.get(name, "").split(",") if s.strip()}


def _log(argv):
    path = os.environ.get("STUB_HF_LOG")
    if not path:
        return
    # ensure_ascii keeps the file plain ASCII; a mis-decoded argument still shows up as a \udcXX escape.
    with open(path, "a", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps({"argv": argv}, ensure_ascii=True) + "\n")


def _options(args):
    """Collects --name value and --name=value pairs; repeated options keep every value in order."""
    opts = {}
    positional = []
    i = 0
    while i < len(args):
        a = args[i]
        if a.startswith("--"):
            if "=" in a:
                key, value = a[2:].split("=", 1)
            elif i + 1 < len(args):
                key, value = a[2:], args[i + 1]
                i += 1
            else:
                key, value = a[2:], ""
            opts.setdefault(key, []).append(value)
        else:
            positional.append(a)
        i += 1
    return positional, opts


def _download(args):
    positional, opts = _options(args)
    repo = positional[0] if positional else ""
    if repo in _ids("STUB_HF_FAIL"):
        sys.stderr.write(f"stub-hf: simulated download failure for {repo}\n")
        return 1
    local_dir = (opts.get("local-dir") or [""])[-1]
    if os.environ.get("STUB_HF_TOUCH") == "1" and local_dir and repo not in _ids("STUB_HF_SKIP_TOUCH"):
        for inc in opts.get("include", []):
            if not inc or GLOB_CHARS & set(inc):
                continue
            target = os.path.join(local_dir, *inc.split("/"))
            os.makedirs(os.path.dirname(target) or ".", exist_ok=True)
            open(target, "ab").close()
    print(f"stub-hf: downloaded {repo}")
    return 0


def _verify(args):
    positional, _ = _options(args)
    repo = positional[0] if positional else ""
    if repo in _ids("STUB_HF_FAIL_VERIFY"):
        sys.stderr.write(f"stub-hf: simulated verify failure for {repo}\n")
        return 1
    print(f"stub-hf: verified {repo}")
    return 0


def main():
    argv = sys.argv[1:]
    _log(argv)
    if argv[:1] == ["download"]:
        return _download(argv[1:])
    if argv[:2] == ["cache", "verify"]:
        return _verify(argv[2:])
    if argv[:1] in (["version"], ["--version"]):
        print("stub-hf 0.0.0")
        return 0
    sys.stderr.write(f"stub-hf: unsupported command {argv!r}\n")
    return 2


if __name__ == "__main__":
    sys.exit(main())
