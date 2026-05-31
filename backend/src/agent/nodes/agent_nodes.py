import json
from typing import Dict

from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.runnables import RunnableConfig

from src.agent.nodes.util_nodes import filter_messages
from src.agent.state import State
from src.core.text2sql_model import get_text2sql_model


def business_analyst_node(state: State, config: RunnableConfig) -> Dict:
    messages = filter_messages(state.messages)

    user_messages = [m.content for m in messages if isinstance(m, HumanMessage)]
    if not user_messages:
        return {
            "messages": [
                AIMessage(content=json.dumps({
                    "mismatch": "No user request provided."
                }, ensure_ascii=False))
            ]
        }

    question = user_messages[-1].strip()

    model = get_text2sql_model()
    sql = model.generate_sql(
        dialect=state.database_dialect,
        schema=state.schema_context,
        question=question,
    )

    if not sql:
        payload = {"mismatch": "Failed to generate SQL."}
    else:
        payload = {"sql_query": sql}

    return {
        "messages": [
            AIMessage(content=json.dumps(payload, ensure_ascii=False))
        ]
    }