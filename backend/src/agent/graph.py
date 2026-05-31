import sqlite3

from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.constants import END
from langgraph.graph import StateGraph, START

from src.agent.nodes.agent_nodes import business_analyst_node
from src.agent.nodes.util_nodes import init_node, init_condition
from src.agent.state import State

conn = sqlite3.connect("checkpoints.sqlite", check_same_thread=False)
checkpointer = SqliteSaver(conn)

builder = StateGraph(State)

builder.add_node("init_node", init_node)
builder.add_node("business_analyst", business_analyst_node)

builder.add_edge(START, "init_node")

builder.add_conditional_edges(
    "init_node",
    init_condition,
    ["business_analyst", END]
)

builder.add_edge("business_analyst", END)

graph = builder.compile(checkpointer=checkpointer)