"""Geminiモデル選定サービスの利用側（Python用・標準ライブラリのみ）

環境変数
    MODEL_SERVICE_URL   : 選定サービスのWebアプリURL（/exec で終わる）
    MODEL_SERVICE_TOKEN : 選定サービスの ACCESS_TOKEN と同じ値
    GEMINI_MODELS_CACHE : （任意）キャッシュファイルの場所。既定は ~/.cache/gemini_models.json

使い方
    from gemini_models import get_model, report_failure

    model = get_model("middle")             # "low" / "middle" / "high"
    ...呼び出しが404なら...
    model = report_failure(model, "middle")  # 代わりに使うモデル名

コマンドラインからも使える
    python gemini_models.py middle   → モデル名を1行で出力

取得結果は6時間キャッシュする。サービスに接続できないときは、最後に取得できた値、
それもなければ gemini-flash-latest などの別名を使う。
404を報告したモデルは、サービス側で選び直されるまで別名に置き換えて使う。
"""

import json
import logging
import os
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

CACHE_SEC = 6 * 60 * 60
TIMEOUT_SEC = 60
FALLBACKS = {
    "low": "gemini-flash-lite-latest",
    "middle": "gemini-flash-latest",
    "high": "gemini-pro-latest",
}
CACHE_FILE = Path(os.environ.get("GEMINI_MODELS_CACHE",
                                 Path.home() / ".cache" / "gemini_models.json"))

log = logging.getLogger(__name__)


def _fetch(params: dict) -> dict:
    """サービスを呼び出し、{kind: model} を返す"""
    url = os.environ.get("MODEL_SERVICE_URL")
    token = os.environ.get("MODEL_SERVICE_TOKEN")
    if not url or not token:
        raise RuntimeError("MODEL_SERVICE_URL / MODEL_SERVICE_TOKEN が未設定です")
    query = urllib.parse.urlencode({**params, "token": token})
    with urllib.request.urlopen(f"{url}?{query}", timeout=TIMEOUT_SEC) as res:
        data = json.load(res)  # GASのリダイレクトは自動でたどる
    if "error" in data:
        raise RuntimeError(data["error"])
    return {kind: v["model"] for kind, v in data.items()
            if isinstance(v, dict) and v.get("model")}


def _read_cache() -> dict:
    try:
        return json.loads(CACHE_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _write_cache(models: dict) -> None:
    try:
        CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
        CACHE_FILE.write_text(json.dumps({"fetched_at": time.time(), "models": models}),
                              encoding="utf-8")
    except OSError as e:
        log.warning("キャッシュの保存に失敗: %s", e)


def get_model(kind: str) -> str:
    """種類（"low" / "middle" / "high"）に対応するモデル名を返す"""
    kind = kind.lower()
    cache = _read_cache()
    models = cache.get("models", {})
    if kind in models and time.time() - cache.get("fetched_at", 0) < CACHE_SEC:
        return models[kind]
    try:
        models = _fetch({})
        _write_cache(models)
    except Exception as e:  # 接続できなければ、古いキャッシュか別名で動かす
        log.warning("モデル選定サービスに接続できません: %s", e)
    model = models.get(kind) or FALLBACKS.get(kind)
    if not model:
        raise RuntimeError(f"種類「{kind}」のモデルが設定されていません")
    return model


def report_failure(model: str, kind: str) -> str:
    """モデルが使えなかった（404など）ことを報告し、代わりに使うモデル名を返す"""
    kind = kind.lower()
    try:
        models = _fetch({"action": "report", "model": model})
    except Exception as e:
        log.warning("モデル選定サービスへの報告に失敗: %s", e)
        return FALLBACKS.get(kind, model)
    # サービス側は自動で切り替えないので、選び直されるまでは別名（*-latest）を使う
    models = {k: (FALLBACKS.get(k, v) if v == model else v) for k, v in models.items()}
    _write_cache(models)
    return models.get(kind) or FALLBACKS.get(kind, model)


if __name__ == "__main__":
    print(get_model(sys.argv[1] if len(sys.argv) > 1 else "middle"))
