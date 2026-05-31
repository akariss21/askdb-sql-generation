from typing import Literal
from typing import TypedDict, Any, List, Optional

from langchain_core.messages import ToolMessage
from pydantic import BaseModel, Field


class DatabaseCredentials(BaseModel):
    engine: Literal["postgres", "mysql", "clickhouse", "plsql"] = Field(default="postgres")
    host: str = Field(default="aws-1-ap-southeast-1.pooler.supabase.com")  # validate
    port: int = Field(default=5432)
    username: str = Field(default="postgres.nwfeyqxkrjognttgwgwu")
    password: str = Field(default="SniperAgent87_87")
    database: str = Field(default="postgres")


class Message(BaseModel):
    content: str
    role: Literal["user", "developer", "assistant"]


class SQLUpdate(TypedDict):
    sql_query: Optional[str]
    query_results: Optional[List[Any]]
    messages: List[ToolMessage]
