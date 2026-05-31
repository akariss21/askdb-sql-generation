from __future__ import annotations

import re
import json
from threading import Lock
from urllib import error, request

from src.core.config import config


_model_instance: Text2SQLModel | None = None
_model_lock = Lock()


def _safe_int(value: object, default: int) -> int:
    try:
        parsed = int(value)
        return parsed if parsed > 0 else default
    except Exception:
        return default


def _safe_float(value: object, default: float) -> float:
    try:
        return float(value)
    except Exception:
        return default


class Text2SQLModel:
    def __init__(self) -> None:
        self.ollama_url = getattr(config, "sql_ollama_url", "http://ollama:11434/api/generate")
        self.ollama_model = getattr(config, "sql_ollama_model", "askdb-sql")
        self.timeout = _safe_int(getattr(config, "sql_ollama_timeout", 180), 180)
        self.max_schema_chars = _safe_int(getattr(config, "sql_max_schema_chars", 12000), 12000)
        self.max_question_chars = _safe_int(getattr(config, "sql_max_question_chars", 2000), 2000)
        self.num_ctx = _safe_int(getattr(config, "sql_ollama_num_ctx", 4096), 4096)
        self.num_predict = _safe_int(getattr(config, "sql_ollama_num_predict", 96), 96)
        self.temperature = _safe_float(getattr(config, "sql_ollama_temperature", 0), 0)

        self.system_prompt = (
            "You are a text-to-SQL model. Return exactly one SQL query. "
            "Do not explain. Do not use markdown fences. Do not add comments."
        )

    def _trim_schema(self, schema: str) -> str:
        schema = (schema or "").strip()
        if len(schema) <= self.max_schema_chars:
            return schema
        return schema[: self.max_schema_chars]

    def _trim_question(self, question: str) -> str:
        question = (question or "").strip()
        if len(question) <= self.max_question_chars:
            return question
        return question[: self.max_question_chars]

    @staticmethod
    def clean_sql(text: str) -> str:
        text = (text or "").strip()

        text = text.replace("```sql", "")
        text = text.replace("```", "")
        text = text.replace("<|im_end|>", "")
        text = text.replace("<|assistant|>", "")
        text = text.replace("<|endoftext|>", "")
        text = text.strip()

        if text.lower().startswith("sql:"):
          text = text[4:].strip()

        match = re.search(
          r"\b(SELECT|WITH|INSERT|UPDATE|DELETE)\b[\s\S]*?;",
          text,
          re.IGNORECASE,
        )

        if match:
          return match.group(0).strip()

        lines = [
          line.strip()
          for line in text.splitlines()
          if line.strip()
        ]

        for line in lines:
          if re.match(r"^(SELECT|WITH|INSERT|UPDATE|DELETE)\b", line, re.IGNORECASE):
              return line.rstrip(";") + ";"

        return text

    def _post_json(self, payload: dict) -> dict:
        body = json.dumps(payload).encode("utf-8")
        req = request.Request(
            self.ollama_url,
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )

        try:
            with request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8")
        except error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"Ollama HTTP {exc.code}: {detail}") from exc
        except error.URLError as exc:
            raise RuntimeError(f"Ollama connection error: {exc.reason}") from exc

        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"Invalid JSON from Ollama: {raw[:500]}") from exc

    def generate_sql(self, dialect: str, schema: str, question: str) -> str:
        safe_schema = self._trim_schema(schema)
        safe_question = self._trim_question(question)

        prompt = f"""### DIALECT
{dialect}

### SCHEMA
{safe_schema}

### QUESTION
{safe_question}

### RULES
- Output SQL only
- Use only tables and columns from schema
- No comments
- No prose"""

        payload = {
            "model": self.ollama_model,
            "prompt": prompt,
            "system": self.system_prompt,
            "stream": False,
            "options": {
                "temperature": self.temperature,
                "num_ctx": self.num_ctx,
                "num_predict": self.num_predict,
                "stop": [
                    "```",
                    "Explanation:",
                    "Result:",
                    "Ответ:",
                    "\n\n"
                ],
            },
        }

        result = self._post_json(payload)
        return self.clean_sql(result.get("response", ""))


def get_text2sql_model() -> Text2SQLModel:
    global _model_instance

    if _model_instance is not None:
        return _model_instance

    with _model_lock:
        if _model_instance is None:
            _model_instance = Text2SQLModel()

    return _model_instance