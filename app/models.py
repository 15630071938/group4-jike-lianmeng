import uuid
from datetime import datetime, timezone

from sqlalchemy import (Column, String, Integer, DateTime, ForeignKey, Text,
                        Boolean, UniqueConstraint, Index)
from sqlalchemy.orm import DeclarativeBase, relationship


class Base(DeclarativeBase):
    pass


def utcnow():
    return datetime.now(timezone.utc).replace(tzinfo=None)


def gen_uuid():
    return uuid.uuid4().hex


class User(Base):
    __tablename__ = "users"

    id = Column(String(32), primary_key=True, default=gen_uuid)
    username = Column(String(128), unique=True, nullable=False, index=True)
    password_hash = Column(String(256), nullable=False)
    display_name = Column(String(64), nullable=False)
    avatar_url = Column(String(512), default="")
    role = Column(String(16), default="member")
    login_failed_count = Column(Integer, default=0)
    locked_until = Column(DateTime(timezone=True), nullable=True)
    status_text = Column(String(100), default="")
    created_at = Column(DateTime(timezone=True), default=utcnow)

    online = Column(String(1), default="0")  # 非持久化标记，实际由 WebSocket 管理

    sent_messages = relationship("Message", back_populates="sender",
                                 foreign_keys="Message.sender_id")
    memberships = relationship("ConversationMember", back_populates="user")


class Conversation(Base):
    __tablename__ = "conversations"

    id = Column(String(32), primary_key=True, default=gen_uuid)
    name = Column(String(128), default="")
    type = Column(String(16), nullable=False, default="room")  # room / group / single
    room_code = Column(String(8), unique=True, nullable=True)
    join_mode = Column(String(16), default="code")  # code / link / approval / invite_only
    max_members = Column(Integer, default=100)
    owner_id = Column(String(32), ForeignKey("users.id"), nullable=True)
    avatar_url = Column(String(512), default="")
    announcement = Column(String(500), default="")
    status = Column(String(16), default="active")  # active / disabled / dissolved
    created_at = Column(DateTime(timezone=True), default=utcnow)

    members = relationship("ConversationMember", back_populates="conversation",
                           cascade="all, delete-orphan")
    messages = relationship("Message", back_populates="conversation",
                            cascade="all, delete-orphan")


class ConversationMember(Base):
    __tablename__ = "conversation_members"
    __table_args__ = (
        UniqueConstraint("conversation_id", "user_id", name="uq_conv_user"),
    )

    id = Column(String(32), primary_key=True, default=gen_uuid)
    conversation_id = Column(String(32), ForeignKey("conversations.id"), nullable=False, index=True)
    user_id = Column(String(32), ForeignKey("users.id"), nullable=False, index=True)
    role = Column(String(16), default="member")
    joined_at = Column(DateTime(timezone=True), default=utcnow)
    last_read_at = Column(DateTime(timezone=True), nullable=True)
    pinned_at = Column(DateTime(timezone=True), nullable=True)

    conversation = relationship("Conversation", back_populates="members")
    user = relationship("User", back_populates="memberships")


class Message(Base):
    __tablename__ = "messages"
    __table_args__ = (
        Index("idx_messages_conv_time", "conversation_id", "created_at"),
    )

    id = Column(String(32), primary_key=True, default=gen_uuid)
    conversation_id = Column(String(32), ForeignKey("conversations.id"), nullable=False)
    sender_id = Column(String(32), ForeignKey("users.id"), nullable=False)
    content = Column(Text, nullable=False)
    message_type = Column(String(16), default="text")
    client_send_time = Column(Integer, nullable=True)
    server_receive_time = Column(Integer, nullable=True)
    reply_to = Column(Text, nullable=True)  # JSON: {"id":"...","sender_name":"...","preview":"..."}
    created_at = Column(DateTime(timezone=True), default=utcnow)

    conversation = relationship("Conversation", back_populates="messages")
    sender = relationship("User", back_populates="sent_messages", foreign_keys=[sender_id])
    acks = relationship("MessageAck", back_populates="message", cascade="all, delete-orphan")


class MessageAck(Base):
    __tablename__ = "message_acks"
    __table_args__ = (
        UniqueConstraint("message_id", "receiver_id", name="uq_ack_msg_receiver"),
    )

    id = Column(String(32), primary_key=True, default=gen_uuid)
    message_id = Column(String(32), ForeignKey("messages.id"), nullable=False, index=True)
    receiver_id = Column(String(32), ForeignKey("users.id"), nullable=False, index=True)
    ack_time = Column(Integer, nullable=True)
    status = Column(String(16), default="delivered")

    message = relationship("Message", back_populates="acks")


class Friend(Base):
    __tablename__ = "friends"
    __table_args__ = (
        UniqueConstraint("user_id", "friend_id", name="uq_friend_pair"),
    )

    id = Column(String(32), primary_key=True, default=gen_uuid)
    user_id = Column(String(32), ForeignKey("users.id"), nullable=False, index=True)
    friend_id = Column(String(32), ForeignKey("users.id"), nullable=False, index=True)
    status = Column(String(16), default="pending")
    created_at = Column(DateTime(timezone=True), default=utcnow)


class Sticker(Base):
    __tablename__ = "stickers"

    id = Column(String(32), primary_key=True, default=gen_uuid)
    name = Column(String(128), default="")
    url = Column(String(512), nullable=False)
    uploader_id = Column(String(32), ForeignKey("users.id"), nullable=False, index=True)
    conversation_id = Column(String(32), nullable=True, index=True)
    created_at = Column(DateTime(timezone=True), default=utcnow)
