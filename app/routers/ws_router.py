import base64
import binascii
import json
import os
import time

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import get_current_user_ws
from app.config import MAX_CONTENT_LENGTH
from app.database import async_session
from app.models import Conversation, ConversationMember, Message, MessageAck, gen_uuid
from app.ws_manager import manager

UPLOAD_DIR = "uploads"
ALLOWED_IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".gif", ".webp"}
MAX_WS_UPLOAD_SIZE = 10 * 1024 * 1024

router = APIRouter()


async def _is_member(db: AsyncSession, conversation_id: str, user_id: str) -> bool:
    result = await db.execute(
        select(ConversationMember).where(
            ConversationMember.conversation_id == conversation_id,
            ConversationMember.user_id == user_id,
        )
    )
    return result.scalar_one_or_none() is not None


async def _is_active_conversation(db: AsyncSession, conversation_id: str) -> bool:
    conv = await db.get(Conversation, conversation_id)
    return conv is not None and conv.status == "active"


async def _conversation_member_ids(db: AsyncSession, conversation_id: str):
    result = await db.execute(
        select(ConversationMember.user_id).where(
            ConversationMember.conversation_id == conversation_id,
        )
    )
    return [row[0] for row in result.all()]


async def _send_error(ws: WebSocket, message: str):
    await ws.send_json({"event": "error", "data": {"message": message}})


async def _handle_file_upload(ws: WebSocket, db: AsyncSession, user, data: dict):
    filename = os.path.basename(data.get("filename") or "file")
    msg_type = data.get("message_type", "file")
    conv_id = data.get("conversation_id")

    if not conv_id:
        await _send_error(ws, "Missing conversation_id")
        return

    if not await _is_member(db, conv_id, user.id):
        await _send_error(ws, "No permission to send to this conversation")
        return

    if not await _is_active_conversation(db, conv_id):
        await _send_error(ws, "Conversation is closed")
        return

    try:
        file_data = base64.b64decode(data.get("data", ""), validate=True)
    except (binascii.Error, ValueError):
        await _send_error(ws, "Invalid upload data")
        return

    if not file_data:
        await _send_error(ws, "Empty upload data")
        return

    if len(file_data) > MAX_WS_UPLOAD_SIZE:
        await _send_error(ws, "Uploaded file is too large")
        return

    ext = os.path.splitext(filename.lower())[1] if "." in filename else ""
    if msg_type == "image" and ext not in ALLOWED_IMAGE_EXTENSIONS:
        await _send_error(ws, "Unsupported image format")
        return

    file_id = gen_uuid()
    save_name = f"{file_id}{ext}"
    save_path = os.path.join(UPLOAD_DIR, save_name)
    with open(save_path, "wb") as f:
        f.write(file_data)

    url = f"/uploads/{save_name}"
    now_ms = int(time.time() * 1000)
    content = (
        url
        if msg_type == "image"
        else json.dumps({"name": filename, "url": url, "size": str(len(file_data))})
    )
    msg = Message(
        id=gen_uuid(),
        conversation_id=conv_id,
        sender_id=user.id,
        content=content,
        message_type=msg_type,
        client_send_time=int(time.time() * 1000),
        server_receive_time=now_ms,
    )
    db.add(msg)
    await db.commit()

    payload = {
        "message_id": msg.id,
        "conversation_id": conv_id,
        "sender_id": user.id,
        "sender_name": user.display_name,
        "sender_avatar": user.avatar_url or "",
        "content": content,
        "message_type": msg_type,
        "client_send_time": msg.client_send_time,
        "server_receive_time": now_ms,
        "created_at": msg.created_at.isoformat() + "Z",
    }
    for uid in await _conversation_member_ids(db, conv_id):
        await manager.send_to_user(uid, "message.new", payload)


async def _handle_message_ack(db: AsyncSession, user, data: dict):
    msg_id = data.get("message_id")
    if not msg_id:
        return

    msg = await db.get(Message, msg_id)
    if not msg or not await _is_member(db, msg.conversation_id, user.id):
        return

    ack = MessageAck(
        id=gen_uuid(),
        message_id=msg_id,
        receiver_id=user.id,
        ack_time=int(time.time() * 1000),
        status="received",
    )
    db.add(ack)
    try:
        await db.commit()
    except Exception:
        await db.rollback()


async def _handle_typing(ws: WebSocket, db: AsyncSession, user, data: dict, event: str):
    conv_id = data.get("conversation_id")
    if not conv_id:
        return

    if not await _is_member(db, conv_id, user.id):
        await _send_error(ws, "No permission to use this conversation")
        return

    result = await db.execute(
        select(ConversationMember.user_id).where(
            ConversationMember.conversation_id == conv_id,
            ConversationMember.user_id != user.id,
        )
    )
    for row in result.all():
        payload = {"conversation_id": conv_id, "user_id": user.id}
        if event == "typing.start":
            payload["user_name"] = user.display_name
        await manager.send_to_user(row[0], event, payload)


async def _handle_message_send(ws: WebSocket, db: AsyncSession, user, data: dict):
    conv_id = data.get("conversation_id")
    content = data.get("content", "").strip()
    msg_type = data.get("message_type", "text")
    client_send_time = data.get("client_send_time", int(time.time() * 1000))

    if not conv_id or not content:
        await _send_error(ws, "Missing required message fields")
        return

    if msg_type == "text" and len(content) > MAX_CONTENT_LENGTH:
        await _send_error(ws, "Message is too long")
        return

    if not await _is_member(db, conv_id, user.id):
        await _send_error(ws, "No permission to send to this conversation")
        return

    if not await _is_active_conversation(db, conv_id):
        await _send_error(ws, "Conversation is closed")
        return

    now_ms = int(time.time() * 1000)
    reply_to = data.get("reply_to")
    msg = Message(
        id=gen_uuid(),
        conversation_id=conv_id,
        sender_id=user.id,
        content=content,
        message_type=msg_type,
        client_send_time=client_send_time,
        server_receive_time=now_ms,
        reply_to=json.dumps(reply_to) if reply_to else None,
    )
    db.add(msg)
    await db.commit()

    mention_all = msg_type == "text" and (
        "@all" in content.lower() or "@所有人" in content
    )
    payload = {
        "message_id": msg.id,
        "conversation_id": conv_id,
        "sender_id": user.id,
        "sender_name": user.display_name,
        "sender_avatar": user.avatar_url or "",
        "content": content,
        "message_type": msg_type,
        "client_send_time": client_send_time,
        "server_receive_time": now_ms,
        "created_at": msg.created_at.isoformat() + "Z",
        "reply_to": reply_to,
        "mention_all": mention_all,
    }
    for uid in await _conversation_member_ids(db, conv_id):
        await manager.send_to_user(uid, "message.new", payload)


@router.websocket("/ws")
async def websocket_endpoint(ws: WebSocket, token: str = ""):
    if not token:
        await ws.close(code=4001, reason="Missing token")
        return

    async with async_session() as db:
        try:
            user = await get_current_user_ws(token, db)
        except Exception as exc:
            await ws.close(code=4001, reason=str(exc))
            return

        await manager.connect(user.id, user.display_name, ws)

        try:
            while True:
                raw = await ws.receive_text()
                try:
                    data = json.loads(raw)
                except json.JSONDecodeError:
                    await _send_error(ws, "Invalid JSON")
                    continue

                event = data.get("event", "")

                if event == "heartbeat":
                    await manager.heartbeat(user.id)
                elif event == "file.upload":
                    await _handle_file_upload(ws, db, user, data)
                elif event == "status.change":
                    await manager.broadcast_status(
                        user.id, data.get("status", "online"), user.display_name
                    )
                elif event == "mood.change":
                    mood = data.get("mood", "")
                    for uid, active_ws in list(manager.active.items()):
                        try:
                            await active_ws.send_json(
                                {
                                    "event": "mood.change",
                                    "data": {"user_id": user.id, "mood": mood},
                                }
                            )
                        except Exception:
                            await manager.disconnect(uid)
                elif event == "message.ack":
                    await _handle_message_ack(db, user, data)
                elif event == "typing.start":
                    await _handle_typing(ws, db, user, data, "typing.start")
                elif event == "typing.stop":
                    await _handle_typing(ws, db, user, data, "typing.stop")
                elif event == "message.send":
                    await _handle_message_send(ws, db, user, data)

        except WebSocketDisconnect:
            await manager.disconnect(user.id)
        except Exception:
            await manager.disconnect(user.id)
