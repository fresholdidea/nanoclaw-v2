"""Offline unit tests for host-owned Colab job scripts."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from PIL import Image, ImageDraw

JOBS_ROOT = Path(__file__).resolve().parent.parent


def run_job_cli(job_name: str, in_dir: Path, out_dir: Path, params: dict[str, object], files: list[dict[str, object]]) -> subprocess.CompletedProcess[str]:
    params_path = in_dir / "_params.json"
    params_path.write_text(
        json.dumps({"job": job_name, "params": params, "files": files}, indent=2),
        encoding="utf-8",
    )
    script = JOBS_ROOT / job_name / "job.py"
    return subprocess.run(
        [
            sys.executable,
            str(script),
            "--in-dir",
            str(in_dir),
            "--out-dir",
            str(out_dir),
            "--params-file",
            str(params_path),
        ],
        capture_output=True,
        text=True,
        check=False,
    )


def test_healthcheck_job(tmp_path: Path) -> None:
    in_dir = tmp_path / "in"
    out_dir = tmp_path / "out"
    in_dir.mkdir()
    sample = in_dir / "01-sample.csv"
    sample.write_text("a,b\n1,2\n", encoding="utf-8")

    proc = run_job_cli(
        "healthcheck",
        in_dir,
        out_dir,
        {"note": "local test"},
        [{"stagedName": "01-sample.csv", "originalName": "sample.csv"}],
    )
    assert proc.returncode == 0, proc.stderr
    assert (out_dir / "summary.md").is_file()
    data = json.loads((out_dir / "healthcheck.json").read_text(encoding="utf-8"))
    assert data["note"] == "local test"
    assert len(data["staged_files"]) == 1
    assert data["staged_files"][0]["name"] == "01-sample.csv"


def test_causal_impact_job_detects_lift_and_reallocation(tmp_path: Path) -> None:
    in_dir = tmp_path / "in"
    out_dir = tmp_path / "out"
    in_dir.mkdir()

    rng = np.random.default_rng(7)
    dates = pd.date_range("2026-06-01", periods=90, freq="D")
    event_date = "2026-08-10"

    rows = []
    for d in dates:
        dow_effect = 2.0 if d.weekday() < 5 else -1.5
        is_post = d >= pd.Timestamp(event_date)

        # Google: steeper saturation response, slightly under-invested
        g_spend = float(300.0 + 90.0 * rng.random())
        g_base = 8.0 + 18.0 * (g_spend / (g_spend + 180.0)) + dow_effect * 0.5
        g_conv = g_base + (6.5 if is_post else 0.0) + float(rng.normal(0.0, 0.7))

        # LinkedIn: already saturated at higher spend
        l_spend = float(450.0 + 90.0 * rng.random())
        l_base = 4.0 + 8.0 * (l_spend / (l_spend + 80.0)) + dow_effect * 0.5
        l_conv = l_base + (2.5 if is_post else 0.0) + float(rng.normal(0.0, 0.7))

        rows.append({"date": d.strftime("%Y-%m-%d"), "channel": "google", "spend": round(g_spend, 2), "conversions": max(0.0, round(g_conv, 2))})
        rows.append({"date": d.strftime("%Y-%m-%d"), "channel": "linkedin", "spend": round(l_spend, 2), "conversions": max(0.0, round(l_conv, 2))})

    df = pd.DataFrame(rows)
    csv_path = in_dir / "01-metrics.csv"
    df.to_csv(csv_path, index=False)

    proc = run_job_cli(
        "causal-impact",
        in_dir,
        out_dir,
        {
            "event_date": event_date,
            "client_label": "Synthetic Client",
            "bootstrap_draws": 200,
        },
        [{"stagedName": "01-metrics.csv", "originalName": "metrics.csv"}],
    )
    assert proc.returncode == 0, proc.stderr

    for name in ("summary.md", "causal_impact.png", "effect_summary.csv", "response_curves.png", "reallocation.csv"):
        assert (out_dir / name).is_file(), f"missing {name}"

    summary_txt = (out_dir / "summary.md").read_text(encoding="utf-8")
    assert "Synthetic Client" in summary_txt
    assert "Posterior probability of positive lift" in summary_txt

    eff = pd.read_csv(out_dir / "effect_summary.csv")
    post = eff[eff["period"] == "post"]
    assert len(post) == 20
    assert float(post["cum_effect"].iloc[-1]) > 50.0

    # Verify positive lift probability > 0.9 from printed diagnostic
    prob_line = [ln for ln in summary_txt.splitlines() if "Posterior probability of positive lift" in ln][0]
    pct_str = prob_line.split("**")[-1].strip().split("%")[0].strip()
    assert float(pct_str) > 90.0

    realloc = pd.read_csv(out_dir / "reallocation.csv")
    assert set(realloc["channel"]) == {"google", "linkedin"}


def test_creative_cluster_job_with_images_and_tfidf(tmp_path: Path) -> None:
    in_dir = tmp_path / "in"
    out_dir = tmp_path / "out"
    in_dir.mkdir()

    records = []
    staged_meta = [{"stagedName": "01-ads.csv", "originalName": "ads.csv"}]
    themes = [
        ("Tax Alpha Calculator", "Save taxes on concentrated stock with exchange fund", (30, 120, 220), 1200, 18000, 540, 32),
        ("Diversify RSUs Fast", "Avoid capital gains taxes with concentrated equity diversification", (35, 130, 215), 1100, 16000, 480, 28),
        ("Equity Liquidity Plan", "Unlock tax alpha on tech RSUs and founder shares", (40, 125, 210), 950, 14000, 420, 25),
        ("Concentrated Stock Guide", "Tax deferred diversification for high net worth executives", (45, 135, 205), 800, 12000, 360, 22),
        ("Retirement Income Blueprint", "Generic wealth newsletter download free pdf today", (220, 60, 40), 700, 22000, 110, 0),
        ("Free Finance Checklist", "Download newsletter pdf tips for retirement savings", (215, 65, 45), 650, 20000, 95, 0),
        ("Monthly Market Recap", "Free webinar newsletter signup for generic finance updates", (210, 55, 50), 600, 19000, 90, 0),
        ("Weekly Portfolio Digest", "Subscribe to free market recap newsletter pdf", (225, 70, 55), 550, 18000, 85, 0),
        ("Founder Exit Case Study", "How founders protected equity after IPO lockup", (30, 180, 90), 500, 9000, 240, 14),
        ("IPO Lockup Playbook", "Founder equity diversification after IPO exit", (35, 175, 95), 480, 8500, 220, 12),
        ("Exec Stock Option Strategy", "Optimize ISO and NSO exercise timing after IPO", (40, 170, 100), 420, 7500, 195, 10),
        ("Founder Liquidity Webinar", "Case study on IPO lockup diversification strategy", (45, 185, 85), 390, 7000, 180, 9),
    ]

    for i, (name, text, rgb, spend, imp, clk, conv) in enumerate(themes, start=1):
        orig_img = f"ad_{i:02d}.png"
        staged_img = f"{i+1:02d}-{orig_img}"
        im = Image.new("RGB", (128, 128), color=rgb)
        draw = ImageDraw.Draw(im)
        draw.rectangle([20, 20, 100, 100], fill=(255, 255, 255))
        im.save(in_dir / staged_img)
        staged_meta.append({"stagedName": staged_img, "originalName": orig_img})
        records.append(
            {
                "ad_id": f"ad-{i:02d}",
                "ad_name": name,
                "ad_text": text,
                "image_file": orig_img,
                "spend": spend,
                "impressions": imp,
                "clicks": clk,
                "conversions": conv,
            }
        )

    pd.DataFrame(records).to_csv(in_dir / "01-ads.csv", index=False)

    proc = run_job_cli(
        "creative-cluster",
        in_dir,
        out_dir,
        {
            "metrics_file": "ads.csv",
            "embedding_backend": "tfidf",
            "n_clusters": 3,
            "client_label": "Cache Test",
        },
        staged_meta,
    )
    assert proc.returncode == 0, proc.stderr

    for name in ("summary.md", "creative_clusters.png", "cluster_summary.csv", "creative_assignments.csv"):
        assert (out_dir / name).is_file(), f"missing {name}"

    scorecard = pd.read_csv(out_dir / "cluster_summary.csv")
    assignments = pd.read_csv(out_dir / "creative_assignments.csv")
    assert len(scorecard) == 3
    assert len(assignments) == 12
    assert int(scorecard["images_matched"].sum()) == 12
    assert "waste" in set(scorecard["status_flag"])
    assert "winner" in set(scorecard["status_flag"])
