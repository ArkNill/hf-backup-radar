"""Builds stub_hf-0.0.0-py3-none-any.whl with zipfile only (no setuptools, no network).

usage: python -I make_wheel.py <output dir>   -> prints the wheel path

`pip install --no-index --no-deps <wheel>` then creates the `hf` console script; on Windows pip writes the same
kind of hf.exe launcher as the real huggingface_hub install, which a .cmd shim would not represent.
"""

import base64
import hashlib
import os
import sys
import zipfile

NAME = "stub_hf"
VERSION = "0.0.0"
DIST_INFO = f"{NAME}-{VERSION}.dist-info"


def _record_line(arcname, data):
    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
    return f"{arcname},sha256={digest},{len(data)}"


def build(out_dir):
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "stub_hf.py"), "rb") as fh:
        module = fh.read()
    files = [
        ("stub_hf.py", module),
        (
            DIST_INFO + "/METADATA",
            f"Metadata-Version: 2.1\nName: stub-hf\nVersion: {VERSION}\nSummary: Stand-in for the hf CLI\n".encode(),
        ),
        (
            DIST_INFO + "/WHEEL",
            b"Wheel-Version: 1.0\nGenerator: make_wheel.py\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        ),
        (DIST_INFO + "/entry_points.txt", b"[console_scripts]\nhf = stub_hf:main\n"),
    ]
    record = "\n".join([_record_line(a, d) for a, d in files] + [DIST_INFO + "/RECORD,,", ""])
    files.append((DIST_INFO + "/RECORD", record.encode("utf-8")))

    os.makedirs(out_dir, exist_ok=True)
    wheel = os.path.join(out_dir, f"{NAME}-{VERSION}-py3-none-any.whl")
    tmp = wheel + ".part"
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zf:
        for arcname, data in files:
            # Fixed timestamp keeps the wheel byte-identical between builds.
            info = zipfile.ZipInfo(arcname, date_time=(2020, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, data)
    os.replace(tmp, wheel)
    return wheel


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.stderr.write("usage: make_wheel.py <output dir>\n")
        sys.exit(2)
    print(build(sys.argv[1]))
