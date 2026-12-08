"""Pack ESP-SR's Hi, ESP WakeNet model for ESP32-P4 and ESP32-S31 Arduino builds."""
import argparse
import hashlib
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.request import urlopen


REVISION = "bb552f1a559396a17681299cb3e199a0f1a4520a"
FILES = {
    "pack_model.py": "fe753aa8e64f6442459362bb71d29ec714cb271e4aa476b5b3807864ea318346",
    "wakenet_model/wn9_hiesp/_MODEL_INFO_": "5fa834ea17d00c410bc407f0033b073d93944ad96586e0e437b71d5eb656aa59",
    "wakenet_model/wn9_hiesp/wn9_data": "2e9c1f0e7d6ecd8632baef7471896897478e49e49c1c54dcece635f54f456879",
    "wakenet_model/wn9_hiesp/wn9_index": "da36d558d0a378c0a7bdd8348a721b5898c2aa9aef27951f613cc71f7cb7c5cd",
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="path to build/srmodels.bin")
    parser.add_argument("--source", type=Path, help="optional local copy of the pinned esp-sr repository")
    parser.add_argument("--model-dir", type=Path, help="local compatible wn9_<name> model directory")
    args = parser.parse_args()
    custom = args.model_dir
    name = custom.name if custom else "wn9_hiesp"
    if not re.fullmatch(r"wn9_[A-Za-z0-9_]{1,27}", name):
        parser.error("Use a WakeNet9 directory named wn9_<name> (at most 31 ASCII bytes)")
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        stage = work / "stage"
        model = stage / name
        model.mkdir(parents=True)
        for key, expected in FILES.items():
            if custom and key != "pack_model.py":
                continue
            if args.source:
                data = (args.source / "model" / key).read_bytes()
            else:
                url = f"https://raw.githubusercontent.com/espressif/esp-sr/{REVISION}/model/{key}"
                with urlopen(url, timeout=30) as response:
                    data = response.read()
            if hashlib.sha256(data).hexdigest() != expected:
                raise ValueError(f"ESP-SR asset differs from the pinned version: {key}")
            destination = work / key if key == "pack_model.py" else model / Path(key).name
            destination.write_bytes(data)
        if custom:
            required = {"_MODEL_INFO_", "wn9_data", "wn9_index"}
            entries = sorted(custom.iterdir(), key=lambda p: p.name)
            if not required.issubset(entry.name for entry in entries):
                parser.error("WakeNet9 requires _MODEL_INFO_, wn9_data and wn9_index")
            size = 40 + 40 * len(entries)
            for entry in entries:
                if not entry.is_file() or entry.is_symlink() or not re.fullmatch(r"[A-Za-z0-9_.-]{1,31}", entry.name):
                    parser.error(f"Unsupported model file: {entry}")
                length = entry.stat().st_size
                size += length
                if not length or size > 0x3E0000:
                    parser.error("Model contains an empty file or exceeds the 0x3E0000-byte model partition")
                (model / entry.name).write_bytes(entry.read_bytes())
        image = work / "srmodels.bin"
        subprocess.run([sys.executable, str(work / "pack_model.py"), "-m", str(stage), "-o", str(image)], check=True)
        content = image.read_bytes()
        if len(content) > 0x3E0000 or not content.startswith(b"\x01\x00\x00\x00" + name.encode() + b"\x00"):
            raise ValueError("Unexpected ESP-SR image header or size")
        if not custom and len(content) != 291142:
            raise ValueError("Unexpected preset WakeNet9 image size")
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_bytes(content)
        print(f"{args.output} ({len(content)} bytes, {name})")


if __name__ == "__main__":
    main()
