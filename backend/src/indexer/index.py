from typing import List, Dict, Any, Tuple

from sqlalchemy import create_engine, MetaData
from src.core.models import DatabaseCredentials
from src.core.vector_store import add_documents

SCHEMA_COLLECTION_NAME = "database_schema_details"


def construct_db_uri(credentials: DatabaseCredentials) -> str:
    dialect_map = {
        "postgres": "postgresql+psycopg",
        "mysql": "mysql+pymysql",
        "clickhouse": "clickhouse+native",
        "plsql": "oracle+oracledb",
    }
    dialect_part = dialect_map.get(credentials.engine)
    if not dialect_part:
        raise ValueError(f"Unsupported database engine: {credentials.engine}")
    return f"{dialect_part}://{credentials.username}:{credentials.password}@{credentials.host}:{credentials.port}/{credentials.database}"


def _create_schema_documents(metadata: MetaData, thread_id) -> (List[str], List[Dict[str, Any]], List[str]):
    docs, metadatas, ids = [], [], []

    for table_name, table in metadata.tables.items():
        doc_content = f"Table name: {table_name}\n"
        doc_content += "Columns:\n"
        for column in table.columns:
            col_info = f"- {column.name} (type: {column.type})"
            if column.primary_key:
                col_info += " [PRIMARY KEY]"
            if column.foreign_keys:
                fk = next(iter(column.foreign_keys))
                col_info += f" (references {fk.column.table.name}.{fk.column.name})"
            doc_content += col_info + "\n"

        docs.append(doc_content)
        metadatas.append({"table_name": table_name})
        ids.append(f"table_{thread_id}_{table_name}")

    return docs, metadatas, ids


def _summarize_schema_without_llm(metadata: MetaData) -> str:
    table_names = list(metadata.tables.keys())
    table_count = len(table_names)
    column_count = sum(len(table.columns) for table in metadata.tables.values())

    preview_tables = ", ".join(table_names[:10])
    if len(table_names) > 10:
        preview_tables += ", ..."

    return (
        f"Database contains {table_count} tables and {column_count} columns in total. "
        f"Main tables: {preview_tables}."
    )


def index_database(database_uri: str, thread_id: str) -> Tuple[str, str]:
    try:
        engine = create_engine(database_uri)
        metadata = MetaData()
        metadata.reflect(bind=engine)
    except Exception as e:
        return "", f"Error: Could not reflect database schema. Details: {e}"

    if not metadata.tables:
        return "No tables found in the database.", ""

    docs, metadatas, ids = _create_schema_documents(metadata, thread_id)

    add_documents(
        collection_name=SCHEMA_COLLECTION_NAME,
        documents=docs,
        metadatas=metadatas,
        ids=ids,
        thread_id=thread_id
    )

    schema_string_for_summary = "\n\n".join(docs)
    summary = _summarize_schema_without_llm(metadata)
    return summary, schema_string_for_summary
