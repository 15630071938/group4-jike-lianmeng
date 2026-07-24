import asyncio
import base64
import sys
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.database import get_db
from app.models import Base, MessageAck
from app.routers.auth_router import router as auth_router
from app.routers import chat_router as chat_module
from app.routers import ws_router as ws_module


@pytest.fixture()
def client(tmp_path, monkeypatch):
    db_path = tmp_path / "test.db"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir()
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_path}", echo=False)
    session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    monkeypatch.setattr(chat_module, "UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr(ws_module, "UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr(ws_module, "async_session", session_factory)

    async def init_models():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)

    asyncio.run(init_models())

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app = FastAPI()
    app.include_router(auth_router, prefix="/api/auth")
    app.include_router(chat_module.router, prefix="/api")
    app.include_router(ws_module.router)
    app.dependency_overrides[get_db] = override_get_db

    with TestClient(app) as test_client:
        test_client.upload_dir = upload_dir
        test_client.session_factory = session_factory
        yield test_client

    asyncio.run(engine.dispose())


def register_and_login(client, username):
    password = "secret123"
    register_resp = client.post(
        "/api/auth/register",
        json={"username": username, "password": password, "display_name": username},
    )
    assert register_resp.status_code == 200
    assert register_resp.json()["code"] == 0

    login_resp = client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
    )
    assert login_resp.status_code == 200
    body = login_resp.json()
    assert body["code"] == 0
    return {"Authorization": f"Bearer {body['data']['token']}"}


def create_room(client, headers, room_name="Security Room"):
    resp = client.post(
        "/api/conversations/room",
        headers=headers,
        json={"room_name": room_name, "join_mode": "code", "max_members": 10},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["code"] == 0
    return body["data"]["room_id"]


def receive_event(ws, expected_event, attempts=5):
    for _ in range(attempts):
        event = ws.receive_json()
        if event["event"] == expected_event:
            return event
    return None


def test_image_upload_requires_authentication(client):
    resp = client.post(
        "/api/upload/image",
        files={"file": ("avatar.png", b"not-real-png", "image/png")},
    )

    assert resp.status_code in (401, 403)


def test_non_member_cannot_mark_conversation_read(client):
    owner_headers = register_and_login(client, "owner_read")
    outsider_headers = register_and_login(client, "outsider_read")
    room_id = create_room(client, owner_headers)

    send_resp = client.post(
        "/api/messages",
        headers=owner_headers,
        json={"conversation_id": room_id, "content": "private message", "message_type": "text"},
    )
    assert send_resp.status_code == 200
    assert send_resp.json()["code"] == 0

    read_resp = client.post(f"/api/conversations/{room_id}/read", headers=outsider_headers)

    assert read_resp.status_code == 200
    assert read_resp.json()["code"] == 3002


def test_non_member_cannot_read_announcement(client):
    owner_headers = register_and_login(client, "owner_announce")
    outsider_headers = register_and_login(client, "outsider_announce")
    room_id = create_room(client, owner_headers)

    set_resp = client.post(
        f"/api/conversations/{room_id}/announcement",
        headers=owner_headers,
        json={"announcement": "internal release note"},
    )
    assert set_resp.status_code == 200
    assert set_resp.json()["code"] == 0

    get_resp = client.get(f"/api/conversations/{room_id}/announcement", headers=outsider_headers)

    assert get_resp.status_code == 200
    assert get_resp.json()["code"] == 3002


def test_ws_file_upload_checks_membership_before_writing_file(client):
    owner_headers = register_and_login(client, "owner_ws_file")
    outsider_headers = register_and_login(client, "outsider_ws_file")
    room_id = create_room(client, owner_headers)
    token = outsider_headers["Authorization"].split(" ", 1)[1]

    before_files = set(client.upload_dir.iterdir())
    payload = {
        "event": "file.upload",
        "conversation_id": room_id,
        "filename": "leak.txt",
        "message_type": "file",
        "data": base64.b64encode(b"not allowed").decode("ascii"),
    }

    with client.websocket_connect(f"/ws?token={token}") as ws:
        ws.send_json(payload)
        response = receive_event(ws, "error")

    after_files = set(client.upload_dir.iterdir())
    assert response is not None
    assert response["event"] == "error"
    assert after_files == before_files


def test_login_lock_returns_locked_instead_of_server_error(client):
    password = "secret123"
    username = "lock_user"
    register_resp = client.post(
        "/api/auth/register",
        json={"username": username, "password": password, "display_name": username},
    )
    assert register_resp.status_code == 200

    for _ in range(5):
        resp = client.post(
            "/api/auth/login",
            json={"username": username, "password": "wrong-password"},
        )
        assert resp.status_code == 401

    locked_resp = client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
    )

    assert locked_resp.status_code == 423


def test_ws_non_member_ack_does_not_create_receipt(client):
    owner_headers = register_and_login(client, "owner_ws_ack")
    outsider_headers = register_and_login(client, "outsider_ws_ack")
    room_id = create_room(client, owner_headers)
    token = outsider_headers["Authorization"].split(" ", 1)[1]

    send_resp = client.post(
        "/api/messages",
        headers=owner_headers,
        json={"conversation_id": room_id, "content": "private ack target", "message_type": "text"},
    )
    assert send_resp.status_code == 200
    message_id = send_resp.json()["data"]["message_id"]

    with client.websocket_connect(f"/ws?token={token}") as ws:
        ws.send_json({"event": "message.ack", "message_id": message_id})

    async def count_acks():
        async with client.session_factory() as session:
            result = await session.execute(select(MessageAck))
            return len(result.scalars().all())

    assert asyncio.run(count_acks()) == 0


def test_ws_non_member_typing_is_rejected(client):
    owner_headers = register_and_login(client, "owner_ws_typing")
    outsider_headers = register_and_login(client, "outsider_ws_typing")
    room_id = create_room(client, owner_headers)
    token = outsider_headers["Authorization"].split(" ", 1)[1]

    with client.websocket_connect(f"/ws?token={token}") as ws:
        ws.send_json({"event": "typing.start", "conversation_id": room_id})
        response = receive_event(ws, "error")

    assert response is not None
    assert response["event"] == "error"


def test_ws_invalid_file_base64_returns_error(client):
    owner_headers = register_and_login(client, "owner_ws_bad_base64")
    room_id = create_room(client, owner_headers)
    token = owner_headers["Authorization"].split(" ", 1)[1]

    with client.websocket_connect(f"/ws?token={token}") as ws:
        ws.send_json(
            {
                "event": "file.upload",
                "conversation_id": room_id,
                "filename": "broken.png",
                "message_type": "image",
                "data": "*** not base64 ***",
            }
        )
        response = receive_event(ws, "error")

    assert response is not None
    assert response["event"] == "error"


def test_rest_cannot_send_message_after_room_dissolved(client):
    owner_headers = register_and_login(client, "owner_dissolve_rest")
    room_id = create_room(client, owner_headers)

    dissolve_resp = client.post(f"/api/conversations/{room_id}/dissolve", headers=owner_headers)
    assert dissolve_resp.status_code == 200
    assert dissolve_resp.json()["code"] == 0

    send_resp = client.post(
        "/api/messages",
        headers=owner_headers,
        json={"conversation_id": room_id, "content": "after dissolve", "message_type": "text"},
    )

    assert send_resp.status_code == 200
    assert send_resp.json()["code"] != 0


def test_ws_cannot_send_message_after_room_dissolved(client):
    owner_headers = register_and_login(client, "owner_dissolve_ws")
    room_id = create_room(client, owner_headers)
    token = owner_headers["Authorization"].split(" ", 1)[1]

    dissolve_resp = client.post(f"/api/conversations/{room_id}/dissolve", headers=owner_headers)
    assert dissolve_resp.status_code == 200
    assert dissolve_resp.json()["code"] == 0

    with client.websocket_connect(f"/ws?token={token}") as ws:
        ws.send_json(
            {
                "event": "message.send",
                "conversation_id": room_id,
                "content": "after dissolve",
                "message_type": "text",
            }
        )
        response = receive_event(ws, "error")

    assert response is not None
    assert response["event"] == "error"


def test_delete_non_friend_does_not_report_success(client):
    user_headers = register_and_login(client, "delete_non_friend_user")
    other_headers = register_and_login(client, "delete_non_friend_other")
    other_user = client.get("/api/auth/me", headers=other_headers).json()["data"]

    delete_resp = client.post(
        f"/api/friends/{other_user['id']}/delete",
        headers=user_headers,
    )

    assert delete_resp.status_code == 200
    assert delete_resp.json()["code"] != 0
