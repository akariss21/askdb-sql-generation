from chromadb.utils.embedding_functions import DefaultEmbeddingFunction

_embedding_function_cache = None


def get_embedding_function():
    """
    Returns a local embedding function backed by Chroma's default ONNX MiniLM model.
    This avoids pulling torch/CUDA wheels during Docker build.
    """

    global _embedding_function_cache

    if _embedding_function_cache is not None:
        return _embedding_function_cache

    _embedding_function_cache = DefaultEmbeddingFunction()
    return _embedding_function_cache