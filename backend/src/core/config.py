from pathlib import Path
from typing import Literal

from dotenv import load_dotenv
from pydantic_settings import BaseSettings

load_dotenv()


class Config(BaseSettings):
    env: Literal["dev", "prod"]
    port: int
    project_version: str = "v0.0.0"

    app_db_host: str = "postgres"
    app_db_port: int = 5432
    app_db_username: str = "askdb"
    app_db_password: str = "askdb"
    app_db_name: str = "askdb"

    test_db_engine: str
    test_db_host: str
    test_db_port: int
    test_db_username: str
    test_db_password: str
    test_db_name: str

    context_token_limit: int = 64_128

    sql_base_model_id: str = "models/base/Qwen3-4B-Instruct-2507"
    sql_adapter_path: str = "models/checkpoint-500"
    sql_max_new_tokens: int = 256
    sql_ollama_url: str = "http://askdb-ollama:11434/api/generate"
    sql_ollama_model: str = "askdb-sql"
    sql_ollama_timeout: int = 240
    sql_ollama_num_ctx: int = 4096
    sql_ollama_num_predict: int = 96
    sql_ollama_temperature: float = 0
    sql_max_schema_chars: int = 12000
    sql_max_question_chars: int = 2000

    openai_api_key: str | None = None
    openai_model: str = "gpt-4.1-mini"


config = Config(_env_file=Path(__file__).parents[3] / ".env")