"""Rebuild the Arduino-ESP32 4.0.0 S31 acoustic archive from the pinned Espressif components."""
import argparse
import concurrent.futures
import json
from pathlib import Path
import subprocess
import tempfile


HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--components", required=True, type=Path, help="directory containing the three espressif__ component folders")
    parser.add_argument("--sdk", required=True, type=Path, help="Arduino esp32s31-libs/4.0.0")
    parser.add_argument("--bin", required=True, type=Path, help="Arduino esp-rv32/2512/bin")
    parser.add_argument("--jobs", type=int, default=4)
    args = parser.parse_args()
    components, sdk = args.components.resolve(), args.sdk.resolve()
    prefix = str(args.bin.resolve() / "riscv32-esp-elf-")
    plan = json.loads((HERE / "objects.json").read_text())
    inputs = json.loads((HERE / "component-hashes.json").read_text())
    for component, digest in inputs.items():
        if (components / component / ".component_hash").read_text().strip() != digest:
            parser.error(f"{component} differs from the selected Espressif release")
    sdk_flags = sdk / "flags"
    include = ["-I" + str(HERE / "generated"), *["-I" + str(components / p) for p in plan["includes"]]]
    common = ["@" + str(sdk_flags / "defines"), "-iprefix", str(sdk / "include") + "/",
              "@" + str(sdk_flags / "includes"), "-I" + str(sdk / "qio_opi/include"), *include]
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        jobs = []
        objects = []
        for component, sources in plan["sources"].items():
            for source in sources:
                src = components / component / source
                obj = work / (component.split("__")[1] + "_" + src.name + ".o")
                objects.append(obj)
                language = {".cpp": "cpp", ".S": "S", ".c": "c"}[src.suffix]
                compiler = "g++" if language == "cpp" else "gcc"
                flags = ["@" + str(sdk_flags / (language + "_flags")), *common, "-g0", "-O3"]
                if language == "cpp":
                    flags.extend(["-fno-exceptions", "-ffast-math"])
                jobs.append([prefix + compiler, *flags, "-c", str(src), "-o", str(obj)])
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as executor:
            for result in executor.map(lambda cmd: subprocess.run(cmd, capture_output=True), jobs):
                if result.returncode:
                    raise SystemExit(result.stderr.decode(errors="replace"))
        archives = {components / "espressif__esp-sr/lib/esp32s31" / name: members
                    for name, members in plan["archives"].items()}
        archives[components / "espressif__esp-dl/fbs_loader/lib/esp32s31/libfbs_model.a"] = ["fbs_model.cpp.obj"]
        for archive, members in archives.items():
            extracted = work / archive.stem
            extracted.mkdir()
            subprocess.run([prefix + "ar", "x", str(archive), *members], cwd=extracted, check=True)
            for member in members:
                obj = work / (archive.stem + "_" + member)
                (extracted / member).rename(obj)
                subprocess.run([prefix + "objcopy", "--strip-debug", str(obj)], check=True)
                objects.append(obj)
        output = ROOT / "src/esp32s31/libNicePartnerS31AFE.a"
        # Replace only after the complete archive succeeds, so a failed rebuild is safe to retry.
        archive = work / output.name
        subprocess.run([prefix + "ar", "rcsD", str(archive), *[str(p.name) for p in objects]], cwd=work, check=True)
        output.write_bytes(archive.read_bytes())
        print(f"{output} ({output.stat().st_size} bytes, {len(objects)} objects)")


if __name__ == "__main__":
    main()
