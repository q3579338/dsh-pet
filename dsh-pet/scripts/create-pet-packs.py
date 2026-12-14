"""Build the character downloads from the source projects' verified media packs."""
import argparse
import hashlib
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from PIL import Image

TAG = "pet-packs-v1"
ROOT = Path(__file__).resolve().parents[1]
BUILT_INS = ("maixiaowen", "yellow-chick", "dalmatian")


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def pack_role(source, role, hashes, destination):
    config_name = f"{role}-config.json"
    config = json.loads((source / config_name).read_bytes())
    assert len(config["pets"]) == 1 and config["pets"][0]["id"] == role
    assert config["pets"][0]["display"] == "none"
    members = {}
    for raw, digest in hashes.items():
        name = raw.removeprefix("pet/")
        relative = Path(name)
        if not relative.parts or not relative.parts[0].startswith(role + "-"):
            continue
        assert not relative.is_absolute() and ".." not in relative.parts
        file = source / relative
        data = file.read_bytes()
        if sha256(data) != digest:
            raise ValueError(f"Source media changed: {file}")
        members[relative.as_posix()] = data
    assert config_name in members and f"{role}-avatar.png" in members
    output = destination / f"{role}-v1.zip"
    with ZipFile(output, "w") as archive:
        for name, data in sorted(members.items()):
            archive.writestr(ZipInfo(name), data, compress_type=ZIP_DEFLATED, compresslevel=3)
    preview = ROOT / "assets/pet-catalog" / f"{role}.png"
    preview.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(source / f"{role}-avatar.png") as avatar:
        avatar.convert("RGBA").resize((128, 128), Image.Resampling.LANCZOS).save(preview, optimize=True)
    compressed = output.read_bytes()
    return {
        "id": role, "name": config["pets"][0]["name"], "bundled": role in BUILT_INS,
        "file": output.name, "bytes": len(compressed), "sha256": sha256(compressed),
        "mediaBytes": sum(map(len, members.values())), "files": len(members),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("projects", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    entries = []
    for project in [*(f"{role}-pet" for role in BUILT_INS), "delta-companion-concepts/animations"]:
        pack = args.projects / project / "pack"
        source = pack / "pet"
        hashes = json.loads((pack / "asset-hashes.json").read_bytes())
        for file in sorted(source.glob("*-config.json")):
            role = file.name.removesuffix("-config.json")
            entries.append(pack_role(source, role, hashes, args.output))
    assert len(entries) == len({pack["id"] for pack in entries})
    manifest = {"version": 1, "tag": TAG, "packs": entries}
    (ROOT / "assets/pet-catalog.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"{len(entries)} verified archives")


if __name__ == "__main__":
    main()
