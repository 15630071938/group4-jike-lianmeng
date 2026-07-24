import asyncio
import time
from typing import Optional

from fastapi import WebSocket

from app.models import User


class ConnectionManager:
    def __init__(self):
        self.active: dict[str, WebSocket] = {}
        self.heartbeats: dict[str, float] = {}
        self.user_names: dict[str, str] = {}

    async def connect(self, user_id: str, user_name: str, ws: WebSocket):
        await ws.accept()
        self.active[user_id] = ws
        self.heartbeats[user_id] = time.time()
        self.user_names[user_id] = user_name
        asyncio.create_task(self.broadcast_status(user_id, "online", user_name))

    async def disconnect(self, user_id: str):
        name = self.user_names.pop(user_id, "")
        self.active.pop(user_id, None)
        self.heartbeats.pop(user_id, None)
        asyncio.create_task(self.broadcast_status(user_id, "offline", name))

    async def heartbeat(self, user_id: str):
        self.heartbeats[user_id] = time.time()

    def is_online(self, user_id: str) -> bool:
        if user_id not in self.active:
            return False
        return (time.time() - self.heartbeats.get(user_id, 0)) < 65

    async def send_to_user(self, user_id: str, event: str, data: dict):
        ws = self.active.get(user_id)
        if ws:
            try:
                await ws.send_json({"event": event, "data": data})
            except Exception:
                await self.disconnect(user_id)

    async def broadcast_to_conv_users(self, user_ids: list[str], event: str, data: dict,
                                      exclude_user_id: Optional[str] = None):
        for uid in user_ids:
            if uid == exclude_user_id:
                continue
            ws = self.active.get(uid)
            if ws:
                try:
                    await ws.send_json({"event": event, "data": data})
                except Exception:
                    await self.disconnect(uid)

    async def broadcast_status(self, user_id: str, status: str, user_name: str = ""):
        event_name = "status.change" if status in ("busy", "away") else "user.status"
        data = {"user_id": user_id, "status": status, "display_name": user_name}
        for uid, ws in list(self.active.items()):
            async def _send(w=ws):
                try: await w.send_json({"event": event_name, "data": data})
                except Exception: pass
            asyncio.create_task(_send())


manager = ConnectionManager()
