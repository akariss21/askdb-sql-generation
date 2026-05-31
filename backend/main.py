import logging
from pathlib import Path

import uvicorn
from fastapi import FastAPI
from fastapi import HTTPException
from fastapi import Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from src.api import routes
from src.core.db import init_db

LOG_DIR = Path(__file__).resolve().parent / "logs"
LOG_DIR.mkdir(parents=True, exist_ok=True)
ERROR_LOG_FILE = LOG_DIR / "backend-errors.log"

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
    handlers=[
        logging.StreamHandler(),
        logging.FileHandler(ERROR_LOG_FILE, encoding="utf-8"),
    ],
)

error_logger = logging.getLogger("askdb.errors")

app = FastAPI()

ALLOWED_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://askdb.asia",
    "http://www.askdb.asia",
    "https://askdb.asia",
    "https://www.askdb.asia",
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition"],
)


@app.exception_handler(Exception)
async def unhandled_exception_logger(request: Request, exc: Exception):
    error_logger.exception("Unhandled backend error: %s %s", request.method, request.url.path)
    return JSONResponse(status_code=500, content={"detail": "Internal Server Error"})


@app.exception_handler(HTTPException)
async def http_exception_logger(request: Request, exc: HTTPException):
    if exc.status_code >= 500:
        error_logger.error(
            "HTTP %s backend error: %s %s detail=%s",
            exc.status_code,
            request.method,
            request.url.path,
            exc.detail,
        )
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})


@app.on_event("startup")
def on_startup() -> None:
    init_db()


app.include_router(routes.router)

if __name__ == "__main__":
    uvicorn.run(app, host="localhost", port=8000)
