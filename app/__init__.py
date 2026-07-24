import uuid
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.base import BaseHTTPMiddleware

from app.database import init_db
from app.routers.auth_router import router as auth_router
from app.routers.chat_router import router as chat_router
from app.routers.ws_router import router as ws_router
from app.routers.page_router import router as page_router


class RequestIDMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        request_id = request.headers.get("X-Request-ID", uuid.uuid4().hex[:12])
        request.state.request_id = request_id
        response = await call_next(request)
        response.headers["X-Request-ID"] = request_id
        # 给静态资源和上传文件加缓存
        if request.url.path.startswith("/uploads/"):
            response.headers["Cache-Control"] = "public, max-age=3600"
        elif request.url.path.startswith("/static/"):
            response.headers["Cache-Control"] = "public, max-age=3600"
        return response


@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    yield


def create_app() -> FastAPI:
    app = FastAPI(title="轻量团队即时沟通工具", version="1.0", lifespan=lifespan)

    app.add_middleware(RequestIDMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    app.mount("/static", StaticFiles(directory="app/static"), name="static")
    app.mount("/uploads", StaticFiles(directory="uploads"), name="uploads")

    app.include_router(auth_router, prefix="/api/auth", tags=["认证"])
    app.include_router(chat_router, prefix="/api", tags=["聊天"])
    app.include_router(ws_router, tags=["WebSocket"])
    app.include_router(page_router, tags=["页面"])

    return app
