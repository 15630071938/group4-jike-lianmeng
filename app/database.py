from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
from app.config import DATABASE_URL

engine = create_async_engine(DATABASE_URL, echo=False)
async_session = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


async def get_db() -> AsyncSession:
    async with async_session() as session:
        yield session


async def init_db():
    from app.models import Base
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        # 迁移：添加 reply_to 列（已存在的表不会自动加列）
        try:
            await conn.run_sync(lambda c: c.execute(
                __import__('sqlalchemy').text("ALTER TABLE messages ADD COLUMN reply_to TEXT")
            ))
        except Exception:
            pass  # 列已存在则忽略
