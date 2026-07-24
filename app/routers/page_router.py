from fastapi import APIRouter, Request
from fastapi.responses import HTMLResponse
from fastapi.templating import Jinja2Templates

router = APIRouter()
templates = Jinja2Templates(directory="app/templates")


@router.get("/", response_class=HTMLResponse)
async def index(request: Request):
    return templates.TemplateResponse(request, "welcome.html")


@router.get("/welcome", response_class=HTMLResponse)
async def welcome_page(request: Request):
    return templates.TemplateResponse(request, "welcome.html")


@router.get("/home", response_class=HTMLResponse)
async def home_page(request: Request):
    return templates.TemplateResponse(request, "welcome.html")


@router.get("/login", response_class=HTMLResponse)
async def login_page(request: Request):
    return templates.TemplateResponse(request, "login-infinite.html")


@router.get("/register", response_class=HTMLResponse)
async def register_page(request: Request):
    return templates.TemplateResponse(request, "register-infinite.html")


@router.get("/register-apple", response_class=HTMLResponse)
async def register_apple(request: Request):
    return templates.TemplateResponse(request, "register.html")


@router.get("/chat", response_class=HTMLResponse)
async def chat_page(request: Request):
    return templates.TemplateResponse(request, "chat.html")


@router.get("/login-apple", response_class=HTMLResponse)
async def login_apple(request: Request):
    return templates.TemplateResponse(request, "login.html")


@router.get("/login-mercury", response_class=HTMLResponse)
async def login_mercury(request: Request):
    return templates.TemplateResponse(request, "login-mercury.html")


@router.get("/register-mercury", response_class=HTMLResponse)
async def register_mercury(request: Request):
    return templates.TemplateResponse(request, "register-mercury.html")


@router.get("/login-anime", response_class=HTMLResponse)
async def login_anime(request: Request):
    return templates.TemplateResponse(request, "login-anime.html")


@router.get("/register-anime", response_class=HTMLResponse)
async def register_anime(request: Request):
    return templates.TemplateResponse(request, "register-anime.html")


@router.get("/login-infinite", response_class=HTMLResponse)
async def login_infinite(request: Request):
    return templates.TemplateResponse(request, "login-infinite.html")


@router.get("/register-infinite", response_class=HTMLResponse)
async def register_infinite(request: Request):
    return templates.TemplateResponse(request, "register-infinite.html")


@router.get("/test-avatar", response_class=HTMLResponse)
async def test_avatar(request: Request):
    return templates.TemplateResponse(request, "test.html")
