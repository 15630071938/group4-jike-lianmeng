from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import hash_password, verify_password, create_token, get_current_user
from app.config import LOGIN_MAX_FAILS, LOGIN_LOCK_SECONDS
from app.database import get_db
from app.models import User, gen_uuid

router = APIRouter()


def _as_aware_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


class RegisterReq(BaseModel):
    username: str = Field(..., min_length=1, max_length=128, description="手机号或邮箱")
    password: str = Field(..., min_length=6, max_length=64)
    display_name: str = Field(..., min_length=1, max_length=64)


class LoginReq(BaseModel):
    username: str
    password: str


class UserResp(BaseModel):
    id: str
    username: str
    display_name: str
    role: str
    avatar_url: str


def ok(data=None, message="success"):
    return {"code": 0, "message": message, "data": data}


def fail(code: int, message: str, http_status: int = 400):
    raise HTTPException(status_code=http_status, detail={"code": code, "message": message})


@router.post("/register")
async def register(req: RegisterReq, db: AsyncSession = Depends(get_db)):
    existing = await db.execute(select(User).where(User.username == req.username))
    if existing.scalar_one_or_none():
        fail(1001, "该账号已被注册")
    user = User(
        id=gen_uuid(),
        username=req.username,
        password_hash=hash_password(req.password),
        display_name=req.display_name,
    )
    db.add(user)
    await db.commit()
    return ok({"user_id": user.id, "display_name": user.display_name}, "注册成功")


@router.post("/login")
async def login(req: LoginReq, db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(User).where(User.username == req.username))
    user = result.scalar_one_or_none()

    if not user or not verify_password(req.password, user.password_hash):
        if user:
            user.login_failed_count += 1
            # 只在未锁定时设置锁定时间，防止错误密码延长锁定
            if user.login_failed_count >= LOGIN_MAX_FAILS and not user.locked_until:
                user.locked_until = datetime.now(timezone.utc)
            await db.commit()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": 1002, "message": "账号或密码错误"},
        )

    if user.locked_until:
        locked_until = _as_aware_utc(user.locked_until)
        elapsed = (datetime.now(timezone.utc) - locked_until).total_seconds()
        if elapsed < LOGIN_LOCK_SECONDS:
            remaining = int(LOGIN_LOCK_SECONDS - elapsed)
            raise HTTPException(
                status_code=status.HTTP_423_LOCKED,
                detail={"code": 1003, "message": f"账号已锁定，请 {remaining} 秒后重试"},
            )
        user.locked_until = None

    user.login_failed_count = 0
    await db.commit()

    token = create_token(user.id)
    return ok({
        "token": token,
        "user": {
            "id": user.id,
            "username": user.username,
            "display_name": user.display_name,
            "role": user.role,
            "avatar_url": user.avatar_url,
        },
    }, "登录成功")


@router.get("/me")
async def me(user: User = Depends(get_current_user)):
    return ok({
        "id": user.id,
        "username": user.username,
        "display_name": user.display_name,
        "role": user.role,
        "avatar_url": user.avatar_url,
        "status_text": user.status_text or "",
    })


@router.post("/me/status")
async def update_status(data: dict, user: User = Depends(get_current_user),
                       db: AsyncSession = Depends(get_db)):
    text = (data.get("status_text", "") or "").strip()[:100]
    user.status_text = text
    await db.commit()
    return ok({"status_text": text}, "状态已更新")
