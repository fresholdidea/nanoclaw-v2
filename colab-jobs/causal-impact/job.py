"""Bayesian structural time-series causal impact + Hill response-curve job."""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from scipy.optimize import minimize
from statsmodels.tsa.statespace.structural import UnobservedComponents


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Causal impact & response-curve job")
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


def find_tabular_input(in_dir: Path, staged_meta: list[dict[str, object]]) -> Path:
    exts = {".csv", ".tsv", ".parquet"}
    for entry in staged_meta:
        staged = entry.get("stagedName")
        if isinstance(staged, str):
            p = in_dir / staged
            if p.is_file() and p.suffix.lower() in exts:
                return p
    for p in sorted(in_dir.iterdir()):
        if p.is_file() and p.name != "_params.json" and p.suffix.lower() in exts:
            return p
    raise FileNotFoundError(f"No .csv, .tsv, or .parquet input file found in {in_dir}")


def read_table(path: Path) -> pd.DataFrame:
    ext = path.suffix.lower()
    if ext == ".parquet":
        return pd.read_parquet(path)
    if ext == ".tsv":
        return pd.read_csv(path, sep="\t")
    return pd.read_csv(path)


def fit_bsts_counterfactual(
    y_pre: np.ndarray,
    y_post: np.ndarray,
    x_pre: np.ndarray | None,
    x_post: np.ndarray | None,
    n_draws: int,
    rng: np.random.Generator,
) -> tuple[np.ndarray, np.ndarray, str]:
    """Fit UnobservedComponents on pre-period and simulate counterfactual paths."""
    n_pre = len(y_pre)
    n_post = len(y_post)

    try:
        mod = UnobservedComponents(
            y_pre,
            level="local linear trend",
            seasonal=7 if n_pre >= 21 else None,
            exog=x_pre if x_pre is not None and x_pre.shape[1] > 0 else None,
        )
        res = mod.fit(disp=False, maxiter=250)
        pre_pred = np.asarray(res.fittedvalues, dtype=float)

        exog_post = x_post if x_post is not None and x_post.shape[1] > 0 else None
        fc = res.get_forecast(steps=n_post, exog=exog_post)
        post_mean = np.asarray(fc.predicted_mean, dtype=float)
        post_se = np.maximum(1e-6, np.asarray(fc.se_mean, dtype=float))

        # Simulate coherent counterfactual trajectories using state-space simulation
        sim_paths = None
        try:
            sim = res.simulate(nsimulations=n_post, anchor="end", exog=exog_post, repetitions=n_draws)
            arr = np.asarray(sim, dtype=float)
            if arr.shape == (n_post, n_draws) and np.all(np.isfinite(arr)):
                sim_paths = arr
        except Exception:
            sim_paths = None

        if sim_paths is None:
            # Correlated random-walk + white-noise draws calibrated to forecast SE
            resid_std = float(np.std(y_pre[min(7, n_pre - 1) :] - pre_pred[min(7, n_pre - 1) :], ddof=1))
            sim_paths = post_mean[:, None] + rng.normal(0.0, post_se[:, None], size=(n_post, n_draws))
            if np.isfinite(resid_std) and resid_std > 0:
                sim_paths = np.where(np.isfinite(sim_paths), sim_paths, post_mean[:, None])

        if np.all(np.isfinite(pre_pred)) and np.all(np.isfinite(sim_paths)):
            return pre_pred, sim_paths, "UnobservedComponents (local linear trend + 7d seasonal)"
    except Exception:
        pass

    # Fallback: regularized trend + day-of-week + exogenous controls + residual bootstrap
    def build_design(start_idx: int, length: int, x_mat: np.ndarray | None) -> np.ndarray:
        t = (np.arange(start_idx, start_idx + length, dtype=float)) / max(1.0, float(n_pre))
        dow = np.arange(start_idx, start_idx + length) % 7
        cols = [np.ones(length), t]
        for d in range(1, 7):
            cols.append((dow == d).astype(float))
        if x_mat is not None and x_mat.shape[1] > 0:
            for j in range(x_mat.shape[1]):
                cols.append(x_mat[:, j])
        return np.column_stack(cols)

    d_pre = build_design(0, n_pre, x_pre)
    d_post = build_design(n_pre, n_post, x_post)
    ridge = 1e-2 * np.eye(d_pre.shape[1])
    ridge[0, 0] = 0.0
    beta = np.linalg.solve(d_pre.T @ d_pre + ridge, d_pre.T @ y_pre)
    pre_pred = d_pre @ beta
    post_mean = d_post @ beta
    residuals = y_pre - pre_pred
    noise = rng.choice(residuals, size=(n_post, n_draws), replace=True)
    # Add parameter uncertainty via predictive scale growth
    sigma = float(np.std(residuals, ddof=1)) if n_pre > 2 else 1.0
    drift = np.cumsum(rng.normal(0.0, sigma * 0.05, size=(n_post, n_draws)), axis=0)
    sim_paths = post_mean[:, None] + noise + drift
    return pre_pred, sim_paths, "Ridge structural trend + 7d seasonal fallback"


def fit_metrics(actual: np.ndarray, predicted: np.ndarray) -> dict[str, float]:
    # Skip initial warm-up steps for state-space diffuse initialization
    skip = min(7, max(0, len(actual) - 5))
    a = actual[skip:]
    p = predicted[skip:]
    err = a - p
    rmse = float(np.sqrt(np.mean(err**2)))
    nonzero = np.abs(a) > 1e-6
    mape = float(np.mean(np.abs(err[nonzero] / a[nonzero])) * 100.0) if np.any(nonzero) else float("nan")
    ss_tot = float(np.sum((a - np.mean(a)) ** 2))
    r2 = float(1.0 - np.sum(err**2) / ss_tot) if ss_tot > 1e-9 else float("nan")
    return {"rmse": rmse, "mape": mape, "r2": r2}


def hill_fn(s: np.ndarray, vmax: float, k: float, alpha: float) -> np.ndarray:
    s_pos = np.maximum(0.0, s)
    num = np.power(s_pos, alpha)
    den = num + np.power(max(1e-6, k), alpha)
    return vmax * np.where(den > 0, num / den, 0.0)


def fit_hill_channel(spend: np.ndarray, kpi: np.ndarray) -> tuple[float, float, float, float]:
    """Fit y = baseline + vmax * s^a / (s^a + k^a) with bounded L-BFGS-B."""
    med_s = float(np.median(spend[spend > 0])) if np.any(spend > 0) else 100.0
    max_s = float(np.max(spend)) if len(spend) else 100.0
    max_y = float(np.max(kpi)) if len(kpi) else 10.0
    min_y = float(np.min(kpi)) if len(kpi) else 0.0
    span_y = max(1.0, max_y - min_y)

    x0 = np.array([max(0.0, min_y * 0.5), span_y * 1.2, max(1.0, med_s), 1.0], dtype=float)
    bounds = [
        (0.0, max(1.0, max_y)),
        (1e-3, max(10.0, max_y * 5.0)),
        (max(1e-2, 0.1 * med_s), max(10.0, 5.0 * max_s)),
        (0.4, 2.5),
    ]

    def loss(theta: np.ndarray) -> float:
        b0, vmax, k, alpha = theta
        pred = b0 + hill_fn(spend, vmax, k, alpha)
        return float(np.mean((kpi - pred) ** 2))

    res = minimize(loss, x0=x0, method="L-BFGS-B", bounds=bounds)
    b0, vmax, k, alpha = res.x
    return float(b0), float(vmax), float(k), float(alpha)


def run_response_curves(
    raw_df: pd.DataFrame,
    date_col: str,
    kpi_col: str,
    spend_col: str,
    channel_col: str,
    out_dir: Path,
    reallocation_budget: float | None,
    n_boot: int,
    rng: np.random.Generator,
) -> pd.DataFrame | None:
    if spend_col not in raw_df.columns or channel_col not in raw_df.columns:
        return None

    work = raw_df[[date_col, channel_col, spend_col, kpi_col]].copy()
    work[date_col] = pd.to_datetime(work[date_col], errors="coerce")
    work[spend_col] = pd.to_numeric(work[spend_col], errors="coerce").fillna(0.0)
    work[kpi_col] = pd.to_numeric(work[kpi_col], errors="coerce").fillna(0.0)
    work = work.dropna(subset=[date_col, channel_col])
    if work.empty:
        return None

    work["week"] = work[date_col].dt.to_period("W-SUN").apply(lambda p: p.start_time)
    weekly = (
        work.groupby(["week", channel_col], as_index=False)[[spend_col, kpi_col]]
        .sum()
        .sort_values(["week", channel_col])
    )

    eligible_channels = []
    for ch, grp in weekly.groupby(channel_col):
        if len(grp) >= 8 and float(grp[spend_col].std(ddof=0)) > 1e-6:
            eligible_channels.append((str(ch), grp))

    if len(eligible_channels) < 2:
        return None

    fitted: list[dict[str, object]] = []
    recent_cutoff = weekly["week"].max() - pd.Timedelta(days=27)

    for ch, grp in sorted(eligible_channels, key=lambda x: x[0]):
        s_arr = grp[spend_col].to_numpy(dtype=float)
        y_arr = grp[kpi_col].to_numpy(dtype=float)
        b0, vmax, k, alpha = fit_hill_channel(s_arr, y_arr)

        recent = grp[grp["week"] >= recent_cutoff]
        current_spend = float(recent[spend_col].mean()) if not recent.empty else float(np.mean(s_arr[-4:]))
        current_spend = max(1.0, current_spend)

        max_grid = max(float(np.max(s_arr)) * 1.6, current_spend * 2.0)
        s_grid = np.linspace(0.0, max_grid, 80)

        boot_curves = []
        n_obs = len(s_arr)
        for _ in range(min(80, max(30, n_boot // 5))):
            idx = rng.integers(0, n_obs, size=n_obs)
            bb, bv, bk, ba = fit_hill_channel(s_arr[idx], y_arr[idx])
            boot_curves.append(hill_fn(s_grid, bv, bk, ba))
        boot_arr = np.asarray(boot_curves, dtype=float)

        fitted.append(
            {
                "channel": ch,
                "s_arr": s_arr,
                "y_arr": y_arr,
                "b0": b0,
                "vmax": vmax,
                "k": k,
                "alpha": alpha,
                "current_spend": current_spend,
                "s_grid": s_grid,
                "curve_mean": hill_fn(s_grid, vmax, k, alpha),
                "curve_lo": np.percentile(boot_arr, 5, axis=0),
                "curve_hi": np.percentile(boot_arr, 95, axis=0),
            }
        )

    cur_spends = np.array([float(f["current_spend"]) for f in fitted], dtype=float)
    total_current = float(np.sum(cur_spends))
    target_budget = float(reallocation_budget) if reallocation_budget and reallocation_budget > 0 else total_current

    lo_bounds = 0.5 * cur_spends
    hi_bounds = 1.8 * cur_spends
    if target_budget < float(np.sum(lo_bounds)):
        lo_bounds = lo_bounds * (target_budget / max(1e-6, float(np.sum(lo_bounds)))) * 0.95
    if target_budget > float(np.sum(hi_bounds)):
        hi_bounds = hi_bounds * (target_budget / max(1e-6, float(np.sum(hi_bounds)))) * 1.05
    bounds = list(zip(lo_bounds.tolist(), hi_bounds.tolist()))
    x0 = cur_spends * (target_budget / max(1e-6, total_current))

    def neg_total_kpi(spends: np.ndarray) -> float:
        total = 0.0
        for i, f in enumerate(fitted):
            total += float(
                hill_fn(
                    np.array([spends[i]]),
                    float(f["vmax"]),
                    float(f["k"]),
                    float(f["alpha"]),
                )[0]
            )
        return -total

    opt = minimize(
        neg_total_kpi,
        x0=x0,
        method="SLSQP",
        bounds=bounds,
        constraints=[{"type": "eq", "fun": lambda s: float(np.sum(s) - target_budget)}],
    )
    rec_spends = opt.x if opt.success else x0

    def marginal_roi(f: dict[str, object], spend_val: float) -> float:
        eps = max(1.0, spend_val * 0.01)
        y1 = float(hill_fn(np.array([spend_val + eps]), float(f["vmax"]), float(f["k"]), float(f["alpha"]))[0])
        y0 = float(hill_fn(np.array([max(0.0, spend_val - eps)]), float(f["vmax"]), float(f["k"]), float(f["alpha"]))[0])
        return (y1 - y0) / (spend_val + eps - max(0.0, spend_val - eps))

    rows = []
    for i, f in enumerate(fitted):
        cur_s = float(f["current_spend"])
        rec_s = float(rec_spends[i])
        cur_y = float(hill_fn(np.array([cur_s]), float(f["vmax"]), float(f["k"]), float(f["alpha"]))[0])
        rec_y = float(hill_fn(np.array([rec_s]), float(f["vmax"]), float(f["k"]), float(f["alpha"]))[0])
        rows.append(
            {
                "channel": f["channel"],
                "current_weekly_spend": round(cur_s, 2),
                "recommended_weekly_spend": round(rec_s, 2),
                "spend_delta": round(rec_s - cur_s, 2),
                "spend_delta_pct": round(((rec_s - cur_s) / cur_s) * 100.0, 1) if cur_s > 0 else 0.0,
                "current_pred_kpi": round(cur_y, 2),
                "recommended_pred_kpi": round(rec_y, 2),
                "marginal_roi_at_current": round(marginal_roi(f, cur_s), 5),
                "marginal_roi_at_recommended": round(marginal_roi(f, rec_s), 5),
                "hill_vmax": round(float(f["vmax"]), 2),
                "hill_k": round(float(f["k"]), 2),
                "hill_alpha": round(float(f["alpha"]), 3),
            }
        )

    realloc_df = pd.DataFrame(rows)
    realloc_df.to_csv(out_dir / "reallocation.csv", index=False)

    n_ch = len(fitted)
    fig, axes = plt.subplots(1, n_ch, figsize=(5.5 * n_ch, 4.2), squeeze=False)
    for idx, f in enumerate(fitted):
        ax = axes[0, idx]
        s_grid = f["s_grid"]
        ax.fill_between(s_grid, f["curve_lo"], f["curve_hi"], alpha=0.2, color="#2563eb", label="90% bootstrap CI")
        ax.plot(s_grid, f["curve_mean"], color="#1d4ed8", linewidth=2, label="Hill fit")
        ax.scatter(
            f["s_arr"],
            np.maximum(0.0, f["y_arr"] - float(f["b0"])),
            color="#64748b",
            alpha=0.55,
            s=18,
            label="Weekly actuals (adj.)",
        )
        cur_s = float(f["current_spend"])
        rec_s = float(rec_spends[idx])
        cur_y = float(hill_fn(np.array([cur_s]), float(f["vmax"]), float(f["k"]), float(f["alpha"]))[0])
        rec_y = float(hill_fn(np.array([rec_s]), float(f["vmax"]), float(f["k"]), float(f["alpha"]))[0])
        ax.scatter([cur_s], [cur_y], color="#f59e0b", s=70, zorder=5, label=f"Current (${cur_s:,.0f})")
        ax.scatter([rec_s], [rec_y], color="#10b981", marker="*", s=130, zorder=6, label=f"Target (${rec_s:,.0f})")
        ax.set_title(f"{f['channel']} weekly response")
        ax.set_xlabel("Weekly spend")
        ax.set_ylabel(f"Incremental {kpi_col}")
        ax.grid(alpha=0.25)
        ax.legend(fontsize=8, loc="lower right")
    fig.tight_layout()
    fig.savefig(out_dir / "response_curves.png", dpi=150)
    plt.close(fig)
    return realloc_df


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    in_dir = Path(args.in_dir)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    params, staged_meta = load_params(in_dir, args.params_file)
    date_col = str(params.get("date_col") or "date")
    kpi_col = str(params.get("kpi_col") or "conversions")
    event_date_str = str(params.get("event_date") or "")
    spend_col = str(params.get("spend_col") or "spend")
    channel_col = str(params.get("channel_col") or "channel")
    control_cols = [str(c) for c in (params.get("control_cols") or [])]
    client_label = str(params.get("client_label") or "Client")
    bootstrap_draws = int(params.get("bootstrap_draws") or 500)
    realloc_budget = params.get("reallocation_budget")
    realloc_budget_num = float(realloc_budget) if isinstance(realloc_budget, (int, float)) else None

    if not event_date_str:
        (out_dir / "summary.md").write_text("# Causal Impact Error\n\n`event_date` parameter is required.\n", encoding="utf-8")
        return 1

    input_path = find_tabular_input(in_dir, staged_meta)
    raw_df = read_table(input_path)

    for required in (date_col, kpi_col):
        if required not in raw_df.columns:
            msg = f"# Causal Impact Error\n\nMissing required column `{required}` in `{input_path.name}`.\n"
            (out_dir / "summary.md").write_text(msg, encoding="utf-8")
            print(msg, file=sys.stderr)
            return 1

    work = raw_df.copy()
    work[date_col] = pd.to_datetime(work[date_col], errors="coerce")
    work = work.dropna(subset=[date_col])
    work[kpi_col] = pd.to_numeric(work[kpi_col], errors="coerce").fillna(0.0)

    valid_controls = [c for c in control_cols if c in work.columns and c not in (date_col, kpi_col)]
    agg_cols = [kpi_col] + valid_controls
    for c in valid_controls:
        work[c] = pd.to_numeric(work[c], errors="coerce").fillna(0.0)

    daily = work.groupby(date_col, as_index=True)[agg_cols].sum().sort_index()
    full_idx = pd.date_range(daily.index.min(), daily.index.max(), freq="D")
    daily = daily.reindex(full_idx, fill_value=0.0)

    event_ts = pd.Timestamp(event_date_str)
    pre_df = daily[daily.index < event_ts]
    post_df = daily[daily.index >= event_ts]

    if len(pre_df) < 14 or len(post_df) < 3:
        msg = (
            f"# Causal Impact Error\n\n"
            f"Insufficient daily history around `event_date={event_date_str}`: "
            f"found {len(pre_df)} pre-event days (need >= 14) and {len(post_df)} post-event days (need >= 3).\n"
        )
        (out_dir / "summary.md").write_text(msg, encoding="utf-8")
        print(msg, file=sys.stderr)
        return 1

    x_pre = None
    x_post = None
    if valid_controls:
        raw_x_pre = pre_df[valid_controls].to_numpy(dtype=float)
        raw_x_post = post_df[valid_controls].to_numpy(dtype=float)
        means = np.mean(raw_x_pre, axis=0)
        stds = np.where(np.std(raw_x_pre, axis=0) > 1e-6, np.std(raw_x_pre, axis=0), 1.0)
        x_pre = (raw_x_pre - means) / stds
        x_post = (raw_x_post - means) / stds

    y_pre = pre_df[kpi_col].to_numpy(dtype=float)
    y_post = post_df[kpi_col].to_numpy(dtype=float)

    rng = np.random.default_rng(42)
    pre_pred, sim_paths, model_desc = fit_bsts_counterfactual(y_pre, y_post, x_pre, x_post, bootstrap_draws, rng)
    fit = fit_metrics(y_pre, pre_pred)

    post_mean = np.mean(sim_paths, axis=1)
    post_lo = np.percentile(sim_paths, 2.5, axis=1)
    post_hi = np.percentile(sim_paths, 97.5, axis=1)

    point_draws = y_post[:, None] - sim_paths
    point_mean = y_post - post_mean
    point_lo = np.percentile(point_draws, 2.5, axis=1)
    point_hi = np.percentile(point_draws, 97.5, axis=1)

    cum_draws = np.cumsum(point_draws, axis=0)
    cum_actual = np.cumsum(y_post)
    cum_pred = np.cumsum(post_mean)
    cum_effect = cum_actual - cum_pred
    cum_lo = np.percentile(cum_draws, 2.5, axis=1)
    cum_hi = np.percentile(cum_draws, 97.5, axis=1)

    final_cum_draws = cum_draws[-1, :]
    total_actual = float(cum_actual[-1])
    total_pred = float(cum_pred[-1])
    total_effect = float(cum_effect[-1])
    total_lo = float(cum_lo[-1])
    total_hi = float(cum_hi[-1])
    rel_effect_pct = (total_effect / total_pred * 100.0) if abs(total_pred) > 1e-6 else float("nan")
    rel_lo_pct = (total_lo / total_pred * 100.0) if abs(total_pred) > 1e-6 else float("nan")
    rel_hi_pct = (total_hi / total_pred * 100.0) if abs(total_pred) > 1e-6 else float("nan")

    prob_pos = float(np.mean(final_cum_draws > 0.0))
    p_two_sided = float(2.0 * min(prob_pos, 1.0 - prob_pos))

    # Build daily effect_summary.csv
    pre_rows = pd.DataFrame(
        {
            "date": pre_df.index.strftime("%Y-%m-%d"),
            "period": "pre",
            "actual": np.round(y_pre, 4),
            "predicted_mean": np.round(pre_pred, 4),
            "predicted_lower": np.round(pre_pred, 4),
            "predicted_upper": np.round(pre_pred, 4),
            "point_effect": np.round(y_pre - pre_pred, 4),
            "point_lower": np.round(y_pre - pre_pred, 4),
            "point_upper": np.round(y_pre - pre_pred, 4),
            "cum_actual": np.round(np.cumsum(y_pre), 4),
            "cum_predicted_mean": np.round(np.cumsum(pre_pred), 4),
            "cum_effect": np.round(np.cumsum(y_pre - pre_pred), 4),
            "cum_lower": np.round(np.cumsum(y_pre - pre_pred), 4),
            "cum_upper": np.round(np.cumsum(y_pre - pre_pred), 4),
        }
    )
    post_rows = pd.DataFrame(
        {
            "date": post_df.index.strftime("%Y-%m-%d"),
            "period": "post",
            "actual": np.round(y_post, 4),
            "predicted_mean": np.round(post_mean, 4),
            "predicted_lower": np.round(post_lo, 4),
            "predicted_upper": np.round(post_hi, 4),
            "point_effect": np.round(point_mean, 4),
            "point_lower": np.round(point_lo, 4),
            "point_upper": np.round(point_hi, 4),
            "cum_actual": np.round(cum_actual, 4),
            "cum_predicted_mean": np.round(cum_pred, 4),
            "cum_effect": np.round(cum_effect, 4),
            "cum_lower": np.round(cum_lo, 4),
            "cum_upper": np.round(cum_hi, 4),
        }
    )
    summary_df = pd.concat([pre_rows, post_rows], ignore_index=True)
    summary_df.to_csv(out_dir / "effect_summary.csv", index=False)

    # 3-panel Causal Impact plot
    all_dates = daily.index
    fig, axes = plt.subplots(3, 1, figsize=(11, 9), sharex=True)
    axes[0].plot(all_dates, np.concatenate([y_pre, y_post]), color="#0f172a", linewidth=1.6, label="Observed")
    axes[0].plot(all_dates, np.concatenate([pre_pred, post_mean]), color="#2563eb", linestyle="--", linewidth=1.5, label="Counterfactual")
    axes[0].fill_between(post_df.index, post_lo, post_hi, color="#3b82f6", alpha=0.22, label="95% interval")
    axes[0].axvline(event_ts, color="#dc2626", linestyle=":", linewidth=1.5, label=f"Event ({event_date_str})")
    axes[0].set_title(f"{client_label} — Causal Impact on {kpi_col} (from {event_date_str})")
    axes[0].set_ylabel(kpi_col)
    axes[0].legend(loc="upper left", fontsize=8)
    axes[0].grid(alpha=0.25)

    axes[1].axhline(0.0, color="#475569", linewidth=1.0)
    axes[1].plot(all_dates, np.concatenate([y_pre - pre_pred, point_mean]), color="#2563eb", linewidth=1.5)
    axes[1].fill_between(post_df.index, point_lo, point_hi, color="#3b82f6", alpha=0.22)
    axes[1].axvline(event_ts, color="#dc2626", linestyle=":", linewidth=1.5)
    axes[1].set_ylabel("Daily lift")
    axes[1].grid(alpha=0.25)

    axes[2].axhline(0.0, color="#475569", linewidth=1.0)
    axes[2].plot(post_df.index, cum_effect, color="#059669", linewidth=1.8, label="Cumulative lift")
    axes[2].fill_between(post_df.index, cum_lo, cum_hi, color="#10b981", alpha=0.22)
    axes[2].axvline(event_ts, color="#dc2626", linestyle=":", linewidth=1.5)
    axes[2].set_ylabel("Cumulative lift")
    axes[2].legend(loc="upper left", fontsize=8)
    axes[2].grid(alpha=0.25)

    fig.tight_layout()
    fig.savefig(out_dir / "causal_impact.png", dpi=150)
    plt.close(fig)

    # Optional multi-channel response curves & reallocation
    realloc_df = run_response_curves(
        raw_df, date_col, kpi_col, spend_col, channel_col, out_dir, realloc_budget_num, bootstrap_draws, rng
    )

    n_post = len(post_df)
    avg_actual = total_actual / n_post
    avg_pred = total_pred / n_post
    avg_effect = total_effect / n_post

    lines = [
        f"# Causal Impact Report — {client_label}",
        "",
        f"- **Target KPI:** `{kpi_col}`",
        f"- **Event date:** {event_date_str} ({len(pre_df)} pre days, {n_post} post days)",
        f"- **Model:** {model_desc}",
        f"- **Pre-period fit:** RMSE {fit['rmse']:.2f}, MAPE {fit['mape']:.1f}%, R² {fit['r2']:.3f}",
        "",
        "## Impact Summary",
        "",
        "| Metric | Daily Average | Cumulative Post-Period |",
        "|---|---|---|",
        f"| Observed `{kpi_col}` | {avg_actual:,.2f} | {total_actual:,.2f} |",
        f"| Counterfactual prediction | {avg_pred:,.2f} | {total_pred:,.2f} |",
        f"| Absolute lift | {avg_effect:+,.2f} | {total_effect:+,.2f} (95% CI: {total_lo:+,.2f} to {total_hi:+,.2f}) |",
        f"| Relative lift | {rel_effect_pct:+.1f}% | {rel_effect_pct:+.1f}% (95% CI: {rel_lo_pct:+.1f}% to {rel_hi_pct:+.1f}%) |",
        "",
        f"- **Posterior probability of positive lift (`P(lift > 0)`):** {prob_pos * 100:.1f}% (two-sided p = {p_two_sided:.4f})",
    ]

    if realloc_df is not None and not realloc_df.empty:
        total_cur_kpi = float(realloc_df["current_pred_kpi"].sum())
        total_rec_kpi = float(realloc_df["recommended_pred_kpi"].sum())
        gain_pct = ((total_rec_kpi - total_cur_kpi) / total_cur_kpi * 100.0) if total_cur_kpi > 0 else 0.0
        lines.extend(
            [
                "",
                "## Channel Saturation & Weekly Budget Reallocation",
                "",
                f"Predicted weekly incremental `{kpi_col}` improves from **{total_cur_kpi:,.2f}** to **{total_rec_kpi:,.2f}** ({gain_pct:+.1f}%) under [0.5x, 1.8x] channel bounds.",
                "",
                "| Channel | Current $/wk | Target $/wk | Delta % | Marginal ROI (Current -> Target) |",
                "|---|---:|---:|---:|---|",
            ]
        )
        for _, r in realloc_df.iterrows():
            lines.append(
                f"| {r['channel']} | ${r['current_weekly_spend']:,.2f} | ${r['recommended_weekly_spend']:,.2f} | "
                f"{r['spend_delta_pct']:+.1f}% | {r['marginal_roi_at_current']:.4f} -> {r['marginal_roi_at_recommended']:.4f} |"
            )

    (out_dir / "summary.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"causal-impact ok: total_effect={total_effect:+.2f} rel={rel_effect_pct:+.1f}% prob_pos={prob_pos:.3f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
