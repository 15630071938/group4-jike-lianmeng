import os

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATABASE_URL = f"sqlite+aiosqlite:///{BASE_DIR}/data.db"
SECRET_KEY = os.getenv("SECRET_KEY", "dev-secret-change-in-production")
JWT_ALGORITHM = "HS256"
JWT_EXPIRE_SECONDS = 86400  # 24 小时
LOGIN_MAX_FAILS = 5
LOGIN_LOCK_SECONDS = 600  # 10 分钟
ROOM_CODE_LENGTH = 6
MESSAGE_PAGE_SIZE = 20
MAX_CONTENT_LENGTH = 2000
