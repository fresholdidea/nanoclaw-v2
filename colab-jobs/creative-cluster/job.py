"""Multimodal ad-creative embedding and performance clustering job."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from PIL import Image
from sklearn.cluster import KMeans
from sklearn.decomposition import PCA
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.metrics import silhouette_score

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
TABULAR_EXTS = {".csv", ".tsv", ".parquet"}


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Creative clustering job")
    ap.add_argument("--in-dir", default=os.environ.get("COLAB_JOB_IN", "/content/in"))
    ap.add_argument("--out-dir", default=os.environ.get("COLAB_JOB_OUT", "/content/out"))
    ap.add_argument("--params-file", default=os.environ.get("COLAB_JOB_PARAMS", ""))
    return ap.parse_known_args(argv)[0]


def load_params(in_dir: Path, params_file: str) -> tuple[dict[str, object], list[dict[str, object]]]:
    path = Path(params_file) if params_file else in_dir / "_params.json"
    if not path.is_file():
        return {}, []
    payload = json.loads(path.read_text(encoding="utf-8"))
    raw_params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    files = payload.get("files") if isinstance(payload.get("files"), list) else []
    return raw_params, files


def find_metrics_file(in_dir: Path, staged_meta: list[dict[str, object]], metrics_file: str) -> Path:
    if metrics_file:
        for entry in staged_meta:
            if entry.get("originalName") == metrics_file or entry.get("stagedName") == metrics_file:
                p = in_dir / str(entry.get("stagedName"))
                if p.is_file():
                    return p
        direct = in_dir / metrics_file
        if direct.is_file():
            return direct
    for entry in staged_meta:
        staged = entry.get("stagedName")
        if isinstance(staged, str):
            p = in_dir / staged
            if p.is_file() and p.suffix.lower() in TABULAR_EXTS:
                return p
    for p in sorted(in_dir.iterdir()):
        if p.is_file() and p.name != "_params.json" and p.suffix.lower() in TABULAR_EXTS:
            return p
    raise FileNotFoundError(f"No metrics .csv/.tsv/.parquet file found in {in_dir}")


def read_table(path: Path) -> pd.DataFrame:
    ext = path.suffix.lower()
    if ext == ".parquet":
        return pd.read_parquet(path)
    if ext == ".tsv":
        return pd.read_csv(path, sep="\t")
    return pd.read_csv(path)


def build_image_lookup(in_dir: Path, staged_meta: list[dict[str, object]]) -> dict[str, Path]:
    lookup: dict[str, Path] = {}
    for entry in staged_meta:
        staged = entry.get("stagedName")
        orig = entry.get("originalName")
        if isinstance(staged, str):
            p = in_dir / staged
            if p.is_file() and p.suffix.lower() in IMAGE_EXTS:
                lookup[staged] = p
                lookup[p.stem] = p
                if isinstance(orig, str):
                    lookup[orig] = p
                    lookup[Path(orig).name] = p
                    lookup[Path(orig).stem] = p
    for p in sorted(in_dir.iterdir()):
        if p.is_file() and p.suffix.lower() in IMAGE_EXTS:
            lookup.setdefault(p.name, p)
            lookup.setdefault(p.stem, p)
            stripped = re.sub(r"^\d{2}-", "", p.name)
            lookup.setdefault(stripped, p)
            lookup.setdefault(Path(stripped).stem, p)
    return lookup


def match_image(row: pd.Series, image_col: str, ad_id_col: str, lookup: dict[str, Path]) -> Path | None:
    if image_col in row.index and pd.notna(row[image_col]):
        raw = str(row[image_col]).strip()
        if raw:
            base = Path(raw).name
            if raw in lookup:
                return lookup[raw]
            if base in lookup:
                return lookup[base]
            if Path(base).stem in lookup:
                return lookup[Path(base).stem]
    ad_id = str(row[ad_id_col]).strip()
    if ad_id in lookup:
        return lookup[ad_id]
    return None


def l2_normalize(mat: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(mat, axis=1, keepdims=True)
    return np.where(norms > 1e-9, mat / np.maximum(norms, 1e-9), 0.0)


def pillow_visual_features(image_paths: list[Path | None]) -> np.ndarray:
    feats = np.zeros((len(image_paths), 12), dtype=float)
    for i, img_path in enumerate(image_paths):
        if img_path is None:
            continue
        try:
            with Image.open(img_path) as im:
                rgb = im.convert("RGB")
                w, h = rgb.size
                small = rgb.resize((64, 64))
                arr = np.asarray(small, dtype=float) / 255.0
                mean_rgb = arr.mean(axis=(0, 1))
                std_rgb = arr.std(axis=(0, 1))
                lum = 0.299 * arr[:, :, 0] + 0.587 * arr[:, :, 1] + 0.114 * arr[:, :, 2]
                sat = (arr.max(axis=2) - arr.min(axis=2)).mean()
                center_lum = lum[16:48, 16:48].mean()
                aspect = min(3.0, max(0.3, w / max(1, h))) / 3.0
                feats[i] = [
                    mean_rgb[0],
                    mean_rgb[1],
                    mean_rgb[2],
                    std_rgb[0],
                    std_rgb[1],
                    std_rgb[2],
                    float(lum.mean()),
                    float(lum.std()),
                    float(sat),
                    float(center_lum - lum.mean()),
                    aspect,
                    1.0,
                ]
        except Exception:
            continue
    return l2_normalize(feats)


def compute_tfidf_matrix(texts: list[str]) -> tuple[np.ndarray, TfidfVectorizer | None, np.ndarray | None]:
    clean = [t.strip() for t in texts]
    if not any(clean):
        return np.zeros((len(clean), 1), dtype=float), None, None
    try:
        vec = TfidfVectorizer(max_features=128, stop_words="english", ngram_range=(1, 2))
        mat = vec.fit_transform(clean).toarray()
        return l2_normalize(mat), vec, mat
    except ValueError:
        vec = TfidfVectorizer(max_features=128, token_pattern=r"(?u)\b\w+\b")
        try:
            mat = vec.fit_transform(clean).toarray()
            return l2_normalize(mat), vec, mat
        except ValueError:
            return np.zeros((len(clean), 1), dtype=float), None, None


def try_clip_image_embeddings(image_paths: list[Path | None]) -> np.ndarray | None:
    if not any(p is not None for p in image_paths):
        return None
    try:
        import open_clip  # type: ignore[import-not-found]
        import torch  # type: ignore[import-not-found]

        device = "cuda" if torch.cuda.is_available() else "cpu"
        model, _, preprocess = open_clip.create_model_and_transforms("ViT-B-32", pretrained="laion2b_s34b_b79k")
        model = model.to(device).eval()

        dim = int(model.visual.output_dim)
        out = np.zeros((len(image_paths), dim), dtype=float)
        with torch.no_grad():
            for i, p in enumerate(image_paths):
                if p is None:
                    continue
                with Image.open(p) as im:
                    tensor = preprocess(im.convert("RGB")).unsqueeze(0).to(device)
                    emb = model.encode_image(tensor).cpu().numpy()[0]
                    out[i] = emb
        return l2_normalize(out)
    except Exception:
        return None


def try_sentence_text_embeddings(texts: list[str]) -> np.ndarray | None:
    if not any(t.strip() for t in texts):
        return None
    try:
        from sentence_transformers import SentenceTransformer  # type: ignore[import-not-found]

        model = SentenceTransformer("all-MiniLM-L6-v2")
        emb = model.encode(texts, normalize_embeddings=True, show_progress_bar=False)
        return np.asarray(emb, dtype=float)
    except Exception:
        return None


def choose_k(features: np.ndarray, requested_k: int) -> int:
    n = len(features)
    if n <= 1:
        return 1
    if requested_k > 0:
        return min(requested_k, n)
    if n < 4:
        return min(2, n)
    max_k = min(8, n - 1)
    best_k = 2
    best_score = -1.0
    for k in range(2, max_k + 1):
        km = KMeans(n_clusters=k, n_init=10, random_state=42)
        labels = km.fit_predict(features)
        if len(set(labels)) < 2:
            continue
        score = float(silhouette_score(features, labels))
        if score > best_score:
            best_score = score
            best_k = k
    return best_k


def project_2d(features: np.ndarray) -> np.ndarray:
    n, d = features.shape
    if n == 0:
        return np.zeros((0, 2), dtype=float)
    if n == 1 or d == 0:
        return np.zeros((n, 2), dtype=float)
    if d == 1:
        return np.column_stack([features[:, 0], np.zeros(n, dtype=float)])
    pca = PCA(n_components=2, random_state=42)
    return pca.fit_transform(features)


def top_keywords_for_cluster(
    mask: np.ndarray,
    vec: TfidfVectorizer | None,
    tfidf_raw: np.ndarray | None,
    top_n: int = 4,
) -> str:
    if vec is None or tfidf_raw is None or not np.any(mask):
        return "visual/unlabeled"
    mean_scores = tfidf_raw[mask].mean(axis=0)
    names = vec.get_feature_names_out()
    top_idx = np.argsort(mean_scores)[::-1]
    words = [str(names[i]) for i in top_idx if mean_scores[i] > 0][:top_n]
    return ", ".join(words) if words else "mixed"


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    in_dir = Path(args.in_dir)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    params, staged_meta = load_params(in_dir, args.params_file)
    metrics_file = str(params.get("metrics_file") or "")
    ad_id_col = str(params.get("ad_id_col") or "ad_id")
    name_col = str(params.get("name_col") or "ad_name")
    text_col = str(params.get("text_col") or "ad_text")
    image_col = str(params.get("image_col") or "image_file")
    spend_col = str(params.get("spend_col") or "spend")
    impressions_col = str(params.get("impressions_col") or "impressions")
    clicks_col = str(params.get("clicks_col") or "clicks")
    conversions_col = str(params.get("conversions_col") or "conversions")
    min_spend = float(params.get("min_spend") or 0.0)
    n_clusters = int(params.get("n_clusters") or 0)
    backend = str(params.get("embedding_backend") or "auto")
    client_label = str(params.get("client_label") or "Client")

    metrics_path = find_metrics_file(in_dir, staged_meta, metrics_file)
    raw_df = read_table(metrics_path)

    if ad_id_col not in raw_df.columns:
        msg = f"# Creative Cluster Error\n\nMissing `{ad_id_col}` column in `{metrics_path.name}`.\n"
        (out_dir / "summary.md").write_text(msg, encoding="utf-8")
        print(msg, file=sys.stderr)
        return 1

    work = raw_df.copy()
    work[ad_id_col] = work[ad_id_col].astype(str)
    for num_col in (spend_col, impressions_col, clicks_col, conversions_col):
        if num_col not in work.columns:
            work[num_col] = 0.0
        work[num_col] = pd.to_numeric(work[num_col], errors="coerce").fillna(0.0)

    for str_col in (name_col, text_col, image_col):
        if str_col not in work.columns:
            work[str_col] = ""
        work[str_col] = work[str_col].fillna("").astype(str)

    agg_spec: dict[str, str] = {
        spend_col: "sum",
        impressions_col: "sum",
        clicks_col: "sum",
        conversions_col: "sum",
        name_col: "first",
        text_col: "first",
        image_col: "first",
    }
    ads = work.groupby(ad_id_col, as_index=False).agg(agg_spec)
    ads = ads[ads[spend_col] >= min_spend].reset_index(drop=True)

    if ads.empty:
        msg = f"# Creative Cluster Error\n\nNo ads remain after filtering `{spend_col} >= {min_spend}`.\n"
        (out_dir / "summary.md").write_text(msg, encoding="utf-8")
        print(msg, file=sys.stderr)
        return 1

    total_spend = float(ads[spend_col].sum())
    ads["ctr"] = np.where(ads[impressions_col] > 0, ads[clicks_col] / ads[impressions_col], 0.0)
    ads["cpc"] = np.where(ads[clicks_col] > 0, ads[spend_col] / ads[clicks_col], np.nan)
    ads["cvr"] = np.where(ads[clicks_col] > 0, ads[conversions_col] / ads[clicks_col], 0.0)
    ads["cpa"] = np.where(ads[conversions_col] > 0, ads[spend_col] / ads[conversions_col], np.nan)
    ads["spend_share"] = np.where(total_spend > 0, ads[spend_col] / total_spend, 0.0)

    lookup = build_image_lookup(in_dir, staged_meta)
    matched_paths = [match_image(row, image_col, ad_id_col, lookup) for _, row in ads.iterrows()]
    ads["matched_image"] = [p.name if p is not None else "" for p in matched_paths]

    texts = [(f"{row[name_col]} {row[text_col]}").strip() for _, row in ads.iterrows()]
    tfidf_feats, tfidf_vec, tfidf_raw = compute_tfidf_matrix(texts)
    visual_feats = pillow_visual_features(matched_paths)

    used_text_backend = "tfidf"
    used_image_backend = "pillow-color"
    text_emb = tfidf_feats
    image_emb = visual_feats

    if backend in ("auto", "clip", "text"):
        st_emb = try_sentence_text_embeddings(texts)
        if st_emb is not None:
            text_emb = st_emb
            used_text_backend = "sentence-transformers (all-MiniLM-L6-v2)"
        elif backend == "text":
            print("Warning: sentence-transformers unavailable; falling back to TF-IDF", file=sys.stderr)

    if backend in ("auto", "clip"):
        clip_emb = try_clip_image_embeddings(matched_paths)
        if clip_emb is not None:
            image_emb = clip_emb
            used_image_backend = "open_clip (ViT-B-32)"
        elif backend == "clip":
            print("Warning: open_clip unavailable; falling back to Pillow visual descriptors", file=sys.stderr)

    has_images = any(p is not None for p in matched_paths)
    if has_images and text_emb.shape[1] > 0:
        features = l2_normalize(np.hstack([text_emb, image_emb]))
    elif has_images:
        features = image_emb
    else:
        features = text_emb

    k = choose_k(features, n_clusters)
    km = KMeans(n_clusters=k, n_init=10, random_state=42)
    labels = km.fit_predict(features) if len(ads) > 1 else np.zeros(len(ads), dtype=int)
    coords = project_2d(features)

    ads["cluster_id"] = labels
    ads["pca_x"] = np.round(coords[:, 0], 4)
    ads["pca_y"] = np.round(coords[:, 1], 4)

    # Cluster scorecard
    med_spend = float(ads[spend_col].median())
    pos_cpa = ads["cpa"].dropna()
    med_cpa = float(pos_cpa.median()) if not pos_cpa.empty else float("nan")
    med_ctr = float(ads["ctr"].median())

    cluster_rows = []
    for cid in sorted(set(labels.tolist())):
        mask = labels == cid
        sub = ads[mask]
        sp = float(sub[spend_col].sum())
        imp = float(sub[impressions_col].sum())
        clk = float(sub[clicks_col].sum())
        conv = float(sub[conversions_col].sum())
        ctr = clk / imp if imp > 0 else 0.0
        cpc = sp / clk if clk > 0 else float("nan")
        cvr = conv / clk if clk > 0 else 0.0
        cpa = sp / conv if conv > 0 else float("nan")
        keywords = top_keywords_for_cluster(mask, tfidf_vec, tfidf_raw)

        flag = "neutral"
        if conv == 0 and sp > med_spend:
            flag = "waste"
        elif np.isfinite(med_cpa) and np.isfinite(cpa) and cpa <= med_cpa and conv > 0:
            flag = "winner"
        elif ctr < med_ctr and sp > med_spend:
            flag = "fatigue_watch"
        elif ctr >= med_ctr and conv > 0:
            flag = "winner"

        cluster_rows.append(
            {
                "cluster_id": cid,
                "theme_keywords": keywords,
                "ad_count": int(len(sub)),
                "images_matched": int((sub["matched_image"] != "").sum()),
                "total_spend": round(sp, 2),
                "spend_share": round(sp / total_spend, 4) if total_spend > 0 else 0.0,
                "impressions": int(round(imp)),
                "clicks": int(round(clk)),
                "conversions": round(conv, 2),
                "ctr": round(ctr, 4),
                "cpc": round(cpc, 2) if np.isfinite(cpc) else None,
                "cvr": round(cvr, 4),
                "cpa": round(cpa, 2) if np.isfinite(cpa) else None,
                "status_flag": flag,
            }
        )

    scorecard = pd.DataFrame(cluster_rows).sort_values("total_spend", ascending=False).reset_index(drop=True)
    scorecard.to_csv(out_dir / "cluster_summary.csv", index=False)

    theme_map = {int(r["cluster_id"]): str(r["theme_keywords"]) for _, r in scorecard.iterrows()}
    ads["theme_keywords"] = ads["cluster_id"].map(theme_map)
    ads.sort_values(["cluster_id", spend_col], ascending=[True, False]).to_csv(
        out_dir / "creative_assignments.csv", index=False
    )

    # Visualization
    fig, axes = plt.subplots(1, 2, figsize=(12, 5))
    cmap = plt.get_cmap("tab10")
    for idx, cid in enumerate(sorted(set(labels.tolist()))):
        sub = ads[ads["cluster_id"] == cid]
        sizes = np.clip(sub[spend_col].to_numpy(dtype=float), 10.0, None)
        if sizes.max() > 0:
            sizes = 40.0 + 260.0 * (sizes / sizes.max())
        axes[0].scatter(
            sub["pca_x"],
            sub["pca_y"],
            s=sizes,
            color=cmap(idx % 10),
            alpha=0.8,
            label=f"C{cid}: {theme_map[cid][:24]}",
        )
    axes[0].set_title(f"{client_label} — Creative Embedding Clusters (k={k})")
    axes[0].set_xlabel("PCA 1")
    axes[0].set_ylabel("PCA 2")
    axes[0].legend(fontsize=8, loc="best")
    axes[0].grid(alpha=0.25)

    sc_plot = scorecard.sort_values("total_spend", ascending=True)
    bar_colors = [
        "#10b981" if f == "winner" else "#ef4444" if f == "waste" else "#f59e0b" if f == "fatigue_watch" else "#64748b"
        for f in sc_plot["status_flag"]
    ]
    y_labels = [f"C{int(r['cluster_id'])} ({str(r['theme_keywords'])[:18]})" for _, r in sc_plot.iterrows()]
    axes[1].barh(y_labels, sc_plot["total_spend"], color=bar_colors)
    for y_i, (_, r) in enumerate(sc_plot.iterrows()):
        cpa_txt = f"CPA ${r['cpa']:,.2f}" if pd.notna(r["cpa"]) else f"CTR {r['ctr']*100:.2f}%"
        axes[1].text(float(r["total_spend"]) * 1.01, y_i, f" {cpa_txt} [{r['status_flag']}]", va="center", fontsize=8)
    axes[1].set_title("Spend & Efficiency by Creative Cluster")
    axes[1].set_xlabel("Spend")
    axes[1].grid(axis="x", alpha=0.25)

    fig.tight_layout()
    fig.savefig(out_dir / "creative_clusters.png", dpi=150)
    plt.close(fig)

    images_matched = int((ads["matched_image"] != "").sum())
    lines = [
        f"# Creative Cluster Report — {client_label}",
        "",
        f"- **Ads analyzed:** {len(ads)} (min spend >= {min_spend:,.2f}, total spend ${total_spend:,.2f})",
        f"- **Images matched:** {images_matched} / {len(ads)}",
        f"- **Clusters (k):** {k}",
        f"- **Backends:** text=`{used_text_backend}`, image=`{used_image_backend if has_images else 'none'}`",
        "",
        "## Cluster Performance Scorecard",
        "",
        "| Cluster | Theme Keywords | Ads | Spend | Share | CTR | Conv | CPA | Flag |",
        "|---|---|---:|---:|---:|---:|---:|---:|---|",
    ]
    for _, r in scorecard.iterrows():
        cpa_s = f"${r['cpa']:,.2f}" if pd.notna(r["cpa"]) else "—"
        lines.append(
            f"| C{int(r['cluster_id'])} | {r['theme_keywords']} | {int(r['ad_count'])} | "
            f"${r['total_spend']:,.2f} | {r['spend_share']*100:.1f}% | {r['ctr']*100:.2f}% | "
            f"{r['conversions']:.1f} | {cpa_s} | {r['status_flag']} |"
        )

    (out_dir / "summary.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"creative-cluster ok: ads={len(ads)} k={k} images={images_matched}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
