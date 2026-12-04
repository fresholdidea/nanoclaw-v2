"""Colab environment and broker smoke-test job."""
from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import sys
from pathlib import Path


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Colab broker healthcheck job")
    ap.add_argument("--in-dir", default=os.environ.get("COLAB_JOB_IN", "/content/in"))
    ap.add_argument("--out-dir", default=os.environ.get("COLAB_JOB_OUT", "/content/out"))
    ap.add_argument("--params-file", default=os.environ.get("COLAB_JOB_PARAMS", ""))
    return ap.parse_known_args(argv)[0]


def total_memory_gb() -> float | None:
    meminfo = Path("/proc/meminfo")
    if meminfo.exists():
        for line in meminfo.read_text(encoding="utf-8").splitlines():
            if line.startswith("MemTotal:"):
                kb = int(line.split()[1])
                return round(kb / (1024 * 1024), 2)
    try:
        pages = os.sysconf("SC_PHYS_PAGES")
        page_size = os.sysconf("SC_PAGE_SIZE")
        if pages > 0 and page_size > 0:
            return round((pages * page_size) / (1024**3), 2)
    except (ValueError, OSError, AttributeError):
        pass
    return None


def gpu_info() -> dict[str, object]:
    try:
        import torch  # type: ignore[import-not-found]

        cuda_ok = bool(torch.cuda.is_available())
        if cuda_ok:
            props = torch.cuda.get_device_properties(0)
            return {
                "torch_version": torch.__version__,
                "cuda_available": True,
                "device_count": int(torch.cuda.device_count()),
                "device_name": str(torch.cuda.get_device_name(0)),
                "vram_gb": round(props.total_memory / (1024**3), 2),
            }
        return {"torch_version": torch.__version__, "cuda_available": False}
    except ImportError:
        return {"torch_version": None, "cuda_available": False}


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    in_dir = Path(args.in_dir)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    params_path = Path(args.params_file) if args.params_file else in_dir / "_params.json"
    params_payload: dict[str, object] = {}
    if params_path.is_file():
        params_payload = json.loads(params_path.read_text(encoding="utf-8"))
    job_params = params_payload.get("params") if isinstance(params_payload.get("params"), dict) else {}

    staged_files = []
    if in_dir.exists():
        for p in sorted(in_dir.iterdir()):
            if p.is_file() and p.name != "_params.json":
                staged_files.append({"name": p.name, "bytes": p.stat().st_size})

    disk = shutil.disk_usage(out_dir)
    report = {
        "python_version": sys.version.split()[0],
        "platform": platform.platform(),
        "machine": platform.machine(),
        "cpu_count": os.cpu_count(),
        "ram_gb": total_memory_gb(),
        "disk_free_gb": round(disk.free / (1024**3), 2),
        "gpu": gpu_info(),
        "note": job_params.get("note", ""),
        "staged_files": staged_files,
    }

    (out_dir / "healthcheck.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    gpu = report["gpu"]
    assert isinstance(gpu, dict)
    gpu_line = (
        f"{gpu.get('device_name')} ({gpu.get('vram_gb')} GB VRAM)"
        if gpu.get("cuda_available")
        else "none (CPU runtime)"
    )
    lines = [
        "# Colab Healthcheck",
        "",
        f"- **Python:** {report['python_version']} on {report['platform']}",
        f"- **CPU / RAM:** {report['cpu_count']} cores, {report['ram_gb']} GB RAM",
        f"- **Disk free:** {report['disk_free_gb']} GB",
        f"- **GPU:** {gpu_line}",
        f"- **Input files seen:** {len(staged_files)}",
    ]
    if report["note"]:
        lines.append(f"- **Note:** {report['note']}")
    if staged_files:
        lines.append("")
        lines.append("| Staged file | Bytes |")
        lines.append("|---|---|")
        for f in staged_files:
            lines.append(f"| {f['name']} | {f['bytes']} |")

    (out_dir / "summary.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"healthcheck ok: python={report['python_version']} gpu={gpu_line} files={len(staged_files)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
