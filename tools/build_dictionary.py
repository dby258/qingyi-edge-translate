#!/usr/bin/env python3
"""把 ECDICT 基础 CSV 转成可按 FNV-1a 哈希分片加载的紧凑本地词典。

用法:
  python tools/build_dictionary.py --csv path/to/ecdict.csv --out extension/dict

只保留 word 与 translation；CSV 中的字面量 \\n 转成真实换行。
每个分片是普通 UTF-8 JSON（不再内嵌 gzip），避免浏览器商店把嵌套压缩包判为无效上传。
生成的词典是 ECDICT（MIT）的衍生数据，随扩展保留其许可声明。
"""

from __future__ import annotations

import argparse
import csv
import json
from pathlib import Path


def fnv1a(text: str) -> int:
    value = 0x811C9DC5
    for byte in text.encode("utf-8"):
        value ^= byte
        value = (value * 0x01000193) & 0xFFFFFFFF
    return value


def build_dictionary(csv_path: Path, out_dir: Path, chunk_count: int) -> dict:
    if not 1 <= chunk_count <= 256:
        raise ValueError("chunk_count must be in [1, 256]")
    if out_dir.exists():
        # 只清理本脚本自己的生成物，不删除其它文件。
        for item in list(out_dir.glob("*.json.gz")) + [p for p in out_dir.glob("*.json") if p.name != "meta.json"]:
            item.unlink()
        meta_path = out_dir / "meta.json"
        if meta_path.exists():
            meta_path.unlink()
    out_dir.mkdir(parents=True, exist_ok=True)

    buckets: list[dict[str, str]] = [{} for _ in range(chunk_count)]
    entry_count = 0
    skipped_empty = 0
    duplicate_keys = 0
    with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        required = {"word", "translation"}
        if not reader.fieldnames or not required.issubset(reader.fieldnames):
            raise ValueError(f"CSV 缺少字段: {sorted(required - set(reader.fieldnames or []))}")
        for row in reader:
            word = (row.get("word") or "").strip()
            translation = (row.get("translation") or "").strip()
            if not word or not translation:
                skipped_empty += 1
                continue
            key = word.lower()
            bucket = buckets[fnv1a(key) % chunk_count]
            if key in bucket:
                duplicate_keys += 1
                continue
            bucket[key] = translation.replace("\\n", "\n")
            entry_count += 1

    files_written = 0
    for index, bucket in enumerate(buckets):
        if not bucket:
            continue
        payload = json.dumps(bucket, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
        # 文件名与 background.js 的十进制 padStart(2, "0") 保持一致。
        target = out_dir / f"{index:02d}.json"
        target.write_bytes(payload)
        files_written += 1

    meta = {
        "schema": 2,
        "name": "ECDICT basic",
        "entryCount": entry_count,
        "chunkCount": chunk_count,
        "hash": "fnv1a32-utf8",
        "encoding": "json",
        "license": "MIT",
        "source": "https://github.com/skywind3000/ECDICT",
    }
    (out_dir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        **meta,
        "filesWritten": files_written,
        "skippedEmpty": skipped_empty,
        "duplicateKeys": duplicate_keys,
        "totalBytes": sum(p.stat().st_size for p in out_dir.glob("*") if p.is_file()),
    }, ensure_ascii=False, indent=2))
    return meta


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--csv", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--chunks", type=int, default=256)
    args = parser.parse_args()
    build_dictionary(args.csv, args.out, args.chunks)


if __name__ == "__main__":
    main()
