import json
import os
import random
import string
import time
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, Query, UploadFile, File as FileParam
from pydantic import BaseModel, Field
from sqlalchemy import select, func, and_, or_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.auth import get_current_user
from app.config import MESSAGE_PAGE_SIZE, MAX_CONTENT_LENGTH, ROOM_CODE_LENGTH
from app.database import get_db
from app.models import (User, Conversation, ConversationMember, Message, MessageAck,
                        Friend, Sticker, gen_uuid, utcnow)

router = APIRouter()


def ok(data=None, message="success"):
    return {"code": 0, "message": message, "data": data}


def _gen_room_code() -> str:
    chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    return "".join(random.choices(chars, k=ROOM_CODE_LENGTH))


# ─── 会话 ───────────────────────────────────────────────

class CreateRoomReq(BaseModel):
    room_name: str = Field(default="", max_length=128)
    join_mode: str = Field(default="code")
    max_members: int = Field(default=100, ge=2, le=500)


class JoinRoomReq(BaseModel):
    room_code: str = Field(..., min_length=1)


@router.post("/conversations/room")
async def create_room(req: CreateRoomReq, user: User = Depends(get_current_user),
                      db: AsyncSession = Depends(get_db)):
    name = req.room_name.strip()
    if not name:
        name = f"{user.display_name}的房间"

    code = _gen_room_code()
    # 防冲突
    for _ in range(5):
        exists = await db.execute(select(Conversation).where(Conversation.room_code == code))
        if not exists.scalar_one_or_none():
            break
        code = _gen_room_code()

    conv = Conversation(
        id=gen_uuid(),
        name=name,
        type="room",
        room_code=code,
        join_mode=req.join_mode,
        max_members=req.max_members,
        owner_id=user.id,
    )
    member = ConversationMember(
        id=gen_uuid(),
        conversation_id=conv.id,
        user_id=user.id,
        role="owner",
    )
    db.add_all([conv, member])
    await db.commit()

    return ok({
        "room_id": conv.id,
        "room_name": conv.name,
        "room_code": conv.room_code,
        "join_mode": conv.join_mode,
        "max_members": conv.max_members,
        "member_count": 1,
        "created_time": conv.created_at.isoformat() + "Z",
    }, "房间创建成功")


@router.post("/conversations/join")
async def join_room(req: JoinRoomReq, user: User = Depends(get_current_user),
                    db: AsyncSession = Depends(get_db)):
    result = await db.execute(
        select(Conversation).where(Conversation.room_code == req.room_code.strip().upper())
    )
    conv = result.scalar_one_or_none()
    if not conv:
        return {"code": 2001, "message": "房间不存在或加入码无效", "data": None}
    if conv.status != "active":
        return {"code": 2002, "message": "房间已关闭", "data": None}

    # 检查是否已在房间
    exist_member = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv.id,
            ConversationMember.user_id == user.id,
        )
    )
    if exist_member.scalar_one_or_none():
        return ok({
            "room_id": conv.id,
            "room_name": conv.name,
            "already_member": True,
        }, "你已在房间中")

    # 检查容量
    count_result = await db.execute(
        select(func.count(ConversationMember.id)).where(
            ConversationMember.conversation_id == conv.id
        )
    )
    member_count = count_result.scalar()
    if member_count >= conv.max_members:
        return {"code": 2003, "message": "房间人数已满", "data": None}

    member = ConversationMember(
        id=gen_uuid(),
        conversation_id=conv.id,
        user_id=user.id,
        role="member",
    )
    db.add(member)
    await db.commit()

    return ok({
        "room_id": conv.id,
        "room_name": conv.name,
        "member_count": member_count + 1,
        "already_member": False,
    }, "加入成功")


@router.get("/conversations")
async def list_conversations(user: User = Depends(get_current_user),
                             db: AsyncSession = Depends(get_db)):
    # 查所有成员记录（含 pinned_at）
    mem_rows = await db.execute(
        select(ConversationMember.conversation_id, ConversationMember.pinned_at)
        .where(ConversationMember.user_id == user.id)
    )
    member_map = {row[0]: row[1] for row in mem_rows.all()}
    if not member_map:
        return ok([])

    result = await db.execute(
        select(Conversation).where(
            Conversation.id.in_(list(member_map.keys())),
            Conversation.status != "dissolved")
        .order_by(Conversation.created_at.desc()))
    convs = result.scalars().all()
    if not convs:
        return ok([])

    # 置顶优先，然后按创建时间倒序
    convs.sort(key=lambda c: (
        0 if member_map.get(c.id) else 1,  # 有 pinned_at 的排前面
        -(member_map.get(c.id) or 0).timestamp() if member_map.get(c.id) else 0,  # 置顶时间越近越靠前
    ) if member_map.get(c.id) else (1, 0))

    conv_ids = [c.id for c in convs]
    conv_map = {c.id: c for c in convs}

    # 批量: 私聊对方名字和头像
    single_info = {}
    single_ids = [c.id for c in convs if c.type == "single"]
    if single_ids:
        info_rows = await db.execute(
            select(ConversationMember.conversation_id, User.display_name, User.avatar_url)
            .join(User, ConversationMember.user_id == User.id)
            .where(ConversationMember.conversation_id.in_(single_ids),
                   ConversationMember.user_id != user.id))
        for row in info_rows:
            single_info[row[0]] = (row[1], row[2] or "")

    # 批量: 最新消息 (每会话取1条，按 created_at 降序)
    last_msg_map = {}
    latest_times = (
        select(Message.conversation_id, func.max(Message.created_at).label("max_time"))
        .where(Message.conversation_id.in_(conv_ids))
        .group_by(Message.conversation_id)
    ).subquery()
    last_msgs = await db.execute(
        select(Message.conversation_id, Message.content, Message.created_at, Message.message_type)
        .join(latest_times, (Message.conversation_id == latest_times.c.conversation_id) & (Message.created_at == latest_times.c.max_time))
    )
    for row in last_msgs:
        preview = row[1]
        if row[3] == "image":
            preview = "[图片]"
        elif row[3] == "sticker":
            preview = "[表情包]"
        elif row[3] == "file":
            try:
                import json
                finfo = json.loads(row[1])
                preview = f"[文件] {finfo.get('name', '')}"
            except Exception:
                preview = "[文件]"
        elif row[3] == "recalled":
            preview = "[消息已撤回]"
        last_msg_map[row[0]] = (preview[:50], row[2])

    # 批量: 未读数
    unread_map = {}
    ack_sub = select(MessageAck.message_id).where(MessageAck.receiver_id == user.id)
    unread_rows = await db.execute(
        select(Message.conversation_id, func.count(Message.id))
        .where(Message.conversation_id.in_(conv_ids),
               Message.sender_id != user.id,
               Message.id.not_in(ack_sub))
        .group_by(Message.conversation_id))
    for row in unread_rows:
        unread_map[row[0]] = row[1]

    items = []
    for c in convs:
        if c.type == "single":
            name, avt = single_info.get(c.id, (c.name, ""))
        else:
            name, avt = c.name, c.avatar_url or ""
        last = last_msg_map.get(c.id)
        items.append({
            "id": c.id,
            "name": name,
            "type": c.type,
            "room_code": c.room_code,
            "avatar_url": avt,
            "last_message": last[0][:50] if last else "",
            "last_time": last[1].isoformat() + "Z" if last else c.created_at.isoformat() + "Z",
            "unread": min(unread_map.get(c.id, 0), 99),
            "pinned": bool(member_map.get(c.id)),
        })

    return ok(items)


@router.get("/conversations/{conv_id}")
async def get_conversation(conv_id: str, user: User = Depends(get_current_user),
                           db: AsyncSession = Depends(get_db)):
    # 校验权限
    mem_result = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    if not mem_result.scalar_one_or_none():
        return {"code": 3002, "message": "无权访问", "data": None}

    conv = await db.get(Conversation, conv_id)
    if not conv:
        return {"code": 3003, "message": "会话不存在", "data": None}
    if conv.status == "dissolved":
        return {"code": 3003, "message": "该群聊已解散", "data": None}

    name = conv.name
    avatar = conv.avatar_url or ""
    mood = ""
    if conv.type == "single":
        other = await db.execute(
            select(User.display_name, User.avatar_url, User.status_text).join(ConversationMember).where(
                ConversationMember.conversation_id == conv_id,
                ConversationMember.user_id != user.id,
            ).limit(1)
        )
        other_row = other.one_or_none()
        if other_row:
            name, avatar, mood = other_row[0], other_row[1] or "", other_row[2] or ""

    count_result = await db.execute(
        select(func.count(ConversationMember.id)).where(
            ConversationMember.conversation_id == conv.id
        )
    )
    return ok({
        "id": conv.id,
        "name": name,
        "type": conv.type,
        "room_code": conv.room_code,
        "avatar_url": avatar,
        "mood": mood,
        "join_mode": conv.join_mode,
        "max_members": conv.max_members,
        "owner_id": conv.owner_id,
        "member_count": count_result.scalar(),
        "is_owner": conv.owner_id == user.id,
    })


# ─── 消息 ───────────────────────────────────────────────

class SendMessageReq(BaseModel):
    conversation_id: str
    content: str = Field(..., min_length=1)
    message_type: str = Field(default="text")
    client_send_time: int = Field(default_factory=lambda: int(time.time() * 1000))


@router.post("/messages")
async def send_message(req: SendMessageReq, user: User = Depends(get_current_user),
                       db: AsyncSession = Depends(get_db)):
    if req.message_type == "text" and len(req.content) > MAX_CONTENT_LENGTH:
        return {"code": 3004, "message": f"消息长度不能超过{MAX_CONTENT_LENGTH}字符", "data": None}
    # 校验会话权限
    mem_result = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == req.conversation_id,
            ConversationMember.user_id == user.id,
        )
    )
    if not mem_result.scalar_one_or_none():
        return {"code": 3001, "message": "无权在此会话发送消息", "data": None}

    conv = await db.get(Conversation, req.conversation_id)
    if not conv or conv.status != "active":
        return {"code": 3005, "message": "Conversation is closed", "data": None}

    now_ms = int(time.time() * 1000)
    msg = Message(
        id=gen_uuid(),
        conversation_id=req.conversation_id,
        sender_id=user.id,
        content=req.content,
        message_type=req.message_type,
        client_send_time=req.client_send_time,
        server_receive_time=now_ms,
    )
    db.add(msg)
    await db.commit()

    return ok({
        "message_id": msg.id,
        "server_receive_time": now_ms,
    }, "发送成功")


@router.get("/conversations/{conv_id}/messages")
async def get_messages(
    conv_id: str,
    before: str = Query(default=None, description="游标: 取此消息之前的消息"),
    limit: int = Query(default=MESSAGE_PAGE_SIZE, ge=1, le=100),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    # 校验权限
    mem_result = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    if not mem_result.scalar_one_or_none():
        return {"code": 3002, "message": "无权访问此会话", "data": None}
    conv = await db.get(Conversation, conv_id)
    if conv and conv.status == "dissolved":
        return {"code": 3003, "message": "该群聊已解散", "data": None}

    q = (
        select(Message)
        .where(Message.conversation_id == conv_id)
        .order_by(Message.created_at.desc())
        .limit(limit)
    )
    if before:
        try:
            cursor_time = datetime.fromisoformat(before)
            q = q.where(Message.created_at < cursor_time)
        except (ValueError, TypeError):
            pass

    result = await db.execute(q.options(selectinload(Message.sender)))
    messages = result.scalars().all()

    # 取发送者信息
    sender_ids = {m.sender_id for m in messages}
    sender_result = await db.execute(select(User).where(User.id.in_(sender_ids)))
    senders = {u.id: u for u in sender_result.scalars().all()}

    items = []
    for m in reversed(messages):
        s = senders.get(m.sender_id)
        reply_to = None
        if m.reply_to:
            try: reply_to = json.loads(m.reply_to)
            except: pass
        mention_all = m.message_type == "text" and ("@all" in (m.content or "").lower() or "@所有人" in (m.content or ""))
        items.append({
            "id": m.id,
            "conversation_id": m.conversation_id,
            "sender_id": m.sender_id,
            "sender_name": s.display_name if s else "未知",
            "sender_avatar": s.avatar_url if s else "",
            "content": m.content,
            "message_type": m.message_type,
            "client_send_time": m.client_send_time,
            "server_receive_time": m.server_receive_time,
            "reply_to": reply_to,
            "mention_all": mention_all,
            "created_at": m.created_at.isoformat() + "Z",
        })

    has_more = len(messages) >= limit
    return ok({
        "messages": items,
        "has_more": has_more,
        "next_cursor": messages[0].created_at.isoformat() + "Z" if has_more and messages else None,
    })


@router.get("/conversations/{conv_id}/members")
async def get_members(conv_id: str, user: User = Depends(get_current_user),
                      db: AsyncSession = Depends(get_db)):
    mem_result = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    if not mem_result.scalar_one_or_none():
        return {"code": 3002, "message": "无权访问", "data": None}

    result = await db.execute(
        select(ConversationMember, User)
        .join(User, ConversationMember.user_id == User.id)
        .where(ConversationMember.conversation_id == conv_id)
        .order_by(ConversationMember.joined_at)
    )
    rows = result.all()

    from app.ws_manager import manager as ws_mgr
    members = []
    for m, u in rows:
        members.append({
            "user_id": u.id,
            "display_name": u.display_name,
            "avatar_url": u.avatar_url,
            "role": m.role,
            "online": ws_mgr.is_online(u.id),
            "joined_at": m.joined_at.isoformat() + "Z" if m.joined_at else None,
        })

    return ok(members)


def fmt_time(dt):
    """返回 UTC ISO 时间字符串（带 Z 后缀）"""
    if dt is None: return ""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat() + "Z"


# ─── 图片上传 ───────────────────────────────────────────────

ALLOWED_IMAGE_TYPES = {"image/jpeg", "image/png", "image/gif", "image/webp"}
ALLOWED_FILE_TYPES = {
    "image/jpeg", "image/png", "image/gif", "image/webp",
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "text/plain",
    "application/zip",
    "application/x-zip-compressed",
}
MAX_IMAGE_SIZE = 10 * 1024 * 1024
MAX_FILE_SIZE = 50 * 1024 * 1024
UPLOAD_DIR = "uploads"


@router.post("/upload/image")
async def upload_image(file: UploadFile = FileParam(...),
                       user: User = Depends(get_current_user)):
    if not file.filename:
        return {"code": 4001, "message": "请选择文件", "data": None}
    ext = os.path.splitext(file.filename.lower())[1]
    if ext not in {".jpg", ".jpeg", ".png", ".gif", ".webp"}:
        return {"code": 4001, "message": "仅支持 JPG、PNG、GIF、WEBP 格式", "data": None}
    content = await file.read()
    if len(content) > MAX_IMAGE_SIZE:
        return {"code": 4002, "message": "图片大小不能超过 10MB", "data": None}
    filename = f"{gen_uuid()}{ext}"
    with open(os.path.join(UPLOAD_DIR, filename), "wb") as f:
        f.write(content)
    return ok({"url": f"/uploads/{filename}", "filename": file.filename, "size": len(content),
               "file_type": "image"})


@router.post("/upload/file")
async def upload_file(file: UploadFile = FileParam(...),
                      user: User = Depends(get_current_user)):
    ext = os.path.splitext(file.filename.lower())[1] if file.filename else ""
    if ext not in {".jpg",".jpeg",".png",".gif",".webp",".pdf",".docx",".xlsx",".pptx",".txt",".zip"}:
        return {"code": 4101, "message": "不支持的文件类型", "data": None}
    content = await file.read()
    is_image = ext in {".jpg",".jpeg",".png",".gif",".webp"}
    max_size = MAX_IMAGE_SIZE if is_image else MAX_FILE_SIZE
    if len(content) > max_size:
        return {"code": 4102, "message": f"文件大小不能超过 {max_size // 1024 // 1024}MB", "data": None}
    filename = f"{gen_uuid()}{ext}"
    with open(os.path.join(UPLOAD_DIR, filename), "wb") as f:
        f.write(content)
    file_type = "image" if is_image else "file"
    return ok({"url": f"/uploads/{filename}", "filename": file.filename, "size": len(content),
               "file_type": file_type})


# ─── 消息撤回 ───────────────────────────────────────────────


@router.post("/messages/{msg_id}/recall")
async def recall_message(msg_id: str, user: User = Depends(get_current_user),
                         db: AsyncSession = Depends(get_db)):
    msg = await db.get(Message, msg_id)
    if not msg:
        return {"code": 7001, "message": "消息不存在", "data": None}
    if msg.sender_id != user.id:
        return {"code": 7002, "message": "只能撤回自己发送的消息", "data": None}

    now = datetime.now(timezone.utc)
    msg_time = msg.created_at.replace(tzinfo=timezone.utc) if msg.created_at.tzinfo is None else msg.created_at
    elapsed = (now - msg_time).total_seconds()
    if elapsed > 120:
        return {"code": 7003, "message": "已超过 2 分钟，无法撤回", "data": None}

    msg.content = "[消息已撤回]"
    msg.message_type = "recalled"
    await db.commit()
    # 推送撤回事件给所有人
    from app.ws_manager import manager as ws_mgr
    members_result = await db.execute(
        select(ConversationMember.user_id).where(
            ConversationMember.conversation_id == msg.conversation_id))
    member_ids = [row[0] for row in members_result.all()]
    for uid in member_ids:
        await ws_mgr.send_to_user(uid, "message.recalled", {
            "message_id": msg_id, "conversation_id": msg.conversation_id})
    return ok({"message_id": msg_id, "conversation_id": msg.conversation_id}, "已撤回")


# ─── 成员管理 ───────────────────────────────────────────────


@router.post("/conversations/{conv_id}/members/add")
async def add_member(conv_id: str, data: dict, user: User = Depends(get_current_user),
                     db: AsyncSession = Depends(get_db)):
    # 校验操作权限
    member = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    member = member.scalar_one_or_none()
    if not member or member.role not in ("owner", "admin"):
        return {"code": 8001, "message": "仅群主或管理员可添加成员", "data": None}

    conv = await db.get(Conversation, conv_id)
    if not conv or conv.type == "single":
        return {"code": 8002, "message": "该会话不支持此操作", "data": None}

    target_username = data.get("username", "").strip()
    target_result = await db.execute(
        select(User).where(User.username == target_username)
    )
    target = target_result.scalar_one_or_none()
    if not target:
        return {"code": 8003, "message": "用户不存在", "data": None}

    exists = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == target.id,
        )
    )
    if exists.scalar_one_or_none():
        return {"code": 8004, "message": "该用户已在群聊中", "data": None}

    count_result = await db.execute(
        select(func.count(ConversationMember.id)).where(
            ConversationMember.conversation_id == conv_id
        )
    )
    if count_result.scalar() >= conv.max_members:
        return {"code": 8005, "message": "房间人数已满", "data": None}

    db.add(ConversationMember(id=gen_uuid(), conversation_id=conv_id,
                              user_id=target.id, role="member"))
    await db.commit()
    return ok({"user_id": target.id, "display_name": target.display_name}, "添加成功")


@router.post("/conversations/{conv_id}/members/remove")
async def remove_member(conv_id: str, data: dict, user: User = Depends(get_current_user),
                        db: AsyncSession = Depends(get_db)):
    member = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    member = member.scalar_one_or_none()
    if not member or member.role not in ("owner", "admin"):
        return {"code": 8001, "message": "仅群主或管理员可移除成员", "data": None}

    target_id = data.get("user_id", "")
    target_member = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == target_id,
        )
    )
    target_member = target_member.scalar_one_or_none()
    if not target_member:
        return {"code": 8006, "message": "该用户不在群聊中", "data": None}
    if target_member.role == "owner":
        return {"code": 8007, "message": "不能移除群主", "data": None}
    if target_member.role == "admin" and member.role != "owner":
        return {"code": 8008, "message": "管理员不能移除其他管理员", "data": None}

    await db.delete(target_member)
    await db.commit()
    return ok(None, "已移除成员")


@router.post("/conversations/{conv_id}/members/role")
async def change_member_role(conv_id: str, data: dict, user: User = Depends(get_current_user),
                              db: AsyncSession = Depends(get_db)):
    """群主设置或撤销管理员"""
    member = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    member = member.scalar_one_or_none()
    if not member or member.role != "owner":
        return {"code": 8001, "message": "仅群主可设置管理员", "data": None}

    target_id = data.get("user_id", "")
    new_role = data.get("role", "")
    if new_role not in ("admin", "member"):
        return {"code": 8009, "message": "无效的角色", "data": None}

    target_member = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == target_id,
        )
    )
    target_member = target_member.scalar_one_or_none()
    if not target_member:
        return {"code": 8006, "message": "该用户不在群聊中", "data": None}
    if target_member.role == "owner":
        return {"code": 8010, "message": "不能修改群主的角色", "data": None}

    target_member.role = new_role
    await db.commit()
    action = "已设为管理员" if new_role == "admin" else "已取消管理员"
    return ok(None, action)


# ─── 好友系统 ───────────────────────────────────────────────


class FriendReq(BaseModel):
    friend_username: str


@router.get("/users/profile/{user_id}")
async def get_user_profile(user_id: str, user: User = Depends(get_current_user),
                           db: AsyncSession = Depends(get_db)):
    target = await db.get(User, user_id)
    if not target:
        return {"code": 5001, "message": "用户不存在", "data": None}
    return ok({
        "id": target.id,
        "username": target.username,
        "display_name": target.display_name,
        "avatar_url": target.avatar_url or "",
    })


@router.get("/users/search")
async def search_users(q: str = Query(default="", min_length=1),
                       user: User = Depends(get_current_user),
                       db: AsyncSession = Depends(get_db)):
    result = await db.execute(
        select(User).where(
            User.id != user.id,
            (User.username.contains(q)) | (User.display_name.contains(q))
        ).limit(10)
    )
    users = result.scalars().all()

    # 批量查好友关系
    user_ids = [u.id for u in users]
    friendships = {}
    if user_ids:
        friend_rows = await db.execute(
            select(Friend).where(
                Friend.user_id == user.id,
                Friend.friend_id.in_(user_ids),
            )
        )
        for f in friend_rows.scalars().all():
            friendships[f.friend_id] = f.status

    return ok([{
        "id": u.id,
        "username": u.username,
        "display_name": u.display_name,
        "avatar_url": u.avatar_url,
        "friend_status": friendships.get(u.id, "none"),
    } for u in users])


@router.post("/friends/request")
async def send_friend_request(req: FriendReq, user: User = Depends(get_current_user),
                              db: AsyncSession = Depends(get_db)):
    # 查找目标用户
    target_result = await db.execute(
        select(User).where(User.username == req.friend_username.strip())
    )
    target = target_result.scalar_one_or_none()
    if not target:
        return {"code": 5001, "message": "用户不存在", "data": None}
    if target.id == user.id:
        return {"code": 5002, "message": "不能添加自己", "data": None}

    # 检查是否已发送请求
    existing = await db.execute(
        select(Friend).where(
            Friend.user_id == user.id,
            Friend.friend_id == target.id,
        )
    )
    row = existing.scalar_one_or_none()
    if row:
        if row.status == "accepted":
            return {"code": 5003, "message": "已经是好友", "data": None}
        if row.status == "pending":
            return {"code": 5004, "message": "已发送过好友请求", "data": None}
        # 之前被拒绝的允许重新发送
        row.status = "pending"
        await db.commit()
        await _notify_friend_request(target.id, user)
        return ok(None, "好友请求已发送")

    friend_req = Friend(
        id=gen_uuid(),
        user_id=user.id,
        friend_id=target.id,
        status="pending",
    )
    db.add(friend_req)
    await db.commit()
    await _notify_friend_request(target.id, user)
    return ok(None, "好友请求已发送")


async def _notify_friend_request(target_id: str, from_user):
    """推送好友请求通知给目标用户"""
    from app.ws_manager import manager as ws_mgr
    await ws_mgr.send_to_user(target_id, "friend.request", {
        "from_user_id": from_user.id,
        "from_display_name": from_user.display_name,
        "from_avatar_url": from_user.avatar_url or "",
        "from_username": from_user.username,
    })


@router.get("/friends/requests")
async def list_friend_requests(user: User = Depends(get_current_user),
                                db: AsyncSession = Depends(get_db)):
    # 查发给我的待处理请求
    result = await db.execute(
        select(Friend, User).join(User, Friend.user_id == User.id)
        .where(Friend.friend_id == user.id, Friend.status == "pending")
    )
    rows = result.all()
    return ok([{
        "request_id": f.id,
        "user_id": u.id,
        "display_name": u.display_name,
        "username": u.username,
        "avatar_url": u.avatar_url,
    } for f, u in rows])


@router.post("/friends/accept")
async def accept_friend_request(data: dict, user: User = Depends(get_current_user),
                                db: AsyncSession = Depends(get_db)):
    request_id = data.get("request_id")
    friend_row = await db.get(Friend, request_id)
    if not friend_row or friend_row.friend_id != user.id:
        return {"code": 5005, "message": "请求不存在", "data": None}

    friend_row.status = "accepted"
    requester_id = friend_row.user_id  # 发起好友请求的人
    # 创建反向好友关系
    reverse = await db.execute(
        select(Friend).where(
            Friend.user_id == friend_row.friend_id,
            Friend.friend_id == friend_row.user_id,
        )
    )
    if not reverse.scalar_one_or_none():
        db.add(Friend(id=gen_uuid(), user_id=friend_row.friend_id,
                      friend_id=friend_row.user_id, status="accepted"))

    await db.commit()

    # 推送通知给请求发起人，告知好友请求已被接受
    from app.ws_manager import manager as ws_mgr
    await ws_mgr.send_to_user(requester_id, "friend.accepted", {
        "from_user_id": user.id,
        "from_display_name": user.display_name,
        "from_avatar_url": user.avatar_url or "",
        "from_username": user.username,
    })

    return ok(None, "已添加为好友")


@router.post("/friends/reject")
async def reject_friend_request(data: dict, user: User = Depends(get_current_user),
                                db: AsyncSession = Depends(get_db)):
    request_id = data.get("request_id")
    friend_row = await db.get(Friend, request_id)
    if not friend_row or friend_row.friend_id != user.id:
        return {"code": 5005, "message": "请求不存在", "data": None}
    friend_row.status = "rejected"
    await db.commit()
    return ok(None, "已拒绝")


@router.post("/friends/{friend_id}/delete")
async def delete_friend(friend_id: str, user: User = Depends(get_current_user),
                        db: AsyncSession = Depends(get_db)):
    # 删除我和对方之间的所有好友关系
    rows = await db.execute(
        select(Friend).where(
            ((Friend.user_id == user.id) & (Friend.friend_id == friend_id)) |
            ((Friend.user_id == friend_id) & (Friend.friend_id == user.id))
        )
    )
    deleted = 0
    for row in rows.scalars().all():
        await db.delete(row)
        deleted += 1
    if deleted == 0:
        return {"code": 5010, "message": "Friend relationship does not exist", "data": None}
    await db.commit()

    # 通知对方好友关系已解除
    from app.ws_manager import manager as ws_mgr
    await ws_mgr.send_to_user(friend_id, "friend.deleted", {
        "friend_id": user.id,
        "display_name": user.display_name,
    })

    return ok({"deleted": deleted}, "已删除好友")


@router.get("/friends")
async def list_friends(user: User = Depends(get_current_user),
                       db: AsyncSession = Depends(get_db)):
    result = await db.execute(
        select(Friend, User).join(User, Friend.friend_id == User.id)
        .where(Friend.user_id == user.id, Friend.status == "accepted")
    )
    rows = result.all()
    from app.ws_manager import manager as ws_mgr
    return ok([{
        "user_id": u.id,
        "display_name": u.display_name,
        "username": u.username,
        "avatar_url": u.avatar_url,
        "online": ws_mgr.is_online(u.id),
    } for f, u in rows])


@router.post("/conversations/single")
async def create_single_conversation(data: dict, user: User = Depends(get_current_user),
                                     db: AsyncSession = Depends(get_db)):
    """创建或查找与好友的1对1会话"""
    friend_id = data.get("friend_id")
    if not friend_id:
        return {"code": 5006, "message": "缺少好友ID", "data": None}

    # 确认是好友
    friend_check = await db.execute(
        select(Friend).where(
            Friend.user_id == user.id,
            Friend.friend_id == friend_id,
            Friend.status == "accepted",
        )
    )
    if not friend_check.scalar_one_or_none():
        return {"code": 5007, "message": "对方不是你的好友", "data": None}

    # 查找已有 private 会话
    existing = await db.execute(
        select(Conversation).where(
            Conversation.type == "single",
            Conversation.id.in_(
                select(ConversationMember.conversation_id).where(
                    ConversationMember.user_id.in_([user.id, friend_id])
                ).group_by(ConversationMember.conversation_id).having(
                    func.count(ConversationMember.id) == 2
                )
            )
        )
    )
    conv = existing.scalar_one_or_none()

    if conv:
        # 确保自己在这个会话中
        mem_check = await db.execute(
            select(ConversationMember).where(
                ConversationMember.conversation_id == conv.id,
                ConversationMember.user_id == user.id,
            )
        )
        if not mem_check.scalar_one_or_none():
            db.add(ConversationMember(id=gen_uuid(), conversation_id=conv.id,
                                      user_id=user.id, role="member"))
            await db.commit()
    else:
        friend_user = await db.get(User, friend_id)
        conv = Conversation(
            id=gen_uuid(),
            name=friend_user.display_name,
            type="single",
        )
        db.add_all([
            conv,
            ConversationMember(id=gen_uuid(), conversation_id=conv.id,
                               user_id=user.id, role="member"),
            ConversationMember(id=gen_uuid(), conversation_id=conv.id,
                               user_id=friend_id, role="member"),
        ])
        await db.commit()

    return ok({
        "conversation_id": conv.id,
        "name": conv.name,
    })


# ─── 头像上传 ───────────────────────────────────────────────


@router.post("/users/me/avatar")
async def upload_user_avatar(file: UploadFile = FileParam(...),
                             user: User = Depends(get_current_user),
                             db: AsyncSession = Depends(get_db)):
    ext = os.path.splitext(file.filename.lower())[1] if file.filename else ""
    if ext not in {".jpg", ".jpeg", ".png", ".gif", ".webp"}:
        return {"code": 9001, "message": "仅支持 JPG、PNG、GIF、WEBP", "data": None}
    content = await file.read()
    if len(content) > 5 * 1024 * 1024:
        return {"code": 9002, "message": "头像不能超过 5MB", "data": None}
    filename = f"avatar_{user.id}_{int(time.time())}{ext}"
    filepath = os.path.join(UPLOAD_DIR, filename)
    with open(filepath, "wb") as f:
        f.write(content)
    user.avatar_url = f"/uploads/{filename}"
    await db.commit()
    return ok({"avatar_url": user.avatar_url}, "头像更新成功")


@router.post("/conversations/{conv_id}/avatar")
async def upload_room_avatar(conv_id: str, file: UploadFile = FileParam(...),
                              user: User = Depends(get_current_user),
                              db: AsyncSession = Depends(get_db)):
    ext = os.path.splitext(file.filename.lower())[1] if file.filename else ""
    if ext not in {".jpg", ".jpeg", ".png", ".gif", ".webp"}:
        return {"code": 9001, "message": "仅支持 JPG、PNG、GIF、WEBP", "data": None}
    member = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    member = member.scalar_one_or_none()
    if not member or member.role != "owner":
        return {"code": 9003, "message": "仅群主可设置群头像", "data": None}
    conv = await db.get(Conversation, conv_id)
    if not conv:
        return {"code": 9004, "message": "房间不存在", "data": None}
    content = await file.read()
    if len(content) > 5 * 1024 * 1024:
        return {"code": 9002, "message": "头像不能超过 5MB", "data": None}
    filename = f"room_{conv_id}_{int(time.time())}{ext}"
    filepath = os.path.join(UPLOAD_DIR, filename)
    with open(filepath, "wb") as f:
        f.write(content)
    conv.avatar_url = f"/uploads/{filename}"
    await db.commit()
    return ok({"avatar_url": conv.avatar_url}, "群头像更新成功")


@router.post("/conversations/{conv_id}/read")
async def mark_read(conv_id: str, user: User = Depends(get_current_user),
                    db: AsyncSession = Depends(get_db)):
    """标记会话中的消息为已读"""
    # 查所有未ACK的消息
    acked_sub = select(MessageAck.message_id).where(MessageAck.receiver_id == user.id)
    member_check = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    if not member_check.scalar_one_or_none():
        return {"code": 3002, "message": "鏃犳潈璁块棶姝や細璇?", "data": None}

    unread = await db.execute(
        select(Message).where(
            Message.conversation_id == conv_id,
            Message.sender_id != user.id,
            Message.id.not_in(acked_sub),
        )
    )
    now_ms = int(time.time() * 1000)
    count = 0
    for msg in unread.scalars().all():
        try:
            db.add(MessageAck(id=gen_uuid(), message_id=msg.id, receiver_id=user.id,
                              ack_time=now_ms, status="read"))
            count += 1
        except Exception:
            pass
    await db.commit()
    return ok({"marked": count}, "已标记已读")


# ─── 群公告 ───────────────────────────────────────────────

@router.get("/conversations/{conv_id}/announcement")
async def get_announcement(conv_id: str, user: User = Depends(get_current_user),
                           db: AsyncSession = Depends(get_db)):
    conv = await db.get(Conversation, conv_id)
    if not conv: return {"code": 0, "data": {"announcement": "", "can_edit": False}}
    member_check = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    if not member_check.scalar_one_or_none():
        return {"code": 3002, "message": "鏃犳潈璁块棶姝や細璇?", "data": None}
    ann = conv.announcement or ""
    can_edit = conv.owner_id == user.id
    return ok({"announcement": ann, "can_edit": can_edit})

@router.post("/conversations/{conv_id}/announcement")
async def set_announcement(conv_id: str, data: dict, user: User = Depends(get_current_user),
                           db: AsyncSession = Depends(get_db)):
    conv = await db.get(Conversation, conv_id)
    if not conv or conv.owner_id != user.id:
        return {"code": 9005, "message": "仅群主可编辑公告", "data": None}
    ann = (data.get("announcement", "") or "").strip()[:500]
    conv.announcement = ann
    await db.commit()
    return ok({"announcement": ann}, "公告已更新")


# ─── 退群 / 解散 ─────────────────────────────────────────


@router.post("/conversations/{conv_id}/leave")
async def leave_conversation(conv_id: str, user: User = Depends(get_current_user),
                             db: AsyncSession = Depends(get_db)):
    conv = await db.get(Conversation, conv_id)
    if not conv:
        return {"code": 6001, "message": "会话不存在", "data": None}

    member = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    member = member.scalar_one_or_none()
    if not member:
        return {"code": 6002, "message": "你不在这个群聊中", "data": None}

    if conv.type == "single":
        return {"code": 6003, "message": "私聊不支持退出，只能删除会话", "data": None}

    # 如果是房主，不允许直接退出（需先转让或解散）
    if member.role == "owner":
        return {"code": 6004, "message": "群主不能直接退群，请先解散群聊", "data": None}

    await db.delete(member)
    await db.commit()
    return ok(None, "已退出群聊")


@router.post("/conversations/{conv_id}/dissolve")
async def dissolve_conversation(conv_id: str, user: User = Depends(get_current_user),
                                db: AsyncSession = Depends(get_db)):
    conv = await db.get(Conversation, conv_id)
    if not conv:
        return {"code": 6001, "message": "会话不存在", "data": None}

    member = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    member = member.scalar_one_or_none()
    if not member:
        return {"code": 6002, "message": "你不在这个群聊中", "data": None}

    if conv.type == "single":
        # 私聊：直接删除自己，对方不受影响
        await db.delete(member)
        await db.commit()
        return ok(None, "已删除会话")

    # 群聊：只有房主能解散
    if member.role != "owner":
        return {"code": 6005, "message": "只有群主才能解散群聊", "data": None}

    conv.status = "dissolved"
    await db.commit()
    return ok(None, "群聊已解散")


# ─── 置顶 ────────────────────────────────────────────────

@router.post("/conversations/{conv_id}/pin")
async def pin_conversation(conv_id: str, user: User = Depends(get_current_user),
                           db: AsyncSession = Depends(get_db)):
    mem = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    member = mem.scalar_one_or_none()
    if not member:
        return {"code": 3002, "message": "无权操作", "data": None}
    member.pinned_at = utcnow()
    await db.commit()
    return ok(None, "已置顶")


@router.post("/conversations/{conv_id}/unpin")
async def unpin_conversation(conv_id: str, user: User = Depends(get_current_user),
                             db: AsyncSession = Depends(get_db)):
    mem = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id == user.id,
        )
    )
    member = mem.scalar_one_or_none()
    if not member:
        return {"code": 3002, "message": "无权操作", "data": None}
    member.pinned_at = None
    await db.commit()
    return ok(None, "已取消置顶")


# ─── 消息搜索 ───────────────────────────────────────────────

@router.get("/search")
async def search_messages(
    q: str = Query(default="", min_length=1, description="搜索关键词"),
    conv_id: str = Query(default=None, description="限定会话ID，不传则搜索所有会话"),
    before: str = Query(default=None, description="游标: 取此消息之前的消息"),
    limit: int = Query(default=MESSAGE_PAGE_SIZE, ge=1, le=50),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    keyword = q.strip()
    if not keyword:
        return ok({"messages": [], "has_more": False, "next_cursor": None, "total": 0})

    # 构建可搜索的会话范围
    member_conv_sub = select(ConversationMember.conversation_id).where(
        ConversationMember.user_id == user.id
    )

    # 基础查询：搜 content + 过滤已撤回 + 限定用户可见会话
    conditions = [
        Message.content.contains(keyword),
        Message.message_type != "recalled",
        Message.conversation_id.in_(member_conv_sub),
    ]
    if conv_id:
        # 校验该用户是否在此会话中
        mem_check = await db.execute(
            select(ConversationMember).where(
                ConversationMember.conversation_id == conv_id,
                ConversationMember.user_id == user.id,
            )
        )
        if not mem_check.scalar_one_or_none():
            return {"code": 3002, "message": "无权访问此会话", "data": None}
        conditions.append(Message.conversation_id == conv_id)

    # 统计总数
    count_q = select(func.count(Message.id)).where(and_(*conditions))
    total = (await db.execute(count_q)).scalar() or 0

    # 分页查询
    msg_q = (
        select(Message)
        .where(and_(*conditions))
        .order_by(Message.created_at.desc())
        .limit(limit + 1)  # 多取1条判断 has_more
    )
    if before:
        try:
            cursor_time = datetime.fromisoformat(before)
            msg_q = msg_q.where(Message.created_at < cursor_time)
        except (ValueError, TypeError):
            pass

    result = await db.execute(msg_q.options(selectinload(Message.sender)))
    messages = result.scalars().all()

    has_more = len(messages) > limit
    if has_more:
        messages = messages[:limit]

    # 批量查会话名
    conv_ids = list({m.conversation_id for m in messages})
    conv_map = {}
    if conv_ids:
        conv_rows = await db.execute(
            select(Conversation.id, Conversation.name, Conversation.type).where(
                Conversation.id.in_(conv_ids)
            )
        )
        for row in conv_rows:
            conv_map[row[0]] = (row[1], row[2])

    # 对于 single 类型的会话，查对方名字
    single_conv_ids = [cid for cid, (name, ctype) in conv_map.items() if ctype == "single"]
    single_name_map = {}
    if single_conv_ids:
        single_rows = await db.execute(
            select(ConversationMember.conversation_id, User.display_name)
            .join(User, ConversationMember.user_id == User.id)
            .where(
                ConversationMember.conversation_id.in_(single_conv_ids),
                ConversationMember.user_id != user.id,
            )
        )
        for row in single_rows:
            single_name_map[row[0]] = row[1]

    items = []
    for m in messages:
        s = m.sender
        cname, ctype = conv_map.get(m.conversation_id, ("未知会话", "room"))
        if ctype == "single":
            cname = single_name_map.get(m.conversation_id, cname)

        # 文件内容解析
        preview = m.content
        if m.message_type == "file":
            try:
                import json
                finfo = json.loads(m.content)
                preview = f"[文件] {finfo.get('name', '')}"
            except Exception:
                preview = "[文件]"
        elif m.message_type == "image":
            preview = "[图片]"
        elif m.message_type == "sticker":
            preview = "[表情包]"

        items.append({
            "id": m.id,
            "conversation_id": m.conversation_id,
            "conversation_name": cname,
            "sender_id": m.sender_id,
            "sender_name": s.display_name if s else "未知",
            "sender_avatar": s.avatar_url if s else "",
            "content": m.content,
            "preview": preview[:100],
            "message_type": m.message_type,
            "created_at": m.created_at.isoformat() + "Z" if m.created_at else "",
        })

    next_cursor = messages[-1].created_at.isoformat() + "Z" if has_more and messages else None
    return ok({
        "messages": items,
        "has_more": has_more,
        "next_cursor": next_cursor,
        "total": total,
    })


# ─── 表情包 ───────────────────────────────────────────────

STICKER_MAX_SIZE = 5 * 1024 * 1024  # 5MB
ALLOWED_STICKER_TYPES = {".jpg", ".jpeg", ".png", ".gif", ".webp"}


@router.get("/stickers")
async def get_stickers(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """获取我的表情包列表"""
    result = await db.execute(
        select(Sticker).where(Sticker.uploader_id == user.id).order_by(Sticker.created_at.desc())
    )
    stickers = result.scalars().all()
    return ok([{
        "id": s.id,
        "name": s.name or "",
        "url": s.url,
        "created_at": s.created_at.isoformat() + "Z" if s.created_at else "",
    } for s in stickers])


@router.post("/stickers/upload")
async def upload_sticker(
    file: UploadFile = FileParam(...),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """上传自定义表情"""
    if not file.filename:
        return {"code": 4001, "message": "请选择文件", "data": None}
    ext = os.path.splitext(file.filename.lower())[1]
    if ext not in ALLOWED_STICKER_TYPES:
        return {"code": 4001, "message": "仅支持 JPG、PNG、GIF、WEBP 格式", "data": None}
    content = await file.read()
    if len(content) > STICKER_MAX_SIZE:
        return {"code": 4002, "message": "表情大小不能超过 5MB", "data": None}

    filename = f"sticker_{gen_uuid()}{ext}"
    filepath = os.path.join(UPLOAD_DIR, filename)
    with open(filepath, "wb") as f:
        f.write(content)

    sticker = Sticker(
        id=gen_uuid(),
        name=file.filename.rsplit(".", 1)[0][:64],
        url=f"/uploads/{filename}",
        uploader_id=user.id,
    )
    db.add(sticker)
    await db.commit()

    return ok({
        "id": sticker.id,
        "name": sticker.name,
        "url": sticker.url,
    }, "表情上传成功")


class AddStickerFromMsgReq(BaseModel):
    message_id: str


@router.post("/stickers/add-from-message")
async def add_sticker_from_message(
    req: AddStickerFromMsgReq,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """从聊天消息中的图片添加为表情"""
    msg = await db.get(Message, req.message_id)
    if not msg:
        return {"code": 7001, "message": "消息不存在", "data": None}
    if msg.message_type not in ("image", "sticker"):
        return {"code": 4001, "message": "该消息不是图片或表情", "data": None}

    # 验证用户在此会话中
    mem_check = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == msg.conversation_id,
            ConversationMember.user_id == user.id,
        )
    )
    if not mem_check.scalar_one_or_none():
        return {"code": 3002, "message": "无权访问此消息", "data": None}

    image_url = msg.content.strip()

    # 仅支持本地 uploads 目录下的图片
    if not image_url.startswith("/uploads/"):
        return {"code": 4003, "message": "仅支持从本地上传的图片添加表情", "data": None}
    filepath = os.path.join(UPLOAD_DIR, os.path.basename(image_url))
    if not os.path.exists(filepath):
        return {"code": 4002, "message": "图片文件已不存在", "data": None}

    sticker = Sticker(
        id=gen_uuid(),
        name="",
        url=image_url,
        uploader_id=user.id,
    )
    db.add(sticker)
    await db.commit()

    return ok({
        "id": sticker.id,
        "name": sticker.name,
        "url": sticker.url,
    }, "表情添加成功")


@router.delete("/stickers/{sticker_id}")
async def delete_sticker(
    sticker_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """删除表情（仅上传者可删除）"""
    sticker = await db.get(Sticker, sticker_id)
    if not sticker:
        return {"code": 7001, "message": "表情不存在", "data": None}
    if sticker.uploader_id != user.id:
        return {"code": 7002, "message": "只能删除自己上传的表情", "data": None}
    await db.delete(sticker)
    await db.commit()
    return ok(None, "已删除")
